import { err, ok, type Result } from "@escrow/domain";
import { type AgreementRecord, type Context, getAgreementRecord, MS, UUID } from "../deals/agreement-flow.js";
import { allowed, type Staff } from "../http/auth.js";
import type { Json } from "../platform/idempotency.js";

/**
 * What staff read when handling a case (docs/03, sections 8 and 9; docs/04). Read only: every change has its own route
 * and rules. Customers' personal details are not here: people appear by their ids, and the words they wrote to the
 * other side and the case handler (statements, notes) only in the dispute case, for the roles that handle disputes.
 */

type Row = Record<string, Json>;

/** Turns the timestamps a query returned as text (see MS) into numbers. */
function timed(rows: readonly unknown[], ...columns: readonly string[]): Row[] {
  return rows.map((row) => {
    const out = { ...(row as Row) };
    for (const column of columns) if (out[column] !== null && out[column] !== undefined) out[column] = Number(out[column]);
    return out;
  });
}

export const HIDDEN = "(hidden for your role)";

/**
 * What customers and case handlers wrote (statements, notes, the reason for changing terms) can hold personal details
 * that no rule can mask reliably, so only roles with `dispute.words` read it (docs/04). Empty text stays empty.
 */
function hideWords(staff: Staff, row: Row | undefined, ...fields: readonly string[]): void {
  if (row === undefined || allowed(staff, "dispute.words")) return;
  for (const field of fields) if (row[field] !== null && row[field] !== "") row[field] = HIDDEN;
}

/** How a deal was agreed, as this staff member may read it: the terms in full, the reasons for changing them by role. */
export async function agreementFor(ctx: Context, staff: Staff, dealId: string): Promise<Result<AgreementRecord, { readonly code: "NOT_FOUND" }>> {
  const record = await getAgreementRecord(ctx, dealId);
  if (!record.ok) return err({ code: "NOT_FOUND" });
  if (allowed(staff, "dispute.words")) return record;
  return ok({ ...record.value, versions: record.value.versions.map((version) => ({ ...version, reason: version.reason === "" ? "" : HIDDEN })) });
}

export type DisputeCase = {
  readonly dispute: Row;
  /** The agreed terms the dispute is about, first: plain to see before anything either side said. */
  readonly terms: Json;
  readonly offers: readonly Row[];
  readonly appeal: Row | null;
  readonly events: readonly Row[];
  /** How the deal was agreed: every version, every confirmation and acceptance, every state change. */
  readonly agreement: AgreementRecord;
};

/** A dispute as the case handler sees it: the agreement first, then what each side said and did, in order. */
export async function getDisputeCase(ctx: Context, staff: Staff, disputeId: string): Promise<Result<DisputeCase, { readonly code: "NOT_FOUND" }>> {
  if (!UUID.test(disputeId)) return err({ code: "NOT_FOUND" });
  const found = await ctx.pool.query(
    `SELECT d.id, d.deal_id AS "dealId", d.state, d.opened_by AS "openedBy", d.opened_by_id AS "openedById", d.reason, d.terms_version AS "termsVersion",
            d.point_index AS "point", d.term, d.statement, ${MS("d.negotiation_ends_at")} AS "negotiationEndsAt", d.outcome,
            d.decided_by_id AS "decidedById", ${MS("d.decided_at")} AS "decidedAt", ${MS("d.appeal_until")} AS "appealUntil",
            d.deciding_point AS "decidingPoint", d.deciding_term AS "decidingTerm", d.decision_reason AS "decisionReason", d.decision_note AS "decisionNote",
            ${MS("d.created_at")} AS "openedAt"
       FROM app.disputes d JOIN app.deals x ON x.id = d.deal_id WHERE d.id = $1 AND x.mode = $2`,
    [disputeId, ctx.mode],
  );
  const dispute = timed(found.rows, "negotiationEndsAt", "decidedAt", "appealUntil", "openedAt")[0];
  if (dispute === undefined) return err({ code: "NOT_FOUND" });
  const dealId = dispute["dealId"] as string;
  const terms = await ctx.pool.query("SELECT document, quote FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [dealId, dispute["termsVersion"]]);
  const offers = await ctx.pool.query(
    `SELECT id, made_by AS "madeBy", made_by_id AS "madeById", kind, state, ${MS("created_at")} AS "madeAt", closed_by_id AS "closedById", ${MS("closed_at")} AS "closedAt"
       FROM app.dispute_offers WHERE dispute_id = $1 ORDER BY id`,
    [disputeId],
  );
  const appeal = await ctx.pool.query(
    `SELECT appealed_by AS "by", appealed_by_id AS "byId", statement, ${MS("created_at")} AS "at", final_outcome AS "finalOutcome", final_by_id AS "finalById",
            ${MS("final_at")} AS "finalAt", final_point AS "finalPoint", final_term AS "finalTerm", final_reason AS "finalReason", final_note AS "finalNote"
       FROM app.dispute_appeals WHERE dispute_id = $1`,
    [disputeId],
  );
  const events = await ctx.pool.query(
    `SELECT event, from_state AS "from", to_state AS "to", actor, actor_id AS "actorId", offer_id::text AS "offerId", ${MS("at")} AS at
       FROM app.dispute_events WHERE dispute_id = $1 ORDER BY id`,
    [disputeId],
  );
  // Free text can hold personal details that cannot be masked: shown only to roles that decide or oversee cases (docs/04).
  hideWords(staff, dispute, "statement", "decisionNote");
  const appealRow = timed(appeal.rows, "at", "finalAt")[0];
  hideWords(staff, appealRow, "statement", "finalNote");
  // The deal exists, of this mode: the dispute was found through it.
  const agreement = (await agreementFor(ctx, staff, dealId)) as { readonly ok: true; readonly value: AgreementRecord };
  return ok({
    dispute,
    terms: (terms.rows[0] as Row | undefined) ?? null,
    offers: timed(offers.rows, "madeAt", "closedAt"),
    appeal: appealRow ?? null,
    events: timed(events.rows, "at"),
    agreement: agreement.value,
  });
}

export type DealInspection = {
  readonly deal: Row;
  readonly holdings: readonly Row[];
  readonly payments: readonly Row[];
  /** Payouts and refunds, for roles that see payouts (docs/04); null otherwise. */
  readonly payouts: readonly Row[] | null;
  readonly refunds: readonly Row[] | null;
  readonly disputes: readonly Row[];
  readonly events: readonly Row[];
  readonly decisions: readonly Row[];
  /** The ledger entries of the deal's holdings and payments, each with its lines. Only for roles with ledger rights. */
  readonly ledger: readonly Row[] | null;
};

/** Everything about one deal's money in one place: where it is, what moved it, and why. */
export async function inspectDeal(ctx: Context, staff: Staff, dealId: string): Promise<Result<DealInspection, { readonly code: "NOT_FOUND" }>> {
  if (!UUID.test(dealId)) return err({ code: "NOT_FOUND" });
  const found = await ctx.pool.query(
    `SELECT id, mode, state, buyer_id AS "buyerId", seller_id AS "sellerId", rule_set_version AS "ruleSetVersion", terms_version AS "termsVersion", category,
            ${MS("created_at")} AS "createdAt", ${MS("funding_deadline")} AS "fundingDeadline", ${MS("inspection_ends_at")} AS "inspectionEndsAt"
       FROM app.deals WHERE id = $1 AND mode = $2`,
    [dealId, ctx.mode],
  );
  const deal = timed(found.rows, "createdAt", "fundingDeadline", "inspectionEndsAt")[0];
  if (deal === undefined) return err({ code: "NOT_FOUND" });
  const holdings = await ctx.pool.query(
    // What the ledger holds for the deal itself (deal_held). After release the money is owed to the seller or in transit,
    // not held: the ledger lines say where. Balances are for ledger roles only.
    `SELECT h.id, h.state, h.amount::text AS amount, CASE WHEN $2 THEN coalesce(b.balance, 0)::text END AS held
       FROM app.holdings h LEFT JOIN ledger.balances b ON b.account_kind = 'deal_held' AND b.account_subject = h.id::text
      WHERE h.deal_id = $1 ORDER BY h.id`,
    [dealId, allowed(staff, "ledger.read")],
  );
  const payments = await ctx.pool.query(
    `SELECT id, holding_id AS "holdingId", state, result, reason, amount::text AS amount, ${MS("created_at")} AS "createdAt", ${MS("watch_until")} AS "watchUntil"
       FROM app.payments WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const payouts = await ctx.pool.query(
    `SELECT id, holding_id AS "holdingId", state, amount::text AS amount, attempt, attention, hold, coalesce(retry_reference, id)::text AS reference, ${MS("created_at")} AS "createdAt"
       FROM app.payouts WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const refunds = await ctx.pool.query(
    `SELECT id, payment_id AS "paymentId", holding_id AS "holdingId", source, reason, state, amount::text AS amount, attempt, attention, hold, ${MS("created_at")} AS "createdAt"
       FROM app.refunds WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const disputes = await ctx.pool.query(
    `SELECT id, state, opened_by AS "openedBy", reason, outcome, ${MS("created_at")} AS "openedAt" FROM app.disputes WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const events = await ctx.pool.query(
    `SELECT event, from_state AS "from", to_state AS "to", actor, actor_id AS "actorId", ${MS("at")} AS at FROM app.deal_events WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const decisions = await ctx.pool.query(
    `SELECT kind, outcome, rule_set_version AS "ruleSetVersion", ${MS("at")} AS at FROM app.decisions WHERE deal_id = $1 ORDER BY at, id`,
    [dealId],
  );

  let ledger: Row[] | null = null;
  if (allowed(staff, "ledger.read")) {
    const references = [...holdings.rows, ...payments.rows].map((row) => (row as { id: string }).id);
    const entries = await ctx.pool.query(
      `SELECT e.id::text AS id, e.event, e.reference, e.idempotency_key AS key, ${MS("e.posted_at")} AS "postedAt",
              json_agg(json_build_object('account', p.account_kind || CASE WHEN p.account_subject = '' THEN '' ELSE ':' || p.account_subject END,
                                         'direction', p.direction, 'amount', p.amount::text) ORDER BY p.line) AS lines
         FROM ledger.entries e JOIN ledger.postings p ON p.entry_id = e.id
        WHERE e.reference = ANY($1) GROUP BY e.id ORDER BY e.id`,
      [references],
    );
    ledger = timed(entries.rows, "postedAt");
  }
  return ok({
    deal,
    holdings: holdings.rows as Row[],
    payments: timed(payments.rows, "createdAt", "watchUntil"),
    payouts: allowed(staff, "payouts.read") ? timed(payouts.rows, "createdAt") : null,
    refunds: allowed(staff, "payouts.read") ? timed(refunds.rows, "createdAt") : null,
    disputes: timed(disputes.rows, "openedAt"),
    events: timed(events.rows, "at"),
    decisions: timed(decisions.rows, "at"),
    ledger,
  });
}
