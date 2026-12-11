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
  /**
   * Allowed: seconds until the window turns over. Refused: seconds until a request would be allowed again, the last
   * window's weight included (what `Retry-After` says).
   */
  readonly resetSeconds: number;
}

/** Counts a request against a limit, unless it is refused, and says where the partition stands. */
export type RateLimiter = (limit: Limit, partition: string, nowMs: number) => Promise<Verdict>;

export const LIMITS = {
  /** Sign-in codes asked for from one address in an hour. */
  codes: { name: "code", quota: ADDRESS_LIMITS.codesPerHour, windowSeconds: 3_600 },
  /** Sign-in codes asked for from one wider network (an IPv6 /48) in an hour: its many /64s together. */
  codesWide: { name: "code_wide", quota: ADDRESS_LIMITS.codesPerHour * 20, windowSeconds: 3_600 },
  /** Codes, PINs and devices tried from one address in ten minutes. */
  tries: { name: "try", quota: ADDRESS_LIMITS.triesPerTenMinutes, windowSeconds: 600 },
  /** Challenges and pages asked for, apart from tries. */
  options: { name: "options", quota: ADDRESS_LIMITS.triesPerTenMinutes * 2, windowSeconds: 600 },
  /** The Mini App's open routes, by address. */
  miniApp: { name: "mini_app", quota: 60, windowSeconds: 60 },
  /** Requests with one API key. */
  apiKey: { name: "api_key", quota: 600, windowSeconds: 60 },
  /** Keys that are not keys, from one address: after this many, another is refused with 429 for a while. */
  unknownKeys: { name: "unknown_key", quota: 20, windowSeconds: 600 },
  /** Requests by one signed-in person, whatever the route (docs/04, section 5: per user). */
  person: { name: "person", quota: 600, windowSeconds: 60 },
  /**
   * Requests for one organisation: by its members acting for it, and apart from them by its keys, so neither can lock
   * the other out. Only they can use it up.
   */
  organisation: { name: "organisation", quota: 1_200, windowSeconds: 60 },
  /** Deals one person proposes or buys through a link. A key is held by its own limit and its organisation's. */
  dealsMade: { name: "deals_made", quota: 30, windowSeconds: 3_600 },
  /** Payments one person starts or continues. */
  payments: { name: "payments", quota: 30, windowSeconds: 600 },
  /** Statement exports by one person: each reads every row of a period. */
  exports: { name: "exports", quota: 20, windowSeconds: 3_600 },
  /** Live streams opened by one person; a page opens its stream again every ten minutes. */
  streams: { name: "streams", quota: 60, windowSeconds: 600 },
  /**
   * Payment link codes that are no link, read from one address: past this many, another is refused with 429 for a
   * while, which slows guessing. A real link is always shown, however many buyers share one address (review of #197).
   */
  linkMisses: { name: "link_miss", quota: 30, windowSeconds: 600 },
} as const satisfies Record<string, Limit>;

/** The longest window of any limit: counts older than two of them are forgotten. */
const LONGEST = Math.max(...Object.values(LIMITS).map((limit) => limit.windowSeconds));

/** The limiter of the running service: counts in `app.rate_counts`, shared by every process using the database. */
export function databaseLimiter(db: Queryable): RateLimiter {
  return async (limit, partition, nowMs) => {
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
    const refused = (counted: number): Verdict => ({ limit, allowed: false, available: 0, resetSeconds: untilAllowed(limit, counted, previous, now, start) });
    if (before + 1 > limit.quota) return refused(current);
    // Counted only while it still fits: another process may have counted in between.
    const bumped = await db.query(
      `INSERT INTO app.rate_counts AS r (bucket, window_start, hits) VALUES ($1, $2, 1)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = r.hits + 1 WHERE r.hits + 1 + $3::float8 <= $4::integer
       RETURNING hits`,
      [bucket, start, previous * overlap, limit.quota],
    );
    const hits = (bumped.rows[0] as { hits: number } | undefined)?.hits;
    if (hits === undefined) return refused(current + 1);
    return { limit, allowed: true, available: Math.max(0, Math.floor(limit.quota - hits - previous * overlap)), resetSeconds };
  };
}

/**
 * Seconds until a refused partition may make a request again: when this window's count plus the last window's weighted
 * count leaves room for one. In this window if the last one's weight is what fills it; otherwise in the next, once
 * enough of this window's count has slid out (draft-12, section 5: `Retry-After` never earlier than that).
 */
function untilAllowed(limit: Limit, current: number, previous: number, now: number, start: number): number {
  const window = limit.windowSeconds;
  const room = limit.quota - 1;
  const at =
    current <= room && previous > 0
      ? start + window * (1 - (room - current) / previous)
      : start + window + window * Math.max(0, 1 - room / Math.max(current, 1));
  return Math.max(1, Math.ceil(at - now));
}

/** Forgets counts too old to matter, at most `limit` at a time. In the worker's polling rounds. */
export async function forgetRateCounts(db: Queryable, nowMs: number, limit = 1_000): Promise<number> {
  const gone = await db.query(
    `DELETE FROM app.rate_counts WHERE (bucket, window_start) IN
       (SELECT bucket, window_start FROM app.rate_counts WHERE window_start < $1 LIMIT $2) RETURNING 1`,
    [Math.floor(nowMs / 1_000) - 2 * LONGEST, limit],
  );
  return gone.rows.length;
}

/** The limiter of one process (accounts/address-limits.ts): for tests, and for a service that runs as one process. */
export function memoryLimiter(): RateLimiter {
  return (limit, partition, nowMs) => {
    const windowMs = limit.windowSeconds * 1_000;
    const seen = countIn(limit.name, partition, limit.quota, windowMs, nowMs);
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
