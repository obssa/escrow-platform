import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import type { Context } from "../deals/agreement-flow.js";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import type { Staff, StaffRole } from "../http/auth.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, type Json, validIdempotencyKey } from "../platform/idempotency.js";

/**
 * The back office's work queue (docs/03, section 9.1; docs/04). Every message the system queues for a person (a payout
 * waiting for approval, a dispute in review, money that could not be used, work the worker had to set aside) is a work
 * item. Staff see the items their role handles, oldest first, and mark each one handled with a note.
 *
 * An item stays in the queue while the thing it is about is still open: a payout waiting for approval cannot be
 * marked handled, only approved (review of #50). Acting on it with the tool that does (approving, deciding a dispute)
 * closes the item, with who and why. Marking handled moves no money.
 */

/** The messages for people, and the roles that handle each. Anything else in the outbox is for the worker or for customers. */
export const WORK_TOPICS = {
  "payout.approval_needed": ["administrator", "finance"],
  "payout.attention": ["administrator", "finance"],
  "refund.attention": ["administrator", "finance"],
  "payment.attention": ["administrator", "finance"],
  "payment.unmatched": ["administrator", "finance"],
  /** Work the worker failed at again and again and set aside: a payout or refund not sent, a callback not handled. */
  "worker.set_aside": ["administrator", "finance"],
  /** A deal held up for a person: rules or risk at the end of the checking time, a stuck expiry, many handover codes. */
  "deal.review_needed": ["administrator", "support", "compliance"],
  "deal.handover_locked": ["administrator", "support"],
  "dispute.review_needed": ["administrator", "dispute_handler"],
  "dispute.appealed": ["administrator", "dispute_handler"],
  /** A change to who has access (an invitation, a new role) waiting for a second person (docs/04: second-person approvals). */
  "staff.change_proposed": ["administrator", "finance", "compliance"],
} as const satisfies Record<string, readonly StaffRole[]>;

export type WorkTopic = keyof typeof WORK_TOPICS;

/** The topics this role handles. */
export function topicsFor(role: StaffRole): WorkTopic[] {
  return (Object.keys(WORK_TOPICS) as WorkTopic[]).filter((topic) => (WORK_TOPICS[topic] as readonly StaffRole[]).includes(role));
}

/** How many handover codes a deal may have (HANDOVER_CODES in handover-flow.ts; a test keeps them equal). Kept here to avoid an import cycle. */
export const HANDOVER_CODE_LIMIT = 10;

/**
 * For each topic whose subject can still be open, the query that says so. While it returns a row, the item cannot be
 * marked handled: the tool that settles it must be used. Topics not listed are for information, or have no tool yet.
 */
const STILL_OPEN: Partial<Record<WorkTopic, { readonly sql: string; readonly key: string }>> = {
  "payout.approval_needed": { sql: "SELECT 1 FROM app.payouts WHERE id = $1::uuid AND state = 'AWAITING_APPROVAL'", key: "payoutId" },
  // A note on a payout or refund that went through after all is history, not open work; a hold always is (review of #52).
  "payout.attention": {
    sql: "SELECT 1 FROM app.payouts WHERE id = $1::uuid AND ((state <> 'CONFIRMED' AND attention IS NOT NULL) OR hold IS NOT NULL)",
    key: "payoutId",
  },
  "refund.attention": {
    sql: "SELECT 1 FROM app.refunds WHERE id = $1::uuid AND ((state <> 'CONFIRMED' AND attention IS NOT NULL) OR hold IS NOT NULL)",
    key: "refundId",
  },
  // A deal referred to a person at the end of its checking time is never referred again: while it is still being
  // checked with its money held, the item stays open (the buyer accepting, or a dispute, settles it).
  // A deal is held up for one of three reasons, each reported once only: it stays open while that reason lasts.
  // Referred at the end of its checking time; stuck before expiry (the buyer may have paid); out of handover codes.
  "deal.review_needed": {
    sql: `SELECT 1 FROM app.deals d WHERE d.id = $1::uuid AND (
             (d.state = 'INSPECTING' AND d.auto_release_checked_at IS NOT NULL)
          OR (d.state IN ('PROPOSED', 'AGREED') AND d.expiry_flagged_at IS NOT NULL)
          OR (d.state = 'ACTIVE' AND EXISTS (SELECT 1 FROM app.handover_codes c WHERE c.deal_id = d.id AND c.issued_count >= ${HANDOVER_CODE_LIMIT})))`,
    key: "dealId",
  },
  "dispute.review_needed": { sql: "SELECT 1 FROM app.disputes WHERE id = $1::uuid AND state = 'IN_REVIEW'", key: "disputeId" },
  "dispute.appealed": { sql: "SELECT 1 FROM app.disputes WHERE id = $1::uuid AND state = 'APPEALED'", key: "disputeId" },
  "staff.change_proposed": { sql: "SELECT 1 FROM app.staff_changes WHERE id = $1::uuid AND outcome IS NULL", key: "changeId" },
  "worker.set_aside": {
    sql: "SELECT 1 FROM app.outbox WHERE id = $1::uuid AND dead_at IS NOT NULL UNION ALL SELECT 1 FROM app.inbox WHERE id = $1::uuid AND dead_at IS NOT NULL",
    key: "rowId",
  },
};

export type WorkItem = {
  readonly id: string;
  readonly topic: WorkTopic;
  /** What the message is about: ids and short codes only, never personal data. */
  readonly payload: Json;
  readonly createdAt: number;
};

/** The open items this staff member's role handles, in this mode, oldest first, and how many are open in all. */
export async function listWork(ctx: Context, staff: Staff, limit: number): Promise<{ readonly items: readonly WorkItem[]; readonly open: number }> {
  const topics = topicsFor(staff.role);
  const found = await ctx.pool.query(
    `SELECT id, topic, payload, ${MS("created_at")} AS created_at FROM app.outbox
      WHERE mode = $1 AND topic = ANY($2) AND done_at IS NULL ORDER BY created_at, id LIMIT $3`,
    [ctx.mode, topics, Math.min(Math.max(limit, 1), 200)],
  );
  const counted = await ctx.pool.query("SELECT count(*)::int AS n FROM app.outbox WHERE mode = $1 AND topic = ANY($2) AND done_at IS NULL", [ctx.mode, topics]);
  return {
    items: (found.rows as { id: string; topic: WorkTopic; payload: Json; created_at: string }[]).map((row) => ({
      id: row.id,
      topic: row.topic,
      payload: row.payload,
      createdAt: Number(row.created_at),
    })),
    open: (counted.rows[0] as { n: number }).n,
  };
}

export type WorkError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "ALREADY_HANDLED" }
  /** What the item is about is still open: use the tool that settles it (approve, decide, retry...). */
  | { readonly code: "STILL_OPEN" }
  /** Only work set aside by the worker can be retried. */
  | { readonly code: "NOT_RETRYABLE" };

export type WorkHandled = { readonly id: string; readonly handledBy: string; readonly at: number };

interface ItemRow {
  readonly id: string;
  readonly topic: WorkTopic;
  readonly payload: Record<string, unknown>;
  readonly done_at: Date | null;
}

/** The item, locked, if it is of this mode and of a topic this role handles. */
async function lockItem(tx: Queryable, ctx: Context, staff: Staff, workId: string): Promise<ItemRow | null> {
  const found = await tx.query("SELECT id, topic, payload, done_at FROM app.outbox WHERE id = $1 AND mode = $2 AND topic = ANY($3) FOR UPDATE", [
    workId,
    ctx.mode,
    topicsFor(staff.role),
  ]);
  return (found.rows[0] as ItemRow | undefined) ?? null;
}

async function markHandled(tx: Queryable, ctx: Pick<Context, "now">, itemId: string, staffId: string, role: string, note: string): Promise<number> {
  const now = ctx.now();
  await tx.query(`INSERT INTO app.work_handled (outbox_id, staff_id, staff_role, note, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    itemId,
    staffId,
    role,
    note,
    now,
  ]);
  await tx.query(`UPDATE app.outbox SET done_at = ${TS(2)} WHERE id = $1`, [itemId, now]);
  return now;
}

/** Whether what the item is about is still open. */
async function stillOpen(tx: Queryable, item: ItemRow): Promise<boolean> {
  const check = STILL_OPEN[item.topic];
  if (check === undefined) return false;
  const subject = item.payload[check.key];
  if (typeof subject !== "string" || !UUID.test(subject)) return false;
  return (await tx.query(check.sql, [subject])).rows.length > 0;
}

/**
 * A staff member marks an item handled, saying what they did. Only an item their role handles (any other is not
 * found), and only once what it is about is settled. Handled once; asking again with the same key answers the same.
 */
export async function handleWork(
  ctx: Context,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly workId: string; readonly note: string },
): Promise<Result<Answer<WorkHandled>, WorkError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.workId)) return err({ code: "NOT_FOUND" });
  const note = input.note.trim();
  const id = { scope: `staff:${staff.staffId} work.handled`, key: input.idempotencyKey, request: { workId: input.workId, note } };
  return transact(ctx.pool, (tx: Queryable) =>
    idempotent(tx, id, async (): Promise<Result<WorkHandled, WorkError>> => {
      const item = await lockItem(tx, ctx, staff, input.workId);
      if (item === null) return err({ code: "NOT_FOUND" });
      if (item.done_at !== null) return err({ code: "ALREADY_HANDLED" });
      if (await stillOpen(tx, item)) return err({ code: "STILL_OPEN" });
      const at = await markHandled(tx, ctx, item.id, staff.staffId, staff.role, note);
      return ok({ id: item.id, handledBy: staff.staffId, at });
    }),
  );
}

/**
 * Puts work the worker set aside back for it to try again (a payout or refund to send, a callback to handle). Safe:
 * sending and settling are safe to repeat. If it fails again as often, it is set aside again and a new item appears.
 */
export async function retrySetAside(
  ctx: Context,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly workId: string },
): Promise<Result<Answer<WorkHandled>, WorkError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.workId)) return err({ code: "NOT_FOUND" });
  const id = { scope: `staff:${staff.staffId} work.retry`, key: input.idempotencyKey, request: { workId: input.workId } };
  return transact(ctx.pool, (tx: Queryable) =>
    idempotent(tx, id, async (): Promise<Result<WorkHandled, WorkError>> => {
      const item = await lockItem(tx, ctx, staff, input.workId);
      if (item === null) return err({ code: "NOT_FOUND" });
      if (item.topic !== "worker.set_aside") return err({ code: "NOT_RETRYABLE" });
      if (item.done_at !== null) return err({ code: "ALREADY_HANDLED" });
      const table = item.payload["queue"] === "inbox" ? "app.inbox" : "app.outbox";
      const revived = await tx.query(
        `UPDATE ${table} SET done_at = NULL, dead_at = NULL, failures = 0, claimed_until = NULL, lease = NULL, available_at = now() WHERE id = $1::uuid AND dead_at IS NOT NULL RETURNING id`,
        [String(item.payload["rowId"])],
      );
      if (revived.rows.length === 0) return err({ code: "NOT_RETRYABLE" });
      const at = await markHandled(tx, ctx, item.id, staff.staffId, staff.role, "Put back for the worker to try again.");
      return ok({ id: item.id, handledBy: staff.staffId, at });
    }),
  );
}

/**
 * The tool that settles something closes its open work items, recording who and what (approving a payout, deciding a
 * dispute). Inside the tool's own transaction.
 */
export async function closeWorkFor(
  tx: Queryable,
  ctx: Pick<Context, "mode" | "now">,
  p: { readonly topic: WorkTopic; readonly key: string; readonly subject: string; readonly staffId: string; readonly note: string },
): Promise<void> {
  const open = await tx.query("SELECT id FROM app.outbox WHERE mode = $1 AND topic = $2 AND payload ->> $3 = $4 AND done_at IS NULL FOR UPDATE", [
    ctx.mode,
    p.topic,
    p.key,
    p.subject,
  ]);
  for (const row of open.rows as { id: string }[]) await markHandled(tx, ctx, row.id, p.staffId, "by_action", p.note);
}
