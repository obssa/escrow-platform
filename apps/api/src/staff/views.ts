import { TS } from "../deals/agreement-flow.js";
import { Refusal } from "../http/problem.js";
import type { Pool } from "../platform/db.js";

/** What a staff member can look at that holds a customer's personal data, one record a successful read (docs/04, section 9). */
export type Viewed = "deal" | "dispute" | "agreement";

/**
 * Why a staff member opens a deal, a dispute or an agreement: one of a fixed list, said before anything is shown
 * (docs/04, section 9). Codes, not free text, so the record never holds what a person typed about a customer.
 */
export const VIEW_REASONS = ["work_queue", "customer_contact", "dispute", "money_check", "compliance_review", "incident"] as const;
export type ViewReason = (typeof VIEW_REASONS)[number];

/** The reason given in a read's query string; a read that gives none, or one not on the list, is refused before anything is looked up. */
export function viewReasonOf(query: unknown): ViewReason {
  const given = query !== null && typeof query === "object" ? (query as { reason?: unknown }).reason : undefined;
  if (typeof given === "string" && (VIEW_REASONS as readonly string[]).includes(given)) return given as ViewReason;
  throw new Refusal("VIEW_REASON_NEEDED");
}

/**
 * Records that a staff member was shown a deal, a dispute or an agreement, and why (`app.staff_views`, sealed with the
 * audit log). The server writes it before sending the answer, so what could not be recorded is not shown. A dispute's
 * deal is kept with it, so every view of one deal is found together.
 */
export async function recordView(
  ctx: { readonly pool: Pool; readonly mode: string; readonly now: () => number },
  staffId: string,
  what: Viewed,
  subjectId: string,
  reason: ViewReason,
): Promise<void> {
  await ctx.pool.query(
    `INSERT INTO app.staff_views (mode, staff_id, what, subject_id, deal_id, at, reason)
     SELECT $1, $2, $3, $4::text, CASE WHEN $3 = 'dispute' THEN (SELECT deal_id FROM app.disputes WHERE id = $4::text::uuid) ELSE $4::text::uuid END, ${TS(5)}, $6`,
    [ctx.mode, staffId, what, subjectId, ctx.now(), reason],
  );
}
