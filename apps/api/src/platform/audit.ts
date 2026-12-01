import type { Queryable } from "@escrow/ledger";
import { LoggableError } from "./loggable.js";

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
 * Checks the log a little at a time (review of #91): the seals added since the last look; a rolling slice of all seals,
 * each one's link to the one before and its record; and a rolling slice of each table's records, each with its seal.
 * Every problem is found again each time the slices come round, until it is put right. Its limits are the database's.
 */
export async function checkAudit(db: Queryable): Promise<readonly string[]> {
  const found = await db.query("SELECT audit.check() AS problem");
  return (found.rows as { problem: string }[]).map((row) => row.problem);
}

/** What the worker remembers between rounds about the audit log. */
export interface AuditWatch {
  /** The oldest record waiting to be sealed, and since when it has been the oldest. */
  oldest: string | null;
  oldestSince: number | null;
  /**
   * Each problem: when it was last said, and last seen. A new one is said at once, a lasting one every ten minutes; one
   * not seen for a day is forgotten (the rolling check finds a problem only when its slice comes round, so a problem
   * missing from one round has not gone away: reviews of #91 and #92).
   */
  reported: Map<string, { said: number | null; seen: number }>;
}

export const newAuditWatch = (): AuditWatch => ({ oldest: null, oldestSince: null, reported: new Map() });

/** At most this many problems are remembered. */
export const AUDIT_MEMORY = 5_000;

/** A problem not seen for this long is forgotten: seen again after that, it is new. */
export const AUDIT_FORGET_MS = 24 * 60 * 60_000;

/** A record waiting this long to be sealed raises the alarm; a lasting problem is said again this often. */
export const AUDIT_STALL_MS = 10 * 60_000;

/**
 * An error as the log may name it: the database's code (SQLSTATE) or the error's kind, never its message, which can
 * hold a value or a login (review of the security fixes, 1 Dec 2026).
 */
export function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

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
  /** The audit role's own connection, which alone may run the check; null when none is configured (said at start-up). */
  checker: Queryable | null,
): Promise<void> {
  const problems: string[] = [];
  // What the check finds comes first: a changed record must never hide behind a lasting, lesser problem.
  if (checker !== null)
    try {
      problems.push(...(await checkAudit(checker)));
    } catch (error) {
      problems.push(`the check failed (${errorKind(error)})`);
    }
  try {
    const done = await sealAudit(db, 1_000);
    if (done.sealed > 0) tell.sealed(done.head);
  } catch (error) {
    problems.push(`sealing failed (${errorKind(error)})`);
  }
  try {
    const waiting = await pendingAudit(db);
    if (waiting.impossible > 0) problems.push(`${waiting.impossible} records are stamped beyond any transaction the server has reached and are never sealed`);
    if (waiting.unready.length > 0) problems.push(`not sealed until a layout is added for their columns: ${waiting.unready.join(", ")}`);
    // The cause, from the table of the record that waits longest (review of #92).
    const waitingIn = waiting.oldest?.split(":")[0] ?? "";
    const cause = waiting.unready.includes(waitingIn) ? `${waitingIn} waits for its layout` : "a transaction left open holds sealing back";
    if (waiting.oldest === null) {
      watch.oldest = null;
      watch.oldestSince = null;
    } else if (waiting.oldest !== watch.oldest) {
      watch.oldest = waiting.oldest;
      watch.oldestSince = now;
    } else if (watch.oldestSince !== null && now - watch.oldestSince >= AUDIT_STALL_MS) {
      problems.push(`a record has waited ${Math.round((now - watch.oldestSince) / 60_000)} minutes to be sealed; ${cause}`);
    }
  } catch (error) {
    problems.push(`could not see what waits (${errorKind(error)})`);
  }
  // A problem not said before is said at once; one said before, again every ten minutes. Each is named, twenty at a
  // time; those left are said next round. How long a record has waited changes every minute, so that one is known by
  // its kind, not its words.
  // Problems whose words carry a number that changes are known by their kind. The memory is capped, so a mass of
  // problems cannot fill the worker (review of #93).
  const key = (problem: string) =>
    problem.startsWith("a record has waited") ? "a record has waited" : /^\d+ records are stamped beyond/.test(problem) ? "stamped beyond" : problem;
  const unique = [...new Map(problems.map((problem) => [key(problem), problem])).values()];
  for (const problem of unique) {
    const known = watch.reported.get(key(problem));
    watch.reported.set(key(problem), { said: known?.said ?? null, seen: now });
  }
  for (const [known, state] of [...watch.reported]) if (now - state.seen > AUDIT_FORGET_MS) watch.reported.delete(known);
  // Never said first, then those said longest ago: every problem is named in turn, also when a slice comes round only
  // once a cycle (review of #93).
  const due = unique.filter((problem) => {
    const said = watch.reported.get(key(problem))?.said ?? null;
    return said === null || now - said >= AUDIT_STALL_MS;
  });
  if (due.length === 0) return;
  due.sort((a, b) => (watch.reported.get(key(a))?.said ?? -1) - (watch.reported.get(key(b))?.said ?? -1));
  if (watch.reported.size > AUDIT_MEMORY)
    for (const known of [...watch.reported.keys()].slice(0, watch.reported.size - AUDIT_MEMORY)) watch.reported.delete(known);
  const named = due.slice(0, 20);
  for (const problem of named) {
    const state = watch.reported.get(key(problem));
    if (state !== undefined) state.said = now;
  }
  tell.problem(new LoggableError(`audit log: ${named.join("; ")}${due.length > named.length ? `; and ${due.length - named.length} more` : ""}`));
}
