import type { Queryable } from "@escrow/ledger";
import { TS } from "./agreement-flow.js";

/**
 * One worker at a time sends a payout or a refund (fix from the independent review of #22).
 *
 * Before calling the provider, a worker writes its own token into the row with a time limit, under the row's
 * lock. Another worker that finds a live claim waits and tries later. Only the holder may book the transfer as
 * failed after a refusal, so a slow worker whose outbox lease ran out cannot undo a send another worker has
 * made since. If a worker dies, its claim runs out and the next one sends again under the same reference.
 */

/** How long a send claim lasts: longer than any provider call is allowed to take. */
export const SEND_CLAIM_MS = 120_000;

export type Sendable = "payouts" | "refunds";

/** Takes the send claim of a locked row. False when another worker holds a claim that has not run out. */
export async function claimSend(
  tx: Queryable,
  table: Sendable,
  row: { readonly id: string; readonly sender: string | null; readonly sender_until: string | null },
  sender: string,
  until: number,
  now: number,
): Promise<boolean> {
  if (row.sender !== null && Number(row.sender_until) > now) return false;
  await tx.query(`UPDATE app.${table} SET sender = $2, sender_until = ${TS(3)} WHERE id = $1`, [row.id, sender, until]);
  return true;
}

/** Gives up a send claim, if it is still this one. */
export async function releaseSend(db: Queryable, table: Sendable, id: string, sender: string | null): Promise<void> {
  if (sender === null) return;
  await db.query(`UPDATE app.${table} SET sender = NULL, sender_until = NULL WHERE id = $1 AND sender = $2`, [id, sender]);
}
