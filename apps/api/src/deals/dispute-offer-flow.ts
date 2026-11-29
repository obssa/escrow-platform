import {
  type AcceptOfferReason,
  decideAcceptOffer,
  disputeMachine,
  err,
  type HoldingState,
  holdingMachine,
  type OfferKind,
  ok,
  type Result,
  ruleSetVersion,
  transition,
  unwrap,
  zero,
} from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealView, MS, recordDecision, TS, UUID, view } from "./agreement-flow.js";
import { recordDisputeEvent } from "./dispute-flow.js";
import { heldMoneyOf, refundHolding } from "./holding-refund.js";
import { type ReleaseContext, releaseHoldings, setDealState } from "./release-flow.js";

/**
 * Offers that settle a dispute (docs/03-domain-and-money.md, section 8). While a dispute is in its time to agree, either
 * side may offer an outcome: release everything to the seller, or refund everything to the buyer. A dispute has one
 * open offer at a time; a new one from either side replaces it. Only the other side can accept it, and accepting it is
 * a decision both parties made: it is carried out at once, in one transaction under the deal's lock.
 *
 * A release pays the seller as if the buyer had accepted the item (the money is unfrozen and released by the usual
 * steps, payout review included). A refund gives the money back to the buyer by the same steps as a cancel by
 * agreement. A split is not offered yet: what fee applies to a split is for the owner to decide.
 */

export type OfferError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "RULES_UNAVAILABLE" }
  /** The deal has no dispute in its time to agree. */
  | { readonly code: "NO_DISPUTE_TO_SETTLE" }
  | { readonly code: "NEGOTIATION_OVER" }
  | { readonly code: "OFFER_NOT_FOUND" }
  | { readonly code: "OFFER_CLOSED" }
  | { readonly code: "ONLY_THE_OTHER_SIDE_ANSWERS" }
  | { readonly code: "ONLY_THE_MAKER_WITHDRAWS" }
  | { readonly code: AcceptOfferReason };

interface DisputeRow {
  readonly id: string;
  readonly state: string;
  readonly negotiation_ends_at: string;
}

interface OfferRow {
  readonly id: string;
  readonly made_by: "buyer" | "seller";
  readonly kind: OfferKind;
  readonly state: string;
}

/** The deal's dispute that is still going on, locked. Called after the deal is locked. */
async function liveDispute(tx: Queryable, dealId: string): Promise<DisputeRow | null> {
  const found = await tx.query(
    `SELECT id, state, ${MS("negotiation_ends_at")} AS negotiation_ends_at FROM app.disputes WHERE deal_id = $1 AND state NOT IN ('CLOSED', 'WITHDRAWN') FOR UPDATE`,
    [dealId],
  );
  return (found.rows[0] as DisputeRow | undefined) ?? null;
}

/** The offer, locked, if it belongs to this dispute. */
async function lockOffer(tx: Queryable, disputeId: string, offerId: string): Promise<OfferRow | null> {
  if (!UUID.test(offerId)) return null;
  const found = await tx.query("SELECT id, made_by, kind, state FROM app.dispute_offers WHERE id = $1 AND dispute_id = $2 FOR UPDATE", [offerId, disputeId]);
  return (found.rows[0] as OfferRow | undefined) ?? null;
}

async function closeOffer(tx: Queryable, ctx: ReleaseContext, offerId: string, state: "ACCEPTED" | "DECLINED" | "WITHDRAWN", byId: string): Promise<void> {
  await tx.query(`UPDATE app.dispute_offers SET state = $2, closed_by_id = $3, closed_at = ${TS(4)} WHERE id = $1`, [offerId, state, byId, ctx.now()]);
}

/** One side offers an outcome. It replaces any open offer, from either side. */
export function makeOffer(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly kind: OfferKind },
): Promise<Result<Answer<DealView>, OfferError>> {
  const id = { scope: `${actor.userId} disputes.offer`, key: input.idempotencyKey, request: { dealId: input.dealId, kind: input.kind } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, OfferError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const dispute = await liveDispute(tx, deal.id);
      if (dispute === null || dispute.state !== "NEGOTIATING") return err({ code: "NO_DISPUTE_TO_SETTLE" });
      const now = ctx.now();
      if (now >= Number(dispute.negotiation_ends_at)) return err({ code: "NEGOTIATION_OVER" });
      await tx.query(`UPDATE app.dispute_offers SET state = 'REPLACED', closed_by_id = $2, closed_at = ${TS(3)} WHERE dispute_id = $1 AND state = 'OPEN'`, [
        dispute.id,
        actor.userId,
        now,
      ]);
      const made = await tx.query(
        `INSERT INTO app.dispute_offers (dispute_id, made_by, made_by_id, kind, state, created_at) VALUES ($1, $2, $3, $4, 'OPEN', ${TS(5)}) RETURNING id`,
        [dispute.id, side, actor.userId, input.kind, now],
      );
      const offerId = (made.rows[0] as { id: string }).id;
      await recordDisputeEvent(tx, ctx, dispute.id, "offer_made", "NEGOTIATING", "NEGOTIATING", side, actor.userId);
      // The other side is to be told (by message, once notifications are built).
      await publish(tx, ctx.mode, "dispute.offer_made", { dealId: deal.id, disputeId: dispute.id, offerId, kind: input.kind, by: side });
      return ok(await view(tx, deal, side));
    }),
  );
}

/** The side that made an offer takes it back. */
export function withdrawOffer(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly offerId: string },
): Promise<Result<Answer<DealView>, OfferError>> {
  const id = { scope: `${actor.userId} disputes.offer_withdraw`, key: input.idempotencyKey, request: { dealId: input.dealId, offerId: input.offerId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, OfferError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const dispute = await liveDispute(tx, deal.id);
      const offer = dispute === null ? null : await lockOffer(tx, dispute.id, input.offerId);
      if (dispute === null || offer === null) return err({ code: "OFFER_NOT_FOUND" });
      if (offer.made_by !== side) return err({ code: "ONLY_THE_MAKER_WITHDRAWS" });
      if (offer.state !== "OPEN") return err({ code: "OFFER_CLOSED" });
      await closeOffer(tx, ctx, offer.id, "WITHDRAWN", actor.userId);
      await recordDisputeEvent(tx, ctx, dispute.id, "offer_withdrawn", dispute.state as "NEGOTIATING", dispute.state as "NEGOTIATING", side, actor.userId);
      return ok(await view(tx, deal, side));
    }),
  );
}

/**
 * The other side answers an offer. Declining closes it; the dispute goes on. Accepting settles the dispute: the money
 * is released to the seller or given back to the buyer, at once.
 */
export function answerOffer(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly offerId: string; readonly accept: boolean },
): Promise<Result<Answer<DealView>, OfferError>> {
  const id = {
    scope: `${actor.userId} disputes.offer_answer`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, offerId: input.offerId, accept: input.accept },
  };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, OfferError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const dispute = await liveDispute(tx, deal.id);
      const offer = dispute === null ? null : await lockOffer(tx, dispute.id, input.offerId);
      if (dispute === null || offer === null) return err({ code: "OFFER_NOT_FOUND" });
      if (offer.made_by === side) return err({ code: "ONLY_THE_OTHER_SIDE_ANSWERS" });
      if (offer.state !== "OPEN") return err({ code: "OFFER_CLOSED" });
      if (!input.accept) {
        await closeOffer(tx, ctx, offer.id, "DECLINED", actor.userId);
        await recordDisputeEvent(tx, ctx, dispute.id, "offer_declined", dispute.state as "NEGOTIATING", dispute.state as "NEGOTIATING", side, actor.userId);
        await publish(tx, ctx.mode, "dispute.offer_declined", { dealId: deal.id, disputeId: dispute.id, offerId: offer.id, by: side });
        return ok(await view(tx, deal, side));
      }

      const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
      const now = ctx.now();
      const holdings = await tx.query("SELECT id, state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id FOR UPDATE", [deal.id]);
      const rows = holdings.rows as { id: string; state: HoldingState }[];
      // Decided per holding (a deal has one today); every condition is the deal's, so the first decides for all.
      const decided = [];
      for (const holding of rows) {
        const money = holding.state === "FROZEN" ? await heldMoneyOf(tx, holding.id) : null;
        const decision = decideAcceptOffer(rules.value, {
          offer: offer.kind,
          deal: deal.state,
          dispute: dispute.state as "NEGOTIATING",
          now,
          negotiationEndsAt: Number(dispute.negotiation_ends_at),
          holdings: rows.map((row) => row.state),
          held: money?.held ?? zero(rules.value.currency),
          collectionCharge: money?.collectionCharge ?? zero(rules.value.currency),
        });
        if (decision.event === null) return err({ code: decision.reasons[0] as AcceptOfferReason });
        decided.push({ holding, money, decision });
      }
      if (decided.length === 0) return err({ code: "MONEY_NOT_FROZEN" });
      const event = (decided[0] as (typeof decided)[number]).decision.event as "decide_for_seller" | "decide_for_buyer";

      // Carry it out.
      for (const { holding, money, decision } of decided) {
        if (event === "decide_for_buyer") {
          // Allowed only on frozen money, so its funding and the refund amounts are known.
          if (money === null || decision.refund === null) throw new Error(`holding ${holding.id} has no refund decided`);
          await refundHolding(tx, ctx, { dealId: deal.id, holdingId: holding.id, from: "FROZEN", paymentId: money.paymentId, amounts: decision.refund });
        } else {
          // Unfrozen, then released by the usual steps below.
          const funded = unwrap(transition(holdingMachine, "FROZEN", "unfreeze", "system"));
          await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, funded, now]);
        }
        await recordDecision(tx, deal.id, decision, now);
      }
      // A decision both parties made: the machines take it from the system; who accepted is in the dispute's history.
      const settled = await setDealState(tx, ctx, deal, event, "system", "");
      if (event === "decide_for_seller") await releaseHoldings(tx, ctx, settled, rules.value);

      await closeOffer(tx, ctx, offer.id, "ACCEPTED", actor.userId);
      const decidedState = unwrap(transition(disputeMachine, "NEGOTIATING", "offer_accepted", "system"));
      const closed = unwrap(transition(disputeMachine, decidedState, "close", "system"));
      await tx.query(`UPDATE app.disputes SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [dispute.id, closed, now]);
      await recordDisputeEvent(tx, ctx, dispute.id, "offer_accepted", "NEGOTIATING", decidedState, side, actor.userId);
      // Both parties made it: there is nothing to appeal.
      await recordDisputeEvent(tx, ctx, dispute.id, "close", decidedState, closed, "system", "");
      await publish(tx, ctx.mode, "dispute.settled", { dealId: deal.id, disputeId: dispute.id, outcome: offer.kind });
      return ok(await view(tx, settled, side));
    }),
  );
}
