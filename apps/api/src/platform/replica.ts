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
 * remembers when; the replica is as far behind as the newest remembered position it has replayed. What a check found
 * holds only for as long as it leaves room under the limit: a check that hangs does not keep the replica in use.
 */

export interface Reads {
  /** Where to read now: the replica while it is close enough behind, else the primary. */
  pool(): Pool;
  /** A read on the replica failed: read from the primary for a while, longer each time it fails again soon after. */
  failed(error: unknown): void;
  /** How far behind the replica was at the last check, in milliseconds; null when it could not be measured. */
  readonly lagMs: number | null;
  /** Whether reads go to the replica now. */
  readonly inUse: boolean;
  /** Stops checking, once a check under way has ended. Closes no pool. */
  close(): Promise<void>;
}

/** Where each database has got to in its write-ahead log, in bytes. */
export interface Positions {
  /** The primary's write position now. */
  primary(): Promise<bigint>;
  /** What the replica has replayed. */
  replica(): Promise<bigint>;
}

/** What it says in the log: when the replica stops being used because something failed, and when it is back. */
export interface ReplicaLog {
  info(event: string): void;
  error(where: string, error: unknown): void;
}

export interface ReplicaOptions {
  readonly primary: Pool;
  readonly replica: Pool;
  /** Reads the positions; by default with SQL on the two pools. Give it pools of its own, so a busy pool is not lag. */
  readonly positions?: Positions;
  /** The replica is used only while less than this far behind. */
  readonly maxLagMs?: number;
  readonly checkEveryMs?: number;
  /** After a read on it fails, it rests this long; twice as long each time it fails again within ten minutes. */
  readonly restMs?: number;
  /** A clock that never goes back. */
  readonly now?: () => number;
  /**
   * What is wrong with the replica's login, checked before it is first used: nothing when it is right. Until it is, the
   * replica is not used, so one that could not be reached at start-up is not used with a login nobody checked.
   */
  readonly admit?: () => Promise<readonly string[]>;
  /** After each check, and when a read fails: for the measurements. */
  readonly report?: (state: { readonly lagMs: number | null; readonly inUse: boolean }) => void;
  readonly log?: ReplicaLog;
}

export const REPLICA_MAX_LAG_MS = 2_000;
/** Also how finely the lag is known: a replica just behind the primary counts as up to one check behind. */
const CHECK_EVERY_MS = 500;
const REST_MS = 30_000;
const MOST_REST_MS = 10 * 60_000;

/** Bytes from the log's start: `pg_lsn` less zero is a number, read as text so no precision is lost. */
const POSITION = (lsn: string): string => `SELECT pg_is_in_recovery() AS replica, ((${lsn}) - '0/0'::pg_lsn)::text AS at`;

/**
 * Reads the positions with SQL. A database that is not a replica is refused (an old primary after a failover, say);
 * `notReplica: "level"` lets one stand in for it in tests, answering its own write position.
 */
export function sqlPositions(primary: Pool, replica: Pool, notReplica: "refuse" | "level" = "refuse"): Positions {
  return {
    primary: async () => BigInt(((await primary.query(POSITION("pg_current_wal_lsn()"))).rows[0] as { at: string }).at),
    replica: async () => {
      // `pg_current_wal_lsn()` cannot be called on a replica, nor `pg_last_wal_replay_lsn()` answered on a primary: ask
      // for the one the server can answer.
      const row = (await replica.query(POSITION("CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END"))).rows[0] as {
        replica: boolean;
        at: string;
      };
      if (!row.replica && notReplica === "refuse") throw new Error("READ_REPLICA_URL is not a replica: it is not in recovery");
      return BigInt(row.at);
    },
  };
}

/** Fails once `ms` have passed: a check that hangs is a failed check. */
const within = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the replica's check took longer than ${ms} ms`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export function followReplica(options: ReplicaOptions): Reads {
  const maxLagMs = options.maxLagMs ?? REPLICA_MAX_LAG_MS;
  const every = options.checkEveryMs ?? CHECK_EVERY_MS;
  const now = options.now ?? (() => performance.now());
  const positions = options.positions ?? sqlPositions(options.primary, options.replica);
  const firstRest = options.restMs ?? REST_MS;
  // The primary's positions, oldest first, as long as they can still decide whether the replica is close enough.
  const marks: { readonly at: number; readonly position: bigint }[] = [];
  let lagMs: number | null = null;
  // When the last check that found the lag ended: what it found holds less and less after it.
  let measuredAt = Number.NEGATIVE_INFINITY;
  let admitted = options.admit === undefined;
  let restUntil = Number.NEGATIVE_INFINITY;
  let rest = firstRest;
  let lastFailure = Number.NEGATIVE_INFINITY;
  let failing = false;
  let checking: Promise<void> | null = null;
  let closed = false;

  const usable = (): boolean => {
    const at = now();
    return admitted && lagMs !== null && at - measuredAt + lagMs < maxLagMs && at >= restUntil;
  };
  const tell = (): void => {
    if (!closed) options.report?.({ lagMs, inUse: usable() });
  };
  /** Says so in the log once when it stops being used for a failure, not at every check. */
  const failure = (error: unknown): void => {
    if (!failing && !closed) options.log?.error("replica", error);
    failing = true;
  };

  const measure = async (): Promise<void> => {
    if (!admitted) {
      const problems = await (options.admit as () => Promise<readonly string[]>)();
      if (problems.length > 0) throw new Error(`the READ_REPLICA_URL login ${problems.join("; ")}`);
      admitted = true;
    }
    const at = now();
    // The primary first: the replica, read after, has had at least as long to reach it.
    marks.push({ at, position: await positions.primary() });
    while (marks.length > 1 && (marks[0] as { at: number }).at < at - maxLagMs - every) marks.shift();
    const replayed = await positions.replica();
    // Behind every position remembered: further behind than can be told, or not yet known (the first check).
    const reached = marks.findLast((mark) => mark.position <= replayed);
    measuredAt = now();
    lagMs = reached === undefined ? null : Math.max(0, measuredAt - reached.at);
  };

  const check = (): Promise<void> => {
    if (closed) return Promise.resolve();
    checking ??= (async () => {
      try {
        await within(measure(), maxLagMs);
        if (failing && usable()) {
          failing = false;
          if (!closed) options.log?.info("replica_back");
        }
      } catch (error) {
        lagMs = null;
        failure(error);
      } finally {
        checking = null;
        tell();
      }
    })();
    return checking;
  };

  const timer = setInterval(() => void check(), every);
  timer.unref();
  void check();

  return {
    pool: () => (usable() ? options.replica : options.primary),
    failed(error) {
      const at = now();
      // Failing again within ten minutes of the last failure: rest twice as long, up to ten minutes; else from the start.
      rest = at - lastFailure < MOST_REST_MS ? Math.min(rest * 2, MOST_REST_MS) : firstRest;
      lastFailure = at;
      restUntil = at + rest;
      failure(error);
      tell();
    },
    get lagMs() {
      return lagMs;
    },
    get inUse() {
      return usable();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await checking;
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
