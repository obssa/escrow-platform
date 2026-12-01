import {
  type CancelReason,
  dealMachine,
  decideCancel,
  err,
  holdingMachine,
  ok,
  paymentMachine,
  type Result,
  ruleSetVersion,
  transition,
  unwrap,
} from "@escrow/domain";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealView, loadDeal, partyOf, recordDecision, recordEvent, scopeOf, TS, transactAs, view } from "./agreement-flow.js";
import { LATE_PAYMENT_WATCH_MS } from "./expiry-flow.js";
import { type FundingContext, type Settled, settlePayment } from "./funding-flow.js";

/**
 * One side cancels a deal before it is paid (docs/03-domain-and-money.md, section 4.5). Nothing is held, so no money
 * moves; the limits the deal took up are freed.
 *
 * Every payment of the deal still in progress is settled with the provider first, outside any transaction: a buyer
 * who has paid gets the deal (it is then active, and one side alone can no longer cancel it). A payment the provider
 * still shows as in progress is closed on our side and watched; if it is paid after all, the money goes back
 * automatically (section 4.3). While the provider cannot say, the deal is not cancelled.
 */

export type CancelError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  /** Acting for an organisation, without a role that allows this. */
  | { readonly code: "FORBIDDEN" }
  | { readonly code: "RULES_UNAVAILABLE" }
  /** NEEDS_BOTH_SIDES, NOT_CANCELLABLE or PROVIDER_UNANSWERED: see decideCancel. */
  | { readonly code: CancelReason }
  /** A payment was started while this request was being answered. Asking again settles it first. */
  | { readonly code: "PAYMENT_JUST_STARTED" };

/** What the provider's answers about the deal's open payments mean for cancelling it. */
function openPaymentsAfter(outcomes: readonly Settled[]): "none" | "pending" | "unanswered" {
  if (outcomes.some((outcome) => outcome === "retry" || outcome === "anomaly")) return "unanswered";
  return outcomes.includes("not_yet") ? "pending" : "none";
}

export async function cancelDeal(
  ctx: FundingContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string },
): Promise<Result<Answer<DealView>, CancelError>> {
  // A request that can never be carried out asks nothing of the provider.
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });

  // 1. Settle the payments still in progress. Only for a party's agreed deal; anyone else learns nothing here.
  const outcomes: Settled[] = [];
  const asked = new Set<string>();
  const read = await loadDeal(ctx.pool, ctx, input.dealId, false);
  if (read !== null && read.state === "AGREED" && (read.buyer_id === partyOf(actor) || read.seller_id === partyOf(actor))) {
    const open = await ctx.pool.query("SELECT id FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING') ORDER BY id", [read.id]);
    for (const row of open.rows as { id: string }[]) {
      outcomes.push(await settlePayment(ctx, row.id));
      asked.add(row.id);
    }
  }

  // 2. Decide, and act, under the deal's lock. A payment recorded meanwhile has made the deal active: seen here.
  const id = { scope: `${scopeOf(actor)} deals.cancel`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, CancelError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
      const now = ctx.now();
      const decision = decideCancel(rules.value, { deal: deal.state, side, openPayments: openPaymentsAfter(outcomes) });
      if (decision.event === null) return err({ code: decision.reasons[0] as CancelReason });

      // Payments still shown as in progress are closed on our side and watched. One started since the provider was
      // asked has not been asked about: the person tries again, and it is settled first.
      const open = await tx.query("SELECT id, state FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING') FOR UPDATE", [deal.id]);
      const rows = open.rows as { id: string; state: "CREATED" | "PENDING" }[];
      if (rows.some((payment) => !asked.has(payment.id))) return err({ code: "PAYMENT_JUST_STARTED" });
      for (const payment of rows) {
        const closed = unwrap(transition(paymentMachine, payment.state, "expire", "system"));
        // Watched until well after its checkout stops being payable (its own time to pay), however far off that is.
        await tx.query(
          `UPDATE app.payments SET state = $2, reason = 'DEAL_CANCELLED', updated_at = ${TS(3)},
                  watch_until = greatest(${TS(3)}, expires_at) + make_interval(secs => $4::bigint / 1000) WHERE id = $1`,
          [payment.id, closed, now, LATE_PAYMENT_WATCH_MS],
        );
      }
      // Nothing was paid into it, so the holding simply closes. A holding with money in it is never touched here.
      const holdings = await tx.query("SELECT id FROM app.holdings WHERE deal_id = $1 AND state = 'UNFUNDED' FOR UPDATE", [deal.id]);
      const closedHolding = unwrap(transition(holdingMachine, "UNFUNDED", "close", "system"));
      for (const holding of holdings.rows as { id: string }[]) {
        await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, closedHolding, now]);
      }

      const cancelled = unwrap(transition(dealMachine, deal.state, decision.event, side));
      await tx.query(`UPDATE app.deals SET state = $2, expiry_next_at = NULL, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, cancelled, now]);
      await recordEvent(tx, ctx, deal.id, decision.event, deal.state, cancelled, side, actor.userId);
      await recordDecision(tx, deal.id, decision, now);
      // The other side is to be told (by message, once notifications are built).
      await publish(tx, ctx.mode, "deal.cancelled", { dealId: deal.id, by: side });
      return ok(await view(tx, { ...deal, state: cancelled }, side));
    }),
  );
}
