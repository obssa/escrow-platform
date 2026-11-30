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

/** How many committed records wait to be sealed. Staying above zero means sealing is held back. */
export async function pendingAudit(db: Queryable): Promise<number> {
  const found = await db.query("SELECT audit.pending()::text AS n");
  return Number((found.rows[0] as { n: string }).n);
}

/** What the worker remembers between rounds about the audit log. */
export interface AuditWatch {
  /** When the whole log was last checked. */
  lastVerified: number;
  /** Since when records have waited with nothing sealed, or null. */
  stalledSince: number | null;
}

/** Check the whole log this often, and say so when sealing is held back longer than this. */
export const AUDIT_CHECK_MS = 60 * 60_000;
export const AUDIT_STALL_MS = 10 * 60_000;

/**
 * One round's audit work: seal what is committed; say when records wait with nothing sealed for too long (a transaction
 * left open somewhere holds sealing back, and records not yet sealed are not yet protected); and check the whole log
 * every hour. Problems are reported as errors, so they reach whoever watches the service (review of #89).
 */
export async function watchAudit(
  db: Queryable,
  watch: AuditWatch,
  now: number,
  tell: { readonly sealed: (head: AuditHead) => void; readonly problem: (error: Error) => void },
): Promise<void> {
  const done = await sealAudit(db, 1_000);
  if (done.sealed > 0) {
    tell.sealed(done.head);
    watch.stalledSince = null;
  } else if ((await pendingAudit(db)) > 0) {
    watch.stalledSince ??= now;
    if (now - watch.stalledSince >= AUDIT_STALL_MS)
      tell.problem(
        new Error(
          `audit log: records have waited ${Math.round((now - watch.stalledSince) / 60_000)} minutes to be sealed; a transaction left open holds sealing back`,
        ),
      );
  } else watch.stalledSince = null;
  if (now - watch.lastVerified >= AUDIT_CHECK_MS) {
    watch.lastVerified = now;
    const problems = await verifyAudit(db);
    if (problems.length > 0) tell.problem(new Error(`audit log: ${problems.length} problems, the first: ${problems[0]}`));
  }
}
