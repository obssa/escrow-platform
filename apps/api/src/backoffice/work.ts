import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import type { Context } from "../deals/agreement-flow.js";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import type { Staff, StaffRole } from "../http/auth.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, type Json, validIdempotencyKey } from "../platform/idempotency.js";

/**
 * The back office's work queue (docs/03, section 9; docs/04). Every message for a person that the system queues (a
 * payout waiting for approval, a dispute in review, money that could not be used, a provider answer that cannot be
 * right) is a work item. Staff see the items their role handles, oldest first, and mark each one handled with a note.
 * Handling records who and why, in rows only ever added to; it does not itself move money: the tools that do (approve,
 * requeue, lift a hold, decide a dispute) have their own routes and rules.
 */

/** The messages for people, and the roles that handle each. Anything else in the outbox is for the worker or for customers. */
export const WORK_TOPICS = {
  "payout.approval_needed": ["administrator", "finance"],
  "payout.attention": ["administrator", "finance"],
  "refund.attention": ["administrator", "finance"],
  "payment.attention": ["administrator", "finance"],
  "payment.unmatched": ["administrator", "finance"],
  "deal.review_needed": ["administrator", "support", "compliance"],
  "deal.handover_locked": ["administrator", "support"],
  "dispute.review_needed": ["administrator", "dispute_handler"],
  "dispute.appealed": ["administrator", "dispute_handler"],
} as const satisfies Record<string, readonly StaffRole[]>;

export type WorkTopic = keyof typeof WORK_TOPICS;

/** The topics this role handles. */
export function topicsFor(role: StaffRole): WorkTopic[] {
  return (Object.keys(WORK_TOPICS) as WorkTopic[]).filter((topic) => (WORK_TOPICS[topic] as readonly StaffRole[]).includes(role));
}

export type WorkItem = {
  readonly id: string;
  readonly topic: WorkTopic;
  /** What the message is about: ids and short codes only, never personal data. */
  readonly payload: Json;
  readonly createdAt: number;
};

/** The open items this staff member's role handles, in this mode, oldest first. */
export async function listWork(ctx: Context, staff: Staff, limit: number): Promise<{ readonly items: readonly WorkItem[] }> {
  const topics = topicsFor(staff.role);
  const found = await ctx.pool.query(
    `SELECT id, topic, payload, ${MS("created_at")} AS created_at FROM app.outbox
      WHERE mode = $1 AND topic = ANY($2) AND done_at IS NULL ORDER BY created_at, id LIMIT $3`,
    [ctx.mode, topics, Math.min(Math.max(limit, 1), 200)],
  );
  return {
    items: (found.rows as { id: string; topic: WorkTopic; payload: Json; created_at: string }[]).map((row) => ({
      id: row.id,
      topic: row.topic,
      payload: row.payload,
      createdAt: Number(row.created_at),
    })),
  };
}

export type WorkError = IdempotencyError | { readonly code: "NOT_FOUND" } | { readonly code: "ALREADY_HANDLED" };

export type WorkHandled = { readonly id: string; readonly handledBy: string; readonly at: number };

/**
 * A staff member marks an item handled, saying what they did. Only an item their role handles: any other is not
 * found. Handled once; asking again with the same key answers the same.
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
      const found = await tx.query("SELECT id, topic, done_at FROM app.outbox WHERE id = $1 AND mode = $2 AND topic = ANY($3) FOR UPDATE", [
        input.workId,
        ctx.mode,
        topicsFor(staff.role),
      ]);
      const item = found.rows[0] as { id: string; topic: string; done_at: Date | null } | undefined;
      if (item === undefined) return err({ code: "NOT_FOUND" });
      if (item.done_at !== null) return err({ code: "ALREADY_HANDLED" });
      const now = ctx.now();
      await tx.query(`INSERT INTO app.work_handled (outbox_id, staff_id, staff_role, note, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
        item.id,
        staff.staffId,
        staff.role,
        note,
        now,
      ]);
      await tx.query(`UPDATE app.outbox SET done_at = ${TS(2)} WHERE id = $1`, [item.id, now]);
      return ok({ id: item.id, handledBy: staff.staffId, at: now });
    }),
  );
}
