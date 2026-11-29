import { dealMachine, decideExpiry, holdingMachine, ok, paymentMachine, type Result, ruleSetVersion, transition, unwrap } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { publish } from "../platform/queue.js";
import { loadDeal, recordDecision, recordEvent, TS } from "./agreement-flow.js";
import { type FundingContext, type Settled, settlePayment } from "./funding-flow.js";

/**
 * Deals that run out of time (docs/03-domain-and-money.md, section 4.4): a proposal nobody accepted, and an
 * agreed deal nobody paid. Both expire, which frees the limits they held.
 *
 * Before an agreed deal expires, every payment of it still in progress is settled with the provider, so a buyer
 * who paid in time gets the deal and not a refund. It does not expire while the provider cannot say, nor within the
 * grace time while a payment is still in progress. A payment that succeeds after the deal has expired is recorded
 * as owed back and sent back automatically (section 4.3). The provider is never called inside a transaction.
 */

export type Expiry =
  | "expired"
  /** One of its payments was paid in time: the deal is now active. */
  | "funded"
  /** Overdue, but the buyer may have paid in time. Looked at again later. */
  | "postponed"
  /** Not overdue, no longer waiting, or not this mode's. */
  | "skipped";

/** How long an overdue deal that could not expire yet is left alone before it is looked at again. */
const LOOK_AGAIN_MS = 60_000;

/** How long after its deadline a deal held open by a provider that gives no usable answer is reported to a person. */
const REPORT_STUCK_AFTER_MS = 24 * 3_600_000;

/** How long a payment closed by expiry is still asked about, in case it was paid after all. Reconciliation covers the rest. */
export const LATE_PAYMENT_WATCH_MS = 3 * 24 * 3_600_000;

/**
 * A deal a day past its deadline that still cannot expire is reported to a person, once, whatever holds it up: a
 * provider that gives no usable answer, a rule set that cannot be read, or an expiry that keeps failing.
 */
async function reportIfLong(db: Queryable, ctx: FundingContext, dealId: string, now: number, reason: string): Promise<void> {
  const first = await db.query(
    `UPDATE app.deals SET expiry_flagged_at = ${TS(2)}
      WHERE id = $1 AND expiry_flagged_at IS NULL AND coalesce(funding_deadline, acceptance_deadline) < ${TS(3)} RETURNING 1`,
    [dealId, now, now - REPORT_STUCK_AFTER_MS],
  );
  if (first.rows.length === 1) await publish(db, ctx.mode, "deal.review_needed", { dealId, reasons: [reason] });
}

/** What the provider's answers about the deal's open payments mean for its expiry. */
function openPaymentsAfter(outcomes: readonly Settled[]): "none" | "pending" | "unanswered" {
  if (outcomes.includes("retry")) return "unanswered";
  return outcomes.includes("not_yet") ? "pending" : "none";
}

/** Expires one deal if its time to accept or to pay has run out. Safe to run any number of times, from several workers. */
export async function expireIfOverdue(ctx: FundingContext, dealId: string): Promise<Expiry> {
  const read = await loadDeal(ctx.pool, ctx, dealId, false);
  if (read === null || (read.state !== "PROPOSED" && read.state !== "AGREED")) return "skipped";

  // 1. For an agreed deal that is past its time to pay: ask the provider about each payment still in progress.
  const outcomes: Settled[] = [];
  const asked = new Set<string>();
  if (read.state === "AGREED" && read.funding_deadline !== null && ctx.now() > Number(read.funding_deadline)) {
    const open = await ctx.pool.query("SELECT id FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING') ORDER BY id", [read.id]);
    for (const row of open.rows as { id: string }[]) {
      const settled = await settlePayment(ctx, row.id);
      if (settled === "funded") return "funded";
      outcomes.push(settled);
      asked.add(row.id);
    }
  }

  // 2. Decide, and act, under the deal's lock. Anything that changed meanwhile (paid, cancelled) is seen here.
  const result = await transact(ctx.pool, async (tx): Promise<Result<Expiry, never>> => {
    const deal = await loadDeal(tx, ctx, dealId, true);
    if (deal === null) return ok("skipped");
    const now = ctx.now();
    const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
    if (!rules.ok) {
      // It cannot be decided now; it is looked at again later, so it never holds up the others.
      await tx.query(`UPDATE app.deals SET expiry_next_at = ${TS(2)} WHERE id = $1`, [deal.id, now + LOOK_AGAIN_MS]);
      await reportIfLong(tx, ctx, deal.id, now, "EXPIRY_RULES_UNAVAILABLE");
      return ok("skipped");
    }
    const deadline = deal.state === "PROPOSED" ? Number(deal.acceptance_deadline) : deal.funding_deadline === null ? null : Number(deal.funding_deadline);
    const decision = decideExpiry(rules.value, { deal: deal.state, deadline, now, openPayments: openPaymentsAfter(outcomes) });

    if (decision.event === null) {
      const waiting = decision.reasons.includes("PAYMENT_MAY_STILL_ARRIVE") || decision.reasons.includes("PROVIDER_UNANSWERED");
      if (!waiting) return ok("skipped");
      await tx.query(`UPDATE app.deals SET expiry_next_at = ${TS(2)} WHERE id = $1`, [deal.id, now + LOOK_AGAIN_MS]);
      // Held open a day past its deadline because the provider gives no usable answer: a person is told, once.
      if (decision.reasons.includes("PROVIDER_UNANSWERED")) await reportIfLong(tx, ctx, deal.id, now, "EXPIRY_HELD_BY_PROVIDER");
      return ok("postponed");
    }

    // Payments still shown as in progress are closed on our side. If one is paid after all, it is sent back.
    const open = await tx.query("SELECT id, state FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING') FOR UPDATE", [deal.id]);
    const rows = open.rows as { id: string; state: "CREATED" | "PENDING" }[];
    // A payment started since the provider was asked (it was begun just in time) has not been given its grace: look again.
    if (rows.some((payment) => !asked.has(payment.id))) {
      await tx.query(`UPDATE app.deals SET expiry_next_at = ${TS(2)} WHERE id = $1`, [deal.id, now]);
      return ok("postponed");
    }
    for (const payment of rows) {
      const closed = unwrap(transition(paymentMachine, payment.state, "expire", "system"));
      await tx.query(`UPDATE app.payments SET state = $2, reason = 'DEAL_EXPIRED', watch_until = ${TS(4)}, updated_at = ${TS(3)} WHERE id = $1`, [
        payment.id,
        closed,
        now,
        now + LATE_PAYMENT_WATCH_MS,
      ]);
    }
    // Nothing was paid into it, so the holding simply closes. A holding with money in it is never touched here.
    const holdings = await tx.query("SELECT id FROM app.holdings WHERE deal_id = $1 AND state = 'UNFUNDED' FOR UPDATE", [deal.id]);
    const closedHolding = unwrap(transition(holdingMachine, "UNFUNDED", "close", "system"));
    for (const holding of holdings.rows as { id: string }[]) {
      await tx.query(`UPDATE app.holdings SET state = $2, updated_at = ${TS(3)} WHERE id = $1`, [holding.id, closedHolding, now]);
    }
    const expired = unwrap(transition(dealMachine, deal.state, decision.event, "system"));
    await tx.query(`UPDATE app.deals SET state = $2, expiry_next_at = NULL, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, expired, now]);
    await recordEvent(tx, ctx, deal.id, decision.event, deal.state, expired, "system", "");
    await recordDecision(tx, deal.id, decision, now);
    // Both people are to be told (by message, once notifications are built).
    await publish(tx, ctx.mode, "deal.expired", { dealId: deal.id, reason: decision.event });
    return ok("expired");
  });
  return unwrap(result);
}

/** Expires every overdue deal of this mode, oldest deadline first. Run it on a schedule. */
export async function expireOverdueDeals(ctx: FundingContext, limit: number, onError?: (error: unknown) => void): Promise<Record<Expiry | "error", number>> {
  const tally: Record<Expiry | "error", number> = { expired: 0, funded: 0, postponed: 0, skipped: 0, error: 0 };
  const now = ctx.now();
  const due = await ctx.pool.query(
    `SELECT id FROM app.deals
      WHERE mode = $1 AND (expiry_next_at IS NULL OR expiry_next_at <= ${TS(2)})
        AND ((state = 'PROPOSED' AND acceptance_deadline < ${TS(2)}) OR (state = 'AGREED' AND funding_deadline < ${TS(2)}))
      ORDER BY coalesce(funding_deadline, acceptance_deadline), id LIMIT $3`,
    [ctx.mode, now, limit],
  );
  // One deal that fails to expire must not stop the others.
  for (const row of due.rows as { id: string }[]) {
    try {
      tally[await expireIfOverdue(ctx, row.id)] += 1;
    } catch (error) {
      onError?.(error);
      tally.error += 1;
      // Looked at again later, so a deal that keeps failing never holds up the others; reported if it goes on.
      try {
        await ctx.pool.query(`UPDATE app.deals SET expiry_next_at = ${TS(2)} WHERE id = $1`, [row.id, now + LOOK_AGAIN_MS]);
        await reportIfLong(ctx.pool, ctx, row.id, now, "EXPIRY_FAILING");
      } catch (second) {
        // The database itself is failing: told once more, and the pass goes on to the next deal.
        onError?.(second);
      }
    }
  }
  return tally;
}
