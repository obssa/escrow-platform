import {
  type DealState,
  dealMachine,
  decideMutualCancel,
  err,
  holdingMachine,
  money,
  ok,
  type Result,
  ruleSetVersion,
  type Side,
  transition,
  unwrap,
} from "@escrow/domain";
import { accounts, balanceOf, heldOwedBack, post, type Queryable, refundChargeKept } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealRow, type DealView, recordDecision, recordEvent, TS, UUID, view } from "./agreement-flow.js";
import type { FundingContext } from "./funding-flow.js";
import { queueHoldingRefund } from "./refund-flow.js";

/**
 * Cancelling a paid deal by agreement (docs/03-domain-and-money.md, section 4.5). One side asks; the other agrees or
 * declines; the side that asked may withdraw. Only while the money is simply held (the deal is ACTIVE): once it moves
 * on (delivered, accepted with the handover code), an open request lapses and a problem is a return or a dispute.
 *
 * When the other side agrees, in one transaction under the deal's lock: the held money is recorded as owed back to the
 * payment that funded it (less the provider's charge when the rule set makes the buyer bear it), its return is queued,
 * the holding waits for the refund, and the deal is cancelled. The return then goes by the same steps as any money
 * owed back, and the holding is marked refunded when the provider confirms.
 */

export type CancelRequestError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "RULES_UNAVAILABLE" }
  | { readonly code: "WRONG_STATE"; readonly state: DealState }
  /** The other side has already asked: answer their request instead. */
  | { readonly code: "OTHER_SIDE_ASKED" }
  | { readonly code: "REQUEST_NOT_FOUND" }
  | { readonly code: "REQUEST_CLOSED" }
  | { readonly code: "ONLY_THE_OTHER_SIDE_ANSWERS" }
  | { readonly code: "ONLY_THE_ASKER_WITHDRAWS" }
  /** Part of the money is not simply held (frozen, part paid): cancelling by agreement does not touch it. */
  | { readonly code: "MONEY_NOT_SIMPLY_HELD" };

interface RequestRow {
  readonly id: string;
  readonly asked_by: "buyer" | "seller";
  readonly state: string;
}

/** The request, locked, if it belongs to this deal. Called after the deal is locked. */
async function lockRequest(tx: Queryable, dealId: string, requestId: string): Promise<RequestRow | null> {
  if (!UUID.test(requestId)) return null;
  const found = await tx.query("SELECT id, asked_by, state FROM app.cancel_requests WHERE id = $1 AND deal_id = $2 FOR UPDATE", [requestId, dealId]);
  return (found.rows[0] as RequestRow | undefined) ?? null;
}

async function closeRequest(tx: Queryable, ctx: FundingContext, requestId: string, state: "WITHDRAWN" | "DECLINED" | "ACCEPTED", byId: string) {
  await tx.query(`UPDATE app.cancel_requests SET state = $2, closed_by_id = $3, closed_at = ${TS(4)} WHERE id = $1`, [requestId, state, byId, ctx.now()]);
}

/** One side asks to cancel a paid deal. Asking again while its request is open changes nothing. */
export function askToCancel(
  ctx: FundingContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string },
): Promise<Result<Answer<DealView>, CancelRequestError>> {
  const id = { scope: `${actor.userId} deals.cancel_request`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, CancelRequestError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });
      const open = await tx.query("SELECT asked_by FROM app.cancel_requests WHERE deal_id = $1 AND state = 'OPEN'", [deal.id]);
      const existing = open.rows[0] as { asked_by: string } | undefined;
      if (existing !== undefined && existing.asked_by !== side) return err({ code: "OTHER_SIDE_ASKED" });
      if (existing === undefined) {
        await tx.query(`INSERT INTO app.cancel_requests (deal_id, asked_by, asked_by_id, state, created_at) VALUES ($1, $2, $3, 'OPEN', ${TS(4)})`, [
          deal.id,
          side,
          actor.userId,
          ctx.now(),
        ]);
        // Who asked, in the deal's history (which nobody can change), and the other side is to be told.
        await recordEvent(tx, ctx, deal.id, "cancel_requested", deal.state, deal.state, side, actor.userId);
        await publish(tx, ctx.mode, "deal.cancel_requested", { dealId: deal.id, by: side });
      }
      return ok(await view(tx, deal, side));
    }),
  );
}

/** The side that asked takes the request back. */
export function withdrawCancelRequest(
  ctx: FundingContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly requestId: string },
): Promise<Result<Answer<DealView>, CancelRequestError>> {
  const id = { scope: `${actor.userId} deals.cancel_withdraw`, key: input.idempotencyKey, request: { dealId: input.dealId, requestId: input.requestId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, CancelRequestError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const request = await lockRequest(tx, deal.id, input.requestId);
      if (request === null) return err({ code: "REQUEST_NOT_FOUND" });
      if (request.asked_by !== side) return err({ code: "ONLY_THE_ASKER_WITHDRAWS" });
      if (request.state !== "OPEN") return err({ code: "REQUEST_CLOSED" });
      await closeRequest(tx, ctx, request.id, "WITHDRAWN", actor.userId);
      await recordEvent(tx, ctx, deal.id, "cancel_withdrawn", deal.state, deal.state, side, actor.userId);
      return ok(await view(tx, deal, side));
    }),
  );
}

/**
 * The other side answers a request to cancel. Declining closes it. Agreeing cancels the deal and queues the refund of
 * the held money to the buyer, in one transaction.
 */
export function answerCancelRequest(
  ctx: FundingContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly requestId: string; readonly agree: boolean },
): Promise<Result<Answer<DealView>, CancelRequestError>> {
  const id = {
    scope: `${actor.userId} deals.cancel_answer`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, requestId: input.requestId, agree: input.agree },
  };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, CancelRequestError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const request = await lockRequest(tx, deal.id, input.requestId);
      if (request === null) return err({ code: "REQUEST_NOT_FOUND" });
      if (request.asked_by === side) return err({ code: "ONLY_THE_OTHER_SIDE_ANSWERS" });
      if (request.state !== "OPEN") return err({ code: "REQUEST_CLOSED" });
      if (!input.agree) {
        await closeRequest(tx, ctx, request.id, "DECLINED", actor.userId);
        await recordEvent(tx, ctx, deal.id, "cancel_declined", deal.state, deal.state, side, actor.userId);
        await publish(tx, ctx.mode, "deal.cancel_declined", { dealId: deal.id, by: side });
        return ok(await view(tx, deal, side));
      }
      const cancelled = await cancelByAgreement(tx, ctx, deal, side, actor.userId);
      if (!cancelled.ok) return cancelled;
      await closeRequest(tx, ctx, request.id, "ACCEPTED", actor.userId);
      return ok(await view(tx, cancelled.value, side));
    }),
  );
}

/** Refunds every funded holding of the deal and cancels it. Under the deal's lock, inside the caller's transaction. */
async function cancelByAgreement(
  tx: Queryable,
  ctx: FundingContext,
  deal: DealRow,
  agreedBy: Side,
  agreedById: string,
): Promise<Result<DealRow, CancelRequestError>> {
  // A request open when the deal moved on has lapsed already; this guards the money all the same.
  if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });
  const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
  if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
  const now = ctx.now();

  // Every holding with money in it must be simply held. One frozen or part paid is not this tool's to touch, and a deal
  // is never cancelled with money left in it (review of #39).
  const holdings = await tx.query("SELECT id, state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id FOR UPDATE", [deal.id]);
  const rows = holdings.rows as { id: string; state: string }[];
  if (rows.some((holding) => holding.state !== "FUNDED")) return err({ code: "MONEY_NOT_SIMPLY_HELD" });
  for (const holding of rows) {
    // The payment that funded it. Part payments are not built: a funded holding has exactly one.
    const funding = await tx.query("SELECT id FROM app.payments WHERE holding_id = $1 AND result = 'funded'", [holding.id]);
    if (funding.rows.length !== 1) throw new Error(`holding ${holding.id} has ${funding.rows.length} funding payments; expected one`);
    const paymentId = (funding.rows[0] as { id: string }).id;
    const charge = await tx.query(
      `SELECT coalesce(sum(p.amount), 0)::text AS amount FROM ledger.postings p JOIN ledger.entries e ON e.id = p.entry_id
        WHERE e.idempotency_key = $1 AND p.account_kind = 'provider_charges' AND p.direction = 'debit'`,
      [`payment_collected:${paymentId}`],
    );
    const held = unwrap(money(await balanceOf(tx, accounts.dealHeld(holding.id))));
    const collectionCharge = unwrap(money(BigInt((charge.rows[0] as { amount: string }).amount)));
    const decision = decideMutualCancel(rules.value, { deal: deal.state, held, collectionCharge });
    const amounts = unwrap(decision.amounts === null ? err(decision.reasons) : ok(decision.amounts));

    // The money goes back to the payment it came from, by the same steps as any money owed back.
    const refundId = await queueHoldingRefund(tx, ctx, { dealId: deal.id, holdingId: holding.id, paymentId, amount: amounts.toBuyer });
    // A funded holding has never been refunded, so its refund is always new.
    if (refundId === null) throw new Error(`holding ${holding.id} already has a refund`);
    unwrap(await post(tx, unwrap(heldOwedBack({ holdingId: holding.id, paymentId, amount: amounts.toBuyer }))));
    if (amounts.kept.amount > 0n) unwrap(await post(tx, unwrap(refundChargeKept({ holdingId: holding.id, refundId, amount: amounts.kept }))));
    const pending = unwrap(transition(holdingMachine, "FUNDED", "decide_refund", "system"));
    await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, pending, now]);
    await recordDecision(tx, deal.id, decision, now);
  }

  const next = unwrap(transition(dealMachine, deal.state, "mutual_cancel", "system"));
  await tx.query(`UPDATE app.deals SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, next, now]);
  // The side that agreed, and who, in the deal's history; the side that asked is in its "cancel_requested" event.
  await recordEvent(tx, ctx, deal.id, "mutual_cancel", deal.state, next, agreedBy, agreedById);
  // Both sides are to be told (by message, once notifications are built).
  await publish(tx, ctx.mode, "deal.cancelled", { dealId: deal.id, by: "both" });
  return ok({ ...deal, state: next });
}
