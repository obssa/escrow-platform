import { TS } from "../deals/agreement-flow.js";
import type { Pool } from "../platform/db.js";

/** What a staff member can look at that holds a customer's personal data, one record a successful read (docs/04, section 9). */
export type Viewed = "deal" | "dispute" | "agreement";

/**
 * Records that a staff member was shown a deal, a dispute or an agreement (`app.staff_views`, sealed with the audit log).
 * The server writes it before sending the answer, so what could not be recorded is not shown.
 */
export async function recordView(
  ctx: { readonly pool: Pool; readonly mode: string; readonly now: () => number },
  staffId: string,
  what: Viewed,
  subjectId: string,
): Promise<void> {
  await ctx.pool.query(`INSERT INTO app.staff_views (mode, staff_id, what, subject_id, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    ctx.mode,
    staffId,
    what,
    subjectId,
    ctx.now(),
  ]);
}
