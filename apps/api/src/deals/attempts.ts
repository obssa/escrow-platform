import type { Mode, Money } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { confirmTransfer, type PaymentProvider, type ProviderError, type TransferOutcome } from "@escrow/payments";
import { TS } from "./agreement-flow.js";
import { bounded, type OldReferenceProblem, oldReferenceIsDead, PROVIDER_CALL_MS } from "./sending.js";

/**
 * Every reference a payout or refund has been sent under (fix from the independent review of #31).
 *
 * A requeue sends a payout or refund again under a new reference, and only after the provider has said the old one
 * was never made. If the provider later says it was made after all, the money may have gone out twice. So a given-up
 * reference is watched for a while: a callback naming it, or the poll asking about it in turn, finds such an answer
 * whenever it comes, and the payout or refund is held for a person.
 */

export type AttemptKind = "payout" | "refund";

/** How long a given-up reference is watched. Reconciliation against the provider's report covers the rest. */
export const GIVEN_UP_WATCH_MS = 3 * 24 * 3_600_000;

/**
 * Records that the provider holds the transfer made under this reference: it accepted it, or said it has it. Per
 * attempt, so a requeue under a new reference starts again from "not held". The books count money in transit as in the
 * provider's hands only for the current attempt of a payout or refund still on its way, and only once this is set
 * (deals/books.ts; review of #116).
 */
export async function providerHasIt(db: Pick<Queryable, "query">, reference: string, now: number): Promise<void> {
  await db.query(`UPDATE app.transfer_attempts SET provider_has_it_at = ${TS(2)} WHERE reference = $1 AND provider_has_it_at IS NULL`, [reference, now]);
}

/** A refusal the provider stated: it answered, and said no. Not a reused reference, which says it has something. */
export function statedRefusal(error: ProviderError): boolean {
  return error.code === "REJECTED" || error.code === "INSUFFICIENT_BALANCE";
}

/**
 * Records that the provider refused the request under this reference outright, while no earlier request under it was
 * left without an answer and the provider never held it: nothing was made under it (security audit M3). Set once,
 * inside the transaction that books the failure.
 */
export async function providerRefusedIt(db: Pick<Queryable, "query">, reference: string, now: number): Promise<void> {
  await db.query(`UPDATE app.transfer_attempts SET refused_at = ${TS(2)} WHERE reference = $1 AND refused_at IS NULL AND provider_has_it_at IS NULL`, [
    reference,
    now,
  ]);
}

/**
 * What our own records say about nothing being made under this reference, while the provider never said it holds it and
 * it was never booked as made: refused outright, ruled not made by two people, or nothing.
 */
async function notMadeRecord(db: Pick<Queryable, "query">, reference: string): Promise<"refused" | "ruled" | null> {
  const found = await db.query(
    `SELECT refused_at IS NOT NULL AS refused FROM app.transfer_attempts
      WHERE reference::text = $1 AND (refused_at IS NOT NULL OR ruled_not_made_at IS NOT NULL) AND provider_has_it_at IS NULL AND booked_as_made_at IS NULL`,
    [reference],
  );
  const row = found.rows[0] as { refused: boolean } | undefined;
  if (row === undefined) return null;
  return row.refused ? "refused" : "ruled";
}

/**
 * Before a payout or refund goes out under a new reference, or a hold is resolved: is this reference one the provider
 * will never make? One refused outright, on the first request ever sent under it, never held anything: the provider is
 * not asked, since Chapa never says "not found" (security audit M3). One ruled not made by two people is still asked
 * about, and anything the provider says about having it counts; only its silence, all Chapa gives for a transfer it
 * never received, counts as "never heard of it". A ruling is a person's judgement, and the provider may still be
 * making it (review of #207).
 */
export async function attemptIsDead(
  db: Pick<Queryable, "query">,
  provider: PaymentProvider,
  kind: "transfer" | "refund",
  expected: { readonly reference: string; readonly amount: Money },
): Promise<"dead" | OldReferenceProblem> {
  const record = await notMadeRecord(db, expected.reference);
  if (record === "refused") return "dead";
  // A provider that held this attempt cannot truly never have heard of it (review of #123).
  const answer = await oldReferenceIsDead(provider, kind, expected, await providerHadIt(db, expected.reference));
  return answer === "PROVIDER_UNAVAILABLE" && record === "ruled" ? "dead" : answer;
}

/** Records that two people ruled nothing was made under this reference (security audit M2-M3). Set once. */
export async function ruledNotMade(db: Pick<Queryable, "query">, reference: string, now: number): Promise<void> {
  await db.query(`UPDATE app.transfer_attempts SET ruled_not_made_at = ${TS(2)} WHERE reference = $1 AND ruled_not_made_at IS NULL`, [reference, now]);
}

/** Why a payout or refund cannot be ruled never made now; null when it can. */
export type NotMadeProblem =
  /** Only one still sent, with its outcome unknown, can be. */
  | "NOT_UNKNOWN"
  | "HELD"
  /** A request may still be on its way, or a worker is sending it. */
  | "REQUEST_MAY_STILL_ARRIVE"
  /** The provider once said it holds it: only its reported failure says it was not made. */
  | "PROVIDER_HAD_IT"
  /** Its outcome has been unknown for less than a day: the provider may still answer. */
  | "TOO_EARLY";

/** A payout's or refund's attempt as it was when a person put forward that it was never made. */
export interface UnknownAttempt {
  readonly kind: AttemptKind;
  readonly ownerId: string;
  readonly reference: string;
  readonly attempt: number;
  readonly requests: number;
  readonly amount: Money;
}

export type NotMadeError =
  | { readonly code: "NOT_FOUND" }
  | { readonly code: NotMadeProblem }
  /** Sent again, requeued or settled since it was put forward: look again. */
  | { readonly code: "CHANGED_MEANWHILE" };

/** Whether a payout or refund, as read or as locked, may be ruled never made. */
export async function notMadeProblem(
  db: Pick<Queryable, "query">,
  row: { readonly state: string; readonly hold: string | null; readonly sender_live: boolean; readonly unanswered_recent: boolean; readonly reference: string },
  now: number,
): Promise<NotMadeProblem | null> {
  if (row.state !== "SUBMITTED") return "NOT_UNKNOWN";
  if (row.hold !== null) return "HELD";
  if (row.sender_live || row.unanswered_recent) return "REQUEST_MAY_STILL_ARRIVE";
  if (await providerHadIt(db, row.reference)) return "PROVIDER_HAD_IT";
  if (!(await quietForADay(db, row.reference, now))) return "TOO_EARLY";
  return null;
}

/**
 * Whether the latest request under this reference went out more than a day ago: a provider's dashboard may not yet
 * show one sent lately, so a day counts from the last request, not the first (review of #207).
 */
async function quietForADay(db: Pick<Queryable, "query">, reference: string, now: number): Promise<boolean> {
  const found = await db.query(`SELECT 1 FROM app.transfer_attempts WHERE reference::text = $1 AND coalesce(last_request_at, created_at) < ${TS(2)}`, [
    reference,
    now - UNKNOWN_FOR_A_PERSON_MS,
  ]);
  return found.rows.length === 1;
}

/** How long a ruling waits for a second person before it lapses and must be put forward again. */
export const RULING_WAITS_MS = 24 * 3_600_000;

/**
 * Whether a ruling that this payout or refund was never made waits for a second person. Meanwhile nothing is sent
 * under its reference, so the attempt they rule on stays the one booked (review of #207).
 */
export async function rulingOpen(db: Pick<Queryable, "query">, mode: Mode, kind: AttemptKind, ownerId: string, now: number): Promise<boolean> {
  const found = await db.query(
    `SELECT 1 FROM app.not_made_rulings WHERE mode = $1 AND kind = $2 AND owner_id = $3 AND state = 'OPEN' AND proposed_at > ${TS(4)}`,
    [mode, kind, ownerId, now - RULING_WAITS_MS],
  );
  return found.rows.length > 0;
}

/** How long a payout's or refund's outcome may stay unknown before a person is told. */
export const UNKNOWN_FOR_A_PERSON_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the attempt under this reference was made long enough ago that, still without a definite answer, a person must
 * be told: whether or not the provider ever said it holds it (review of #127). Nothing is booked for it.
 */
export async function unknownTooLong(db: Pick<Queryable, "query">, reference: string, now: number): Promise<boolean> {
  const found = await db.query(`SELECT 1 FROM app.transfer_attempts WHERE reference::text = $1 AND created_at < ${TS(2)}`, [
    reference,
    now - UNKNOWN_FOR_A_PERSON_MS,
  ]);
  return found.rows.length === 1;
}

/** Whether the provider ever held the transfer made under this reference: then "never heard of it" cannot be true. */
export async function providerHadIt(db: Pick<Queryable, "query">, reference: string): Promise<boolean> {
  const found = await db.query("SELECT provider_has_it_at IS NOT NULL AS had FROM app.transfer_attempts WHERE reference::text = $1", [reference]);
  return (found.rows[0] as { had: boolean } | undefined)?.had === true;
}

/**
 * The provider's own id for the transfer made under this reference: kept with the attempt, so a later attempt is never
 * asked about by an earlier one's id (review of #121). Set once.
 */
export async function rememberProviderReference(db: Pick<Queryable, "query">, reference: string, providerReference: string): Promise<void> {
  await db.query("UPDATE app.transfer_attempts SET provider_reference = $2 WHERE reference = $1 AND provider_reference IS NULL", [
    reference,
    providerReference.slice(0, 200),
  ]);
}

/** Records a reference when a request is about to be made under it. Safe to call for every request. */
export async function recordAttempt(
  tx: Queryable,
  kind: AttemptKind,
  ownerId: string,
  reference: string,
  attempt: number,
  now: number,
  destination: { readonly hash: string; readonly key: string } | null = null,
): Promise<boolean> {
  const inserted = await tx.query(
    `INSERT INTO app.transfer_attempts (reference, kind, owner_id, attempt, created_at, last_request_at, destination_hash, destination_key)
     VALUES ($1, $2, $3, $4, ${TS(5)}, ${TS(5)}, $6, $7)
     ON CONFLICT (reference) DO NOTHING RETURNING 1`,
    [reference, kind, ownerId, attempt, now, destination?.hash ?? null, destination?.key ?? null],
  );
  // True for the first request ever sent under this reference.
  if (inserted.rows.length === 1) return true;
  await tx.query(`UPDATE app.transfer_attempts SET last_request_at = ${TS(2)} WHERE reference = $1`, [reference, now]);
  return false;
}

/**
 * A person requeued it under a new reference, or its failure was booked: the reference is given up, and watched.
 * Each time, the watch runs from now, so a requeue days after the failure was booked still watches the old reference
 * while the new one is out (fix from the independent review of #34). An attempt booked as the one that paid is never
 * given up again.
 */
export async function giveUpAttempt(tx: Queryable, kind: AttemptKind, reference: string, now: number): Promise<void> {
  await tx.query(
    `UPDATE app.transfer_attempts SET given_up_at = coalesce(given_up_at, ${TS(3)}), watch_until = greatest(watch_until, ${TS(4)})
      WHERE reference = $1 AND kind = $2 AND booked_as_made_at IS NULL`,
    [reference, kind, now, now + GIVEN_UP_WATCH_MS],
  );
}

/**
 * A person resolved a hold: this attempt was the one that paid, and is booked so. It is no longer watched, and no
 * longer a given-up attempt, so a later callback about it reaches the confirmed payout or refund and changes nothing.
 */
export async function bookAttemptAsMade(tx: Queryable, kind: AttemptKind, reference: string, now: number): Promise<void> {
  await tx.query(`UPDATE app.transfer_attempts SET booked_as_made_at = ${TS(3)}, watch_until = NULL WHERE reference = $1 AND kind = $2`, [
    reference,
    kind,
    now,
  ]);
}

/** The payout or refund a given-up reference belonged to, or null when it is not one. */
export async function ownerOfGivenUp(db: Queryable, kind: AttemptKind, reference: string): Promise<string | null> {
  const found = await db.query(
    "SELECT owner_id FROM app.transfer_attempts WHERE reference = $1 AND kind = $2 AND given_up_at IS NOT NULL AND booked_as_made_at IS NULL",
    [reference, kind],
  );
  return (found.rows[0] as { owner_id: string } | undefined)?.owner_id ?? null;
}

/** Given-up references to ask about now, each in turn. */
export async function watchedAttempts(db: Queryable, kind: AttemptKind, mode: Mode, limit: number, now: number): Promise<string[]> {
  // Only this mode's: the owner's deal says which mode a reference belongs to.
  const owners = kind === "payout" ? "app.payouts" : "app.refunds";
  const taken = await db.query(
    `UPDATE app.transfer_attempts SET watch_asked_at = clock_timestamp()
      WHERE reference IN (
        SELECT a.reference FROM app.transfer_attempts a JOIN ${owners} o ON o.id = a.owner_id JOIN app.deals d ON d.id = o.deal_id
         WHERE a.kind = $1 AND a.watch_until > ${TS(3)} AND d.mode = $4
         ORDER BY a.watch_asked_at NULLS FIRST, a.reference LIMIT $2 FOR UPDATE OF a SKIP LOCKED)
      RETURNING reference::text AS reference`,
    [kind, limit, now, mode],
  );
  return (taken.rows as { reference: string }[]).map((row) => row.reference);
}

/** The watch on a given-up reference ends: the provider said it failed, or its time is over. */
export async function endWatch(db: Queryable, reference: string): Promise<void> {
  await db.query("UPDATE app.transfer_attempts SET watch_until = NULL WHERE reference = $1", [reference]);
}

/**
 * What the provider says about a given-up reference. "made": it says the transfer went through, or answers in a way
 * that cannot be ruled out (an odd charge or amount on a transfer it calls made): either way the money may have gone
 * out. "failed": it will never be made. "unknown": not made yet, or no answer.
 */
export async function askAboutGivenUp(
  provider: PaymentProvider,
  kind: AttemptKind,
  expected: { readonly reference: string; readonly amount: Money },
): Promise<{ readonly said: "made" | "failed" | "unknown"; readonly outcome: TransferOutcome }> {
  const outcome = await bounded(confirmTransfer(provider, kind === "payout" ? "transfer" : "refund", expected), PROVIDER_CALL_MS, {
    outcome: "retry",
    error: { code: "UNAVAILABLE" },
  } as const);
  if (outcome.outcome === "confirmed" || outcome.outcome === "mismatch") return { said: "made", outcome };
  return { said: outcome.outcome === "failed" ? "failed" : "unknown", outcome };
}
