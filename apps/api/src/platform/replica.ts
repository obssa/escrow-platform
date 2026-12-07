import type { Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { type Pool, transactFor } from "./db.js";

/**
 * Reads from a replica (ADR 0011). Dashboards, lists and statements read from a copy of the database that follows the
 * primary, so they never slow down money writes. A copy is behind by some time; it is used only while it is less than
 * `maxLagMs` behind, and otherwise the primary answers.
 *
 * How far behind is measured against the primary, never by asking the replica alone: a replica that lost its link to the
 * primary has replayed all it received and thinks it is current. Each check reads the primary's write position and
 * remembers when; the replica is as far behind as the newest remembered position it has replayed.
 */

export interface Reads {
  /** Where to read now: the replica while it is close enough behind, else the primary. */
  pool(): Pool;
  /** A read on the replica failed: read from the primary until a check finds it well again. */
  failed(error: unknown): void;
  /** How far behind the replica was at the last check, in milliseconds; null when it could not be measured. */
  readonly lagMs: number | null;
  /** Whether reads go to the replica now. */
  readonly inUse: boolean;
  /** Stops checking. Closes neither pool. */
  close(): void;
}

/** Where each database has got to in its write-ahead log, in bytes. */
export interface Positions {
  /** The primary's write position now. */
  primary(): Promise<bigint>;
  /** What the replica has replayed; a database that is not a replica (in tests) answers its own write position. */
  replica(): Promise<bigint>;
}

export interface ReplicaOptions {
  readonly primary: Pool;
  readonly replica: Pool;
  /** The replica is used only while less than this far behind. */
  readonly maxLagMs?: number;
  readonly checkEveryMs?: number;
  readonly now?: () => number;
  /** Reads the positions; by default with SQL on the two pools. */
  readonly positions?: Positions;
  /** After each check, and when a read fails. Never personal data. */
  readonly report?: (state: { readonly lagMs: number | null; readonly inUse: boolean }, error?: unknown) => void;
}

export const REPLICA_MAX_LAG_MS = 2_000;
/** Also how finely the lag is known: a replica just behind the primary counts as up to one check behind. */
const CHECK_EVERY_MS = 500;

/** Bytes from the log's start: `pg_lsn` less zero is a number, read as text so no precision is lost. */
const POSITION = (lsn: string): string => `SELECT ((${lsn}) - '0/0'::pg_lsn)::text AS at`;
const positionOf = async (pool: Pool, sql: string): Promise<bigint> => BigInt(((await pool.query(sql)).rows[0] as { at: string }).at);

export function sqlPositions(primary: Pool, replica: Pool): Positions {
  return {
    primary: () => positionOf(primary, POSITION("pg_current_wal_lsn()")),
    replica: () => positionOf(replica, POSITION("CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END")),
  };
}

export function followReplica(options: ReplicaOptions): Reads {
  const maxLagMs = options.maxLagMs ?? REPLICA_MAX_LAG_MS;
  const every = options.checkEveryMs ?? CHECK_EVERY_MS;
  const now = options.now ?? Date.now;
  const positions = options.positions ?? sqlPositions(options.primary, options.replica);
  // The primary's positions, oldest first, as long as they can still decide whether the replica is close enough.
  const marks: { readonly at: number; readonly position: bigint }[] = [];
  let lagMs: number | null = null;
  let inUse = false;
  let checking = false;
  let closed = false;

  const tell = (error?: unknown): void => options.report?.({ lagMs, inUse }, error);

  const check = async (): Promise<void> => {
    if (checking || closed) return;
    checking = true;
    try {
      const at = now();
      // The primary first: the replica, read after, has had at least as long to reach it.
      marks.push({ at, position: await positions.primary() });
      while (marks.length > 1 && (marks[0] as { at: number }).at < at - maxLagMs - every) marks.shift();
      const replayed = await positions.replica();
      // Behind every position remembered: further behind than can be told, or not yet known (the first check).
      const reached = marks.findLast((mark) => mark.position <= replayed);
      lagMs = reached === undefined ? null : Math.max(0, now() - reached.at);
      inUse = lagMs !== null && lagMs < maxLagMs;
      tell();
    } catch (error) {
      lagMs = null;
      inUse = false;
      tell(error);
    } finally {
      checking = false;
    }
  };

  const timer = setInterval(() => void check(), every);
  timer.unref();
  void check();

  return {
    pool: () => (inUse ? options.replica : options.primary),
    failed(error) {
      inUse = false;
      tell(error);
    },
    get lagMs() {
      return lagMs;
    },
    get inUse() {
      return inUse;
    },
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}

/** A context that may read from a replica. */
export interface ReadsFrom {
  readonly pool: Pool;
  readonly reads?: Reads;
}

/**
 * Checks on the primary, then reads where reads go (ADR 0011). The check is whatever must be current: a member's role,
 * which takes a lock a replica cannot share. On the primary both run in one transaction, as before; on a replica the
 * check commits first. A read the replica fails is made again on the primary.
 */
export async function readFor<T, E>(
  ctx: ReadsFrom,
  tenant: string,
  check: (tx: Queryable) => Promise<Result<unknown, E>>,
  read: (tx: Queryable) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const pool = ctx.reads?.pool() ?? ctx.pool;
  if (pool === ctx.pool) {
    return transactFor(ctx.pool, tenant, async (tx) => {
      const may = await check(tx);
      return may.ok ? read(tx) : may;
    });
  }
  const may = await transactFor(ctx.pool, tenant, check);
  if (!may.ok) return may;
  try {
    return await transactFor(pool, tenant, read);
  } catch (error) {
    ctx.reads?.failed(error);
    return transactFor(ctx.pool, tenant, read);
  }
}
