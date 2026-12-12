import type { Money } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { confirmTransfer, type PaymentProvider } from "@escrow/payments";

/**
 * One worker at a time sends a payout or a refund (fixes from the independent reviews of #22, #24 and #26).
 *
 * Before calling the provider, a worker writes its own token into the row with a time limit, under the row's
 * lock. Another worker that finds a live claim waits and tries later. If a worker dies, its claim runs out and
 * the next one sends again under the same reference. Claims are timed by the database's clock, so a worker
 * whose own clock is wrong cannot misjudge one.
 *
 * Three more rules make a slow worker harmless:
 * - Every provider call made while holding a claim is cut off after `PROVIDER_CALL_MS`, so the calls of one
 *   send end well inside the claim.
 * - Every request whose outcome we never learn (no answer, a cut-off call, a crash before the answer was kept)
 *   is remembered with its time (`unanswered_at`). A definite answer from the provider clears it.
 * - A refusal is booked as a failure only by the holder of the claim, and only when no unanswered request was
 *   made within `SEND_CLAIM_MS`: such a request may still be made by the provider. Until that time has passed
 *   the send waits and is tried again, so a refusal is never booked too early, and never left standing for ever.
 */

/** How long a send claim lasts, and how long an unanswered request is taken to be possibly still in hand. */
export const SEND_CLAIM_MS = 120_000;

/** The longest one provider call may take while a claim is held. Two calls fit well inside a claim. */
export const PROVIDER_CALL_MS = 30_000;

export type Sendable = "payouts" | "refunds";

/** Takes the send claim of a locked row. False when another worker holds a claim that has not run out. */
export async function claimSend(tx: Queryable, table: Sendable, id: string, sender: string): Promise<boolean> {
  const claimed = await tx.query(
    `UPDATE app.${table} SET sender = $2, sender_until = clock_timestamp() + make_interval(secs => $3)
      WHERE id = $1 AND (sender IS NULL OR sender_until <= clock_timestamp()) RETURNING 1`,
    [id, sender, SEND_CLAIM_MS / 1000],
  );
  return claimed.rows.length === 1;
}

/** What was known about earlier requests when this one started. */
export interface Started {
  /** When the latest earlier request with no known outcome was made, as stored; null when there is none. */
  readonly unansweredBefore: string | null;
  /** True when that request is recent enough that the provider may still make it. */
  readonly earlierMayStillHappen: boolean;
  /**
   * True when this is the first request ever sent under its reference. Only then can a refusal not be about an earlier
   * one: whatever an earlier request's answer was, and whether or not it was recorded (security audit M3, review of #205).
   */
  readonly first: boolean;
}

/** Called under the row's lock, just before a request goes to the provider: until an answer comes back, its outcome is unknown. */
export async function requestStarts(tx: Queryable, table: Sendable, id: string, first: boolean): Promise<Started> {
  const result = await tx.query(
    `WITH before AS (SELECT unanswered_at FROM app.${table} WHERE id = $1)
     UPDATE app.${table} SET unanswered_at = clock_timestamp(), requests = requests + 1 WHERE id = $1
     RETURNING (SELECT unanswered_at::text FROM before) AS before,
               coalesce((SELECT unanswered_at FROM before) > clock_timestamp() - make_interval(secs => $2), false) AS recent`,
    [id, SEND_CLAIM_MS / 1000],
  );
  const row = result.rows[0] as { before: string | null; recent: boolean };
  return { unansweredBefore: row.before, earlierMayStillHappen: row.recent, first };
}

/** The provider gave a definite answer to this request, so its outcome is known: only earlier unknowns remain. */
export async function requestAnswered(db: Queryable, table: Sendable, id: string, sender: string, started: Started): Promise<void> {
  await db.query(`UPDATE app.${table} SET unanswered_at = $3::timestamptz WHERE id = $1 AND sender = $2`, [id, sender, started.unansweredBefore]);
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

/* ---- Sending again after a person has fixed the cause ---- */

/** Why a person sends a payout or refund again. A short code, never free text, which could hold personal data. */
export const REQUEUE_REASONS = [
  /** The seller's account to be paid into was added or corrected. */
  "DESTINATION_FIXED",
  /** Our balance at the provider was topped up. */
  "BALANCE_TOPPED_UP",
  /** The provider fixed a fault on its side. */
  "PROVIDER_ISSUE_RESOLVED",
  /** A payout that was refused approval is put forward again; it still needs approval. */
  "APPROVAL_RECONSIDERED",
] as const;
export type RequeueReason = (typeof REQUEUE_REASONS)[number];

/** Why the old reference may not be given up yet. */
export type OldReferenceProblem =
  /** The provider has the old transfer as made or still in hand. Sending again could pay twice; a person reconciles it. */
  | "PROVIDER_STILL_HAS_IT"
  | "PROVIDER_UNAVAILABLE"
  /** The provider's answer about the old reference does not match what we sent. */
  | "PROVIDER_ANSWER_MISMATCH"
  /**
   * The provider said this reference was made and now has no record of it. Only a reported failure undoes "made": a
   * person reconciles it with the provider (security review, 1 Dec 2026).
   */
  | "PROVIDER_HAS_NO_RECORD";

export type RequeueError =
  | { readonly code: OldReferenceProblem }
  /** The payout or refund changed while the request was being handled. Look again and retry. */
  | { readonly code: "CHANGED_MEANWHILE" }
  /** A request whose answer never came went out less than two minutes ago and may still be made. Try again shortly. */
  | { readonly code: "REQUEST_MAY_STILL_ARRIVE" };

/**
 * Before a payout or refund goes out under a new reference: is the old one one the provider will never make?
 * Only a reported failure, or a provider that has never heard of it, counts as dead. For a reference the provider has
 * already said was made (`madeBefore`), only a reported failure counts: "no record" after "made" is not "not made".
 */
export async function oldReferenceIsDead(
  provider: PaymentProvider,
  kind: "transfer" | "refund",
  expected: { readonly reference: string; readonly amount: Money },
  madeBefore = false,
): Promise<"dead" | OldReferenceProblem> {
  const known = await bounded(confirmTransfer(provider, kind, expected), PROVIDER_CALL_MS, { outcome: "retry", error: { code: "UNAVAILABLE" } } as const);
  if (known.outcome === "failed") return "dead";
  if (known.outcome === "retry" && known.error.code === "NOT_FOUND") return madeBefore ? "PROVIDER_HAS_NO_RECORD" : "dead";
  if (known.outcome === "retry") return "PROVIDER_UNAVAILABLE";
  if (known.outcome === "mismatch") return "PROVIDER_ANSWER_MISMATCH";
  return "PROVIDER_STILL_HAS_IT";
}
