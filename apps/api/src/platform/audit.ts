import type { Queryable } from "@escrow/ledger";

/**
 * The hash-chained audit log (docs/02, section 3; docs/04, threat 7). The records of who did what are rows only added;
 * sealing links each one, once committed, into one chain of hashes in the order it committed, so any later change,
 * deletion or insertion shows when the chain is checked. The work is done by the database (migration 0040): the
 * application may only ask it to seal and to check, never write a seal itself.
 */

export interface AuditHead {
  /** The chain's newest hash: kept outside the database, it shows even a rewrite of the whole chain. */
  readonly hash: string;
  readonly seals: number;
}

/** Seals up to `limit` committed records, oldest first. Returns how many, and the chain's head after. */
export async function sealAudit(db: Queryable, limit: number): Promise<{ readonly sealed: number; readonly head: AuditHead }> {
  const sealed = await db.query("SELECT audit.seal($1) AS n", [Math.min(Math.max(limit, 1), 10_000)]);
  return { sealed: (sealed.rows[0] as { n: number }).n, head: await auditHead(db) };
}

export async function auditHead(db: Queryable): Promise<AuditHead> {
  const found = await db.query("SELECT hash, seals::text AS seals FROM audit.head");
  const row = found.rows[0] as { hash: string; seals: string };
  return { hash: row.hash, seals: Number(row.seals) };
}

/** Every problem with the log: a broken chain, a record changed or gone, or one added behind the seal. Empty when whole. */
export async function verifyAudit(db: Queryable): Promise<readonly string[]> {
  const found = await db.query("SELECT audit.verify() AS problem");
  return (found.rows as { problem: string }[]).map((row) => row.problem);
}

/** What waits to be sealed (review of #90). */
export interface AuditPending {
  /** Records past the seal. */
  readonly waiting: number;
  /** The oldest of them that could be sealed, as a stable key: the same key round after round means it is stuck. */
  readonly oldest: string | null;
  /** Records stamped with a transaction id the server has not reached: never sealed, so reported at once. */
  readonly impossible: number;
  /** Tables not sealed because their columns differ from their newest layout. */
  readonly unready: readonly string[];
}

export async function pendingAudit(db: Queryable): Promise<AuditPending> {
  const found = await db.query("SELECT waiting::text, oldest, impossible::text, unready FROM audit.pending()");
  const row = found.rows[0] as { waiting: string; oldest: string | null; impossible: string; unready: string[] | null };
  return { waiting: Number(row.waiting), oldest: row.oldest, impossible: Number(row.impossible), unready: row.unready ?? [] };
}

/**
 * Checks the log a little at a time: up to `fresh` seals added since the last look, and up to `older` older seals
 * re-hashed in turn. Returns every problem found; a broken chain is found again each time until it is put right.
 */
export async function checkAudit(db: Queryable, fresh: number, older: number): Promise<readonly string[]> {
  const found = await db.query("SELECT audit.check($1, $2) AS problem", [fresh, older]);
  return (found.rows as { problem: string }[]).map((row) => row.problem);
}

/** What the worker remembers between rounds about the audit log. */
export interface AuditWatch {
  /** The oldest record waiting to be sealed, and since when it has been the oldest. */
  oldest: string | null;
  oldestSince: number | null;
  /** When a problem was last reported, so a lasting one is said every ten minutes, not every second. */
  lastAlarm: number | null;
}

export const newAuditWatch = (): AuditWatch => ({ oldest: null, oldestSince: null, lastAlarm: null });

/** A record waiting this long to be sealed raises the alarm; a lasting problem is said again this often. */
export const AUDIT_STALL_MS = 10 * 60_000;

/**
 * One round's audit work, each part on its own so one failing never skips the others (review of #90):
 * seal what is committed; check the newest seals and a slice of the older ones; and raise the alarm for a record
 * stuck waiting (a transaction left open, a table not sealed for its layout, sealing failing), a record stamped
 * beyond any transaction, or anything the check finds. Problems are reported as errors.
 */
export async function watchAudit(
  db: Queryable,
  watch: AuditWatch,
  now: number,
  tell: { readonly sealed: (head: AuditHead) => void; readonly problem: (error: Error) => void },
): Promise<void> {
  const problems: string[] = [];
  try {
    const done = await sealAudit(db, 1_000);
    if (done.sealed > 0) tell.sealed(done.head);
  } catch (error) {
    problems.push(`sealing failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const waiting = await pendingAudit(db);
    if (waiting.impossible > 0) problems.push(`${waiting.impossible} records are stamped beyond any transaction the server has reached and are never sealed`);
    if (waiting.unready.length > 0) problems.push(`not sealed until a layout is added for their columns: ${waiting.unready.join(", ")}`);
    if (waiting.oldest === null) {
      watch.oldest = null;
      watch.oldestSince = null;
    } else if (waiting.oldest !== watch.oldest) {
      watch.oldest = waiting.oldest;
      watch.oldestSince = now;
    } else if (watch.oldestSince !== null && now - watch.oldestSince >= AUDIT_STALL_MS) {
      problems.push(`a record has waited ${Math.round((now - watch.oldestSince) / 60_000)} minutes to be sealed; a transaction left open holds sealing back`);
    }
  } catch (error) {
    problems.push(`could not see what waits: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    problems.push(...(await checkAudit(db, 500, 200)));
  } catch (error) {
    problems.push(`the check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (problems.length === 0) {
    watch.lastAlarm = null;
    return;
  }
  if (watch.lastAlarm !== null && now - watch.lastAlarm < AUDIT_STALL_MS) return;
  watch.lastAlarm = now;
  tell.problem(new Error(`audit log: ${problems.length} problems, the first: ${problems[0]}`));
}
