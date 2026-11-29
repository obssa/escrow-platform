import type { Queryable } from "@escrow/ledger";

/**
 * One worker at a time sends a payout or a refund (fixes from the independent reviews of #22 and #24).
 *
 * Before calling the provider, a worker writes its own token into the row with a time limit, under the row's
 * lock. Another worker that finds a live claim waits and tries later. If a worker dies, its claim runs out and
 * the next one sends again under the same reference. Claims are timed by the database's clock, so a worker
 * whose own clock is wrong cannot misjudge one.
 *
 * Two more rules make a slow worker harmless:
 * - Every provider call made while holding a claim is cut off after `PROVIDER_CALL_MS`, so the calls of one
 *   send end well inside the claim.
 * - Only the first send of a payout or refund may be booked as failed after a refusal, and only by the holder
 *   of the claim. A resend can overlap an earlier request still being handled at the provider, so its refusal
 *   proves nothing: a person is told, and the provider's own status (asked by the poll) still decides.
 */

/** How long a send claim lasts. */
export const SEND_CLAIM_MS = 120_000;

/** The longest one provider call may take while a claim is held. Two calls fit well inside a claim. */
export const PROVIDER_CALL_MS = 30_000;

export type Sendable = "payouts" | "refunds";

/** Takes the send claim of a locked row. False when another worker holds a claim that has not run out. */
export async function claimSend(tx: Queryable, table: Sendable, id: string, sender: string): Promise<boolean> {
  const claimed = await tx.query(
    `UPDATE app.${table} SET sender = $2, sender_until = now() + make_interval(secs => $3)
      WHERE id = $1 AND (sender IS NULL OR sender_until <= now()) RETURNING 1`,
    [id, sender, SEND_CLAIM_MS / 1000],
  );
  return claimed.rows.length === 1;
}

/** Gives up a send claim, if it is still this one. */
export async function releaseSend(db: Queryable, table: Sendable, id: string, sender: string | null): Promise<void> {
  if (sender === null) return;
  await db.query(`UPDATE app.${table} SET sender = NULL, sender_until = NULL WHERE id = $1 AND sender = $2`, [id, sender]);
}

/** Waits for `work` at most `ms`; after that, answers `late` instead. The work itself may still finish later. */
export async function bounded<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutOff = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  try {
    return await Promise.race([work, cutOff]);
  } finally {
    clearTimeout(timer);
  }
}
