import type { Queryable } from "@escrow/ledger";
import { ADDRESS_LIMITS, addressKey, countIn } from "../accounts/address-limits.js";

/**
 * Limits shared by every process of the service (R6; docs/adr/0009-shared-limits.md). Each limit counts requests in a
 * window, per partition (an address, by its /64 for IPv6, or a key). The service keeps the counts in PostgreSQL, so two
 * processes allow the limit once between them, not twice; a sliding window: this window's count plus the last one's,
 * weighted by how much of it still overlaps. A request refused is not counted. Clients are told where they stand with
 * the `RateLimit-Policy` and `RateLimit` fields of draft-ietf-httpapi-ratelimit-headers-12 and, when refused,
 * `Retry-After`.
 */

export interface Limit {
  /** Its name in the headers, and the first part of each count's key. */
  readonly name: string;
  readonly quota: number;
  readonly windowSeconds: number;
}

export interface Verdict {
  readonly limit: Limit;
  readonly allowed: boolean;
  /** Requests still allowed now. */
  readonly available: number;
  /** Seconds until the window turns over. */
  readonly resetSeconds: number;
}

/** Counts a request against a limit (or, with `count: false`, only looks) and says where the partition stands. */
export type RateLimiter = (limit: Limit, partition: string, nowMs: number, count?: boolean) => Promise<Verdict>;

export const LIMITS = {
  /** Sign-in codes asked for from one address in an hour. */
  codes: { name: "code", quota: ADDRESS_LIMITS.codesPerHour, windowSeconds: 3_600 },
  /** Codes, PINs and devices tried from one address in ten minutes. */
  tries: { name: "try", quota: ADDRESS_LIMITS.triesPerTenMinutes, windowSeconds: 600 },
  /** Challenges and pages asked for, apart from tries. */
  options: { name: "options", quota: ADDRESS_LIMITS.triesPerTenMinutes * 2, windowSeconds: 600 },
  /** The Mini App's open routes, by address. */
  miniApp: { name: "mini_app", quota: 60, windowSeconds: 60 },
  /** Requests with one API key. */
  apiKey: { name: "api_key", quota: 600, windowSeconds: 60 },
  /** Keys that are not keys, from one address: after this many, no key is even looked at from there for a while. */
  unknownKeys: { name: "unknown_key", quota: 20, windowSeconds: 600 },
} as const satisfies Record<string, Limit>;

/** The longest window of any limit: counts older than two of them are forgotten. */
const LONGEST = Math.max(...Object.values(LIMITS).map((limit) => limit.windowSeconds));

/** The limiter of the running service: counts in `app.rate_counts`, shared by every process using the database. */
export function databaseLimiter(db: Queryable): RateLimiter {
  return async (limit, partition, nowMs, count = true) => {
    const bucket = `${limit.name}:${addressKey(partition)}`.slice(0, 200);
    const now = nowMs / 1_000;
    const start = Math.floor(now / limit.windowSeconds) * limit.windowSeconds;
    const overlap = 1 - (now - start) / limit.windowSeconds;
    const resetSeconds = Math.max(1, Math.ceil(start + limit.windowSeconds - now));
    const found = await db.query(
      `SELECT coalesce((SELECT hits FROM app.rate_counts WHERE bucket = $1 AND window_start = $2), 0) AS current,
              coalesce((SELECT hits FROM app.rate_counts WHERE bucket = $1 AND window_start = $3), 0) AS previous`,
      [bucket, start, start - limit.windowSeconds],
    );
    const { current, previous } = found.rows[0] as { current: number; previous: number };
    const before = current + previous * overlap;
    if (before + 1 > limit.quota) return { limit, allowed: false, available: 0, resetSeconds };
    if (!count) return { limit, allowed: true, available: Math.floor(limit.quota - before), resetSeconds };
    // Counted only while it still fits: another process may have counted in between.
    const bumped = await db.query(
      `INSERT INTO app.rate_counts AS r (bucket, window_start, hits) VALUES ($1, $2, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = r.hits + 1 WHERE r.hits + 1 + $3::float8 <= $4::integer
       RETURNING hits`,
      [bucket, start, previous * overlap, limit.quota],
    );
    const hits = (bumped.rows[0] as { hits: number } | undefined)?.hits;
    if (hits === undefined) return { limit, allowed: false, available: 0, resetSeconds };
    return { limit, allowed: true, available: Math.max(0, Math.floor(limit.quota - hits - previous * overlap)), resetSeconds };
  };
}

/** Forgets counts too old to matter. In the worker's polling rounds. */
export async function forgetRateCounts(db: Queryable, nowMs: number): Promise<number> {
  const gone = await db.query("DELETE FROM app.rate_counts WHERE window_start < $1 RETURNING 1", [Math.floor(nowMs / 1_000) - 2 * LONGEST]);
  return gone.rows.length;
}

/** The limiter of one process (accounts/address-limits.ts): for tests, and for a service that runs as one process. */
export function memoryLimiter(): RateLimiter {
  return (limit, partition, nowMs, count = true) => {
    const windowMs = limit.windowSeconds * 1_000;
    const seen = countIn(limit.name, partition, limit.quota, windowMs, nowMs, count);
    const resetSeconds = seen.oldest === null ? limit.windowSeconds : Math.max(1, Math.ceil((seen.oldest + windowMs - nowMs) / 1_000));
    return Promise.resolve({ limit, allowed: seen.allowed, available: seen.allowed ? Math.max(0, limit.quota - seen.used) : 0, resetSeconds });
  };
}

/** The answer's fields for where the caller stands (draft-ietf-httpapi-ratelimit-headers-12, sections 2 and 3). */
export function rateLimitHeaders(verdict: Verdict): Record<string, string> {
  const { limit } = verdict;
  return {
    "RateLimit-Policy": `"${limit.name}";q=${limit.quota};w=${limit.windowSeconds}`,
    RateLimit: `"${limit.name}";a=${verdict.available};w=${verdict.resetSeconds}`,
    ...(verdict.allowed ? {} : { "Retry-After": String(verdict.resetSeconds) }),
  };
}
