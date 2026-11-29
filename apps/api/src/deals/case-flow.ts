import {
  type CaseReason,
  decideCarryOut,
  decideCase,
  disputeMachine,
  err,
  type HoldingState,
  type OfferKind,
  ok,
  type Result,
  ruleSetVersion,
  transition,
  unwrap,
} from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { loadDeal, MS, recordDecision, TS, UUID } from "./agreement-flow.js";
import { type DisputeSubject, type DisputeTerm, recordDisputeEvent } from "./dispute-flow.js";
import { settleFrozenMoney } from "./dispute-settle.js";
import type { ReleaseContext } from "./release-flow.js";

/**
 * Disputes a person decides (docs/03-domain-and-money.md, section 8). When the two sides' time to agree ends without an
 * accepted offer, the dispute goes to review and any open offer lapses. A case handler records the outcome, the agreed
 * point or term that decides it, a reason from the template and a note to both sides. The money stays frozen until the
 * decision can no longer be appealed; then the worker carries it out (release or refund) and the dispute closes.
 *
 * Who may decide, and whether the decision binds the parties, is a question for counsel. With one operator there is no
 * second person to check a decision; a second look comes with appeals.
 */

export const DECISION_REASONS = ["NOT_DELIVERED", "NOT_AS_AGREED", "AS_AGREED", "NO_EVIDENCE", "OTHER"] as const;
export type DecisionReason = (typeof DECISION_REASONS)[number];

interface CaseRow {
  readonly id: string;
  readonly deal_id: string;
  readonly state: string;
  readonly terms_version: number;
  readonly negotiation_ends_at: string;
  readonly outcome: OfferKind | null;
  readonly appeal_until: string | null;
  readonly decided_by_id: string | null;
}

const CASE_COLUMNS = `d.id, d.deal_id, d.state, d.terms_version, ${MS("d.negotiation_ends_at")} AS negotiation_ends_at, d.outcome, ${MS("d.appeal_until")} AS appeal_until, d.decided_by_id`;

/** A dispute of this mode, by its id. */
async function readCase(db: Queryable, ctx: ReleaseContext, disputeId: string): Promise<CaseRow | null> {
  if (!UUID.test(disputeId)) return null;
  const found = await db.query(`SELECT ${CASE_COLUMNS} FROM app.disputes d JOIN app.deals x ON x.id = d.deal_id WHERE d.id = $1 AND x.mode = $2`, [
    disputeId,
    ctx.mode,
  ]);
  return (found.rows[0] as CaseRow | undefined) ?? null;
}

/** Locks the deal, then the dispute, and returns both as they are now. Every writer locks in this order. */
async function lockCase(tx: Queryable, ctx: ReleaseContext, found: CaseRow) {
  const deal = await loadDeal(tx, ctx, found.deal_id, true);
  const locked = await tx.query(`SELECT ${CASE_COLUMNS} FROM app.disputes d WHERE d.id = $1 FOR UPDATE`, [found.id]);
  const holdings = await tx.query("SELECT state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id FOR UPDATE", [found.deal_id]);
  return { deal, dispute: locked.rows[0] as CaseRow, holdings: (holdings.rows as { state: HoldingState }[]).map((row) => row.state) };
}

async function setCaseState(tx: Queryable, ctx: ReleaseContext, disputeId: string, state: string): Promise<void> {
  await tx.query(`UPDATE app.disputes SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [disputeId, state, ctx.now()]);
}

/* ---- The time to agree ends ---- */

/** Sends one dispute whose time to agree has ended to review. Safe to run any number of times, from several workers. */
export async function reviewIfNegotiationEnded(ctx: ReleaseContext, disputeId: string): Promise<"in_review" | "skipped"> {
  const found = await readCase(ctx.pool, ctx, disputeId);
  if (found === null) return "skipped";
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<"in_review" | "skipped", never>> => {
      const { dispute } = await lockCase(tx, ctx, found);
      const now = ctx.now();
      if (dispute.state !== "NEGOTIATING" || now < Number(dispute.negotiation_ends_at)) return ok("skipped");
      const review = unwrap(transition(disputeMachine, "NEGOTIATING", "negotiation_elapsed", "system"));
      await setCaseState(tx, ctx, dispute.id, review);
      await recordDisputeEvent(tx, ctx, dispute.id, "negotiation_elapsed", "NEGOTIATING", review, "system", "");
      // An offer nobody accepted in time lapses: a person decides now.
      await tx.query(`UPDATE app.dispute_offers SET state = 'LAPSED', closed_by_id = '', closed_at = ${TS(2)} WHERE dispute_id = $1 AND state = 'OPEN'`, [
        dispute.id,
        now,
      ]);
      await publish(tx, ctx.mode, "dispute.review_needed", { dealId: dispute.deal_id, disputeId: dispute.id });
      return ok("in_review");
    }),
  );
}

/* ---- A case handler decides ---- */

export type CaseError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "RULES_UNAVAILABLE" }
  | { readonly code: CaseReason }
  | { readonly code: "UNKNOWN_POINT" };

export type CaseDecided = { readonly disputeId: string; readonly state: string; readonly outcome: OfferKind; readonly appealUntil: number };

export interface DecideInput {
  readonly idempotencyKey: string;
  readonly disputeId: string;
  readonly outcome: OfferKind;
  /** The agreed point or term that decides the case. */
  readonly deciding: DisputeSubject;
  readonly reason: DecisionReason;
  /** The case handler's reasons, in words both sides will read. */
  readonly note: string;
}

/** A case handler records the decision on a dispute in review. The money moves once it can no longer be appealed. */
export async function decideDispute(ctx: ReleaseContext, operatorId: string, input: DecideInput): Promise<Result<Answer<CaseDecided>, CaseError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  const found = await readCase(ctx.pool, ctx, input.disputeId);
  if (found === null) return err({ code: "NOT_FOUND" });
  const note = input.note.trim();
  const id = {
    scope: `staff:${operatorId} disputes.decide`,
    key: input.idempotencyKey,
    request: { disputeId: found.id, outcome: input.outcome, deciding: input.deciding, reason: input.reason, note },
  };
  const decided = await transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<CaseDecided, CaseError>> => {
      const { deal, dispute, holdings } = await lockCase(tx, ctx, found);
      if (deal === null) return err({ code: "NOT_FOUND" });
      const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
      if ("point" in input.deciding) {
        const terms = await tx.query(
          "SELECT jsonb_array_length(document -> 'acceptancePoints') AS points FROM app.deal_terms WHERE deal_id = $1 AND version = $2",
          [deal.id, dispute.terms_version],
        );
        if (input.deciding.point >= (terms.rows[0] as { points: number }).points) return err({ code: "UNKNOWN_POINT" });
      }
      const now = ctx.now();
      const decision = decideCase(rules.value, { dispute: dispute.state as "IN_REVIEW", deal: deal.state, now, holdings });
      if (decision.appealUntil === null) return err({ code: decision.reasons[0] as CaseReason });

      const state = unwrap(transition(disputeMachine, "IN_REVIEW", "decide", "operator"));
      await tx.query(
        `UPDATE app.disputes SET state = $2, outcome = $3, decided_by_id = $4, decided_at = ${TS(5)}, appeal_until = ${TS(6)},
                deciding_point = $7, deciding_term = $8, decision_reason = $9, decision_note = $10, updated_at = ${TS(5)} WHERE id = $1`,
        [
          dispute.id,
          state,
          input.outcome,
          operatorId,
          now,
          decision.appealUntil,
          "point" in input.deciding ? input.deciding.point : null,
          "term" in input.deciding ? (input.deciding.term as DisputeTerm) : null,
          input.reason,
          note,
        ],
      );
      await recordDisputeEvent(tx, ctx, dispute.id, "decide", "IN_REVIEW", state, "operator", operatorId);
      // The record keeps what the person decided, and on what, with the checks that allowed it.
      const record = { ...decision, decided: { outcome: input.outcome, deciding: input.deciding, reason: input.reason, by: operatorId } };
      await recordDecision(tx, deal.id, record, now);
      // Both sides are to be told the decision and its reasons, and until when they may appeal.
      await publish(tx, ctx.mode, "dispute.decided", { dealId: deal.id, disputeId: dispute.id, outcome: input.outcome });
      return ok({ disputeId: dispute.id, state, outcome: input.outcome, appealUntil: decision.appealUntil });
    }),
  );
  // With no time to appeal, it is carried out at once.
  if (decided.ok && !decided.value.replayed && decided.value.response.appealUntil <= ctx.now()) await carryOutIfDue(ctx, found.id);
  return decided;
}

/* ---- Carrying out a decision ---- */

/** Carries out one decided dispute once its appeal time is over. Safe to run any number of times, from several workers. */
export async function carryOutIfDue(ctx: ReleaseContext, disputeId: string): Promise<"settled" | "skipped"> {
  const found = await readCase(ctx.pool, ctx, disputeId);
  if (found === null) return "skipped";
  return unwrap(
    await transact(ctx.pool, async (tx): Promise<Result<"settled" | "skipped", never>> => {
      const { deal, dispute, holdings } = await lockCase(tx, ctx, found);
      const rules = deal === null ? null : ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (deal === null || rules === null || !rules.ok || dispute.outcome === null || dispute.appeal_until === null) return ok("skipped");
      const now = ctx.now();
      const decision = decideCarryOut(rules.value, { dispute: dispute.state as "DECIDED", now, appealUntil: Number(dispute.appeal_until), holdings });
      if (decision.outcome !== "allow") return ok("skipped");
      await recordDecision(tx, deal.id, decision, now);
      await settleFrozenMoney(tx, ctx, deal, dispute.outcome, rules.value, { actor: "operator", actorId: dispute.decided_by_id ?? "" });
      const closed = unwrap(transition(disputeMachine, "DECIDED", "close", "system"));
      await setCaseState(tx, ctx, dispute.id, closed);
      await recordDisputeEvent(tx, ctx, dispute.id, "close", "DECIDED", closed, "system", "");
      await publish(tx, ctx.mode, "dispute.settled", { dealId: deal.id, disputeId: dispute.id, outcome: dispute.outcome });
      return ok("settled");
    }),
  );
}

/** Sends disputes whose time to agree has ended to review, and carries out decisions whose appeal time is over. */
export async function moveDueDisputes(
  ctx: ReleaseContext,
  limit: number,
  onError?: (error: unknown) => void,
): Promise<{ readonly reviewed: number; readonly settled: number }> {
  const now = ctx.now();
  const due = await ctx.pool.query(
    `SELECT d.id, d.state FROM app.disputes d JOIN app.deals x ON x.id = d.deal_id
      WHERE x.mode = $1 AND ((d.state = 'NEGOTIATING' AND d.negotiation_ends_at <= ${TS(2)}) OR (d.state = 'DECIDED' AND d.appeal_until <= ${TS(2)}))
      ORDER BY coalesce(d.appeal_until, d.negotiation_ends_at), d.id LIMIT $3`,
    [ctx.mode, now, limit],
  );
  let reviewed = 0;
  let settled = 0;
  // One that fails must not stop the others.
  for (const row of due.rows as { id: string; state: string }[]) {
    try {
      if (row.state === "NEGOTIATING") reviewed += (await reviewIfNegotiationEnded(ctx, row.id)) === "in_review" ? 1 : 0;
      else settled += (await carryOutIfDue(ctx, row.id)) === "settled" ? 1 : 0;
    } catch (error) {
      onError?.(error);
    }
  }
  return { reviewed, settled };
}
