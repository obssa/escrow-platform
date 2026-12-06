import { TS } from "../deals/agreement-flow.js";
import type { Pool } from "../platform/db.js";

/** What a staff member can look at that holds a customer's personal data, one record a successful read (docs/04, section 9). */
export type Viewed = "deal" | "dispute" | "agreement";

/**
 * Records that a staff member was shown a deal, a dispute or an agreement (`app.staff_views`, sealed with the audit log).
 * The server writes it before sending the answer, so what could not be recorded is not shown. A dispute's deal is kept
 * with it, so every view of one deal is found together.
 */
export async function recordView(
  ctx: { readonly pool: Pool; readonly mode: string; readonly now: () => number },
  staffId: string,
  what: Viewed,
  subjectId: string,
): Promise<void> {
  await ctx.pool.query(
    `INSERT INTO app.staff_views (mode, staff_id, what, subject_id, deal_id, at)
     SELECT $1, $2, $3, $4::text, CASE WHEN $3 = 'dispute' THEN (SELECT deal_id FROM app.disputes WHERE id = $4::text::uuid) ELSE $4::text::uuid END, ${TS(5)}`,
    [ctx.mode, staffId, what, subjectId, ctx.now()],
  );
}
