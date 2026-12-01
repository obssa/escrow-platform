import {
  type Category,
  type DealState,
  type DisputeEvent,
  type DisputeState,
  decideOpenDispute,
  disputeMachine,
  err,
  type HoldingState,
  holdingMachine,
  type OpenDisputeReason,
  ok,
  type Result,
  ruleSetVersion,
  type Side,
  transition,
  unwrap,
} from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealView, recordDecision, scopeOf, TS, transactAs, view } from "./agreement-flow.js";
import { type ReleaseContext, setDealState } from "./release-flow.js";

/**
 * Disputes (docs/03-domain-and-money.md, section 8). A dispute names the agreed point or term it is about, under the
 * version of the terms both sides accepted. Opening one freezes the money: from then on it moves only by an offer both
 * sides accept, or by a decision a person records (both to come). Nothing that releases money (the buyer accepting,
 * the end of the checking time, the handover code) works on a frozen holding or a disputed deal.
 */

export const DISPUTE_REASONS = ["NOT_DELIVERED", "NOT_AS_DESCRIBED", "DAMAGED", "NOT_WORKING", "BUYER_NOT_CONFIRMING", "OTHER"] as const;
export type DisputeReason = (typeof DISPUTE_REASONS)[number];
export const DISPUTE_TERMS = ["item", "condition", "included", "delivery"] as const;
export type DisputeTerm = (typeof DISPUTE_TERMS)[number];

/** Which reasons each side may give. The seller's complaint is a buyer who has the item and will not confirm it. */
const REASONS_FOR: Readonly<Record<Side, readonly DisputeReason[]>> = {
  buyer: ["NOT_DELIVERED", "NOT_AS_DESCRIBED", "DAMAGED", "NOT_WORKING", "OTHER"],
  seller: ["BUYER_NOT_CONFIRMING", "OTHER"],
};

export type DisputeSubject = { readonly point: number } | { readonly term: DisputeTerm };

export type DisputeError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  /** Acting for an organisation, without a role that allows this. */
  | { readonly code: "FORBIDDEN" }
  | { readonly code: "RULES_UNAVAILABLE" }
  | { readonly code: OpenDisputeReason; readonly state: DealState }
  | { readonly code: "REASON_NOT_FOR_YOUR_SIDE" }
  /** The point named is not one of the agreed acceptance points. */
  | { readonly code: "UNKNOWN_POINT" };

export interface OpenDisputeInput {
  readonly idempotencyKey: string;
  readonly dealId: string;
  readonly reason: DisputeReason;
  readonly subject: DisputeSubject;
  readonly statement: string;
}

export async function recordDisputeEvent(
  tx: Queryable,
  ctx: ReleaseContext,
  disputeId: string,
  event: DisputeEvent | "open" | "offer_made" | "offer_withdrawn" | "offer_declined" | "offer_lapsed",
  from: DisputeState,
  to: DisputeState,
  actor: Side | "system" | "operator",
  actorId: string,
  offerId: string | null = null,
): Promise<void> {
  await tx.query(
    `INSERT INTO app.dispute_events (dispute_id, event, from_state, to_state, actor, actor_id, at, offer_id) VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, $8)`,
    [disputeId, event, from, to, actor, actorId, ctx.now(), offerId],
  );
}

/** One side opens a dispute about an agreed point or term. The money freezes, and the two sides' time to agree starts. */
export function openDispute(ctx: ReleaseContext, actor: Actor, input: OpenDisputeInput): Promise<Result<Answer<DealView>, DisputeError>> {
  const statement = input.statement.trim();
  const id = {
    scope: `${scopeOf(actor)} deals.open_dispute`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, reason: input.reason, subject: input.subject, statement },
  };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, DisputeError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
      if (!REASONS_FOR[side].includes(input.reason)) return err({ code: "REASON_NOT_FOR_YOUR_SIDE" });
      if ("point" in input.subject) {
        const terms = await tx.query(
          "SELECT jsonb_array_length(document -> 'acceptancePoints') AS points FROM app.deal_terms WHERE deal_id = $1 AND version = $2",
          [deal.id, deal.terms_version],
        );
        if (input.subject.point >= (terms.rows[0] as { points: number }).points) return err({ code: "UNKNOWN_POINT" });
      }

      const now = ctx.now();
      const holdings = await tx.query("SELECT id, state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id FOR UPDATE", [deal.id]);
      const rows = holdings.rows as { id: string; state: HoldingState }[];
      const decision = decideOpenDispute(rules.value, {
        deal: deal.state,
        side,
        now,
        inspectionEndsAt: deal.inspection_ends_at === null ? null : Number(deal.inspection_ends_at),
        autoRelease: rules.value.timers.autoRelease[deal.category as Category] === true,
        holdings: rows.map((holding) => holding.state),
      });
      if (decision.event === null || decision.negotiationEndsAt === null) return err({ code: decision.reasons[0] as OpenDisputeReason, state: deal.state });

      // The money freezes: nothing releases or refunds it until the dispute is settled.
      const frozen = unwrap(transition(holdingMachine, "FUNDED", "freeze", "system"));
      for (const holding of rows) await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, frozen, now]);
      const disputed = await setDealState(tx, ctx, deal, decision.event, side, actor.userId);

      const point = "point" in input.subject ? input.subject.point : null;
      const term = "term" in input.subject ? input.subject.term : null;
      const created = await tx.query(
        `INSERT INTO app.disputes (deal_id, opened_by, opened_by_id, state, reason, terms_version, point_index, term, statement, negotiation_ends_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${TS(10)}, ${TS(11)}, ${TS(11)}) RETURNING id`,
        [deal.id, side, actor.userId, disputeMachine.initial, input.reason, deal.terms_version, point, term, statement, decision.negotiationEndsAt, now],
      );
      const disputeId = (created.rows[0] as { id: string }).id;
      await recordDisputeEvent(tx, ctx, disputeId, "open", disputeMachine.initial, disputeMachine.initial, side, actor.userId);
      // The two sides may now agree on an outcome, until the time to agree ends.
      const negotiating = unwrap(transition(disputeMachine, disputeMachine.initial, "start_negotiation", "system"));
      await tx.query(`UPDATE app.disputes SET state = $2 WHERE id = $1`, [disputeId, negotiating]);
      await recordDisputeEvent(tx, ctx, disputeId, "start_negotiation", disputeMachine.initial, negotiating, "system", "");
      await recordDecision(tx, deal.id, decision, now);
      // The other side is to be told (by message, once notifications are built).
      await publish(tx, ctx.mode, "dispute.opened", { dealId: deal.id, disputeId, by: side });
      return ok(await view(tx, disputed, side));
    }),
  );
}
