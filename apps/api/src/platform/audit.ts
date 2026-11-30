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
