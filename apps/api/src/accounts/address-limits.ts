import { addressKey } from "./addresses.js";

export { addressKey };

/**
 * Limits on signing in by the caller's address (docs/adr/0005-sign-in.md). The API is reachable directly, not only
 * through the web app, so it keeps its own: the address is the socket's, or, behind a proxy named in TRUST_PROXY
 * (such as the web app's server), the one that proxy forwards. Kept in memory, per process.
 *
 * The memory is bounded whatever callers do: at most MAX_KEYS addresses are remembered, the least recently seen
 * forgotten first, and each address keeps only the times inside its window. An IPv6 address counts by its /64
 * network, since one person can use a whole /64.
 *
 * This is the limiter of one process, for tests and a single process; the running service shares its counts through
 * the database (platform/rate-limits.ts).
 */

const MAX_KEYS = 50_000;
const seen = new Map<string, number[]>();

export const ADDRESS_LIMITS = {
  /** Codes asked for from one address in an hour. */
  codesPerHour: 10,
  /** Codes, PINs and devices tried from one address in ten minutes. */
  triesPerTenMinutes: 30,
} as const;

/**
 * Counts a request of a kind from an address (when `count`), and says whether it is within `limit` in the last
 * `windowMs`: how many were seen, and when the oldest of them leaves the window. A request refused is not counted.
 */
export function countIn(
  kind: string,
  address: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
  count = true,
): { readonly allowed: boolean; readonly used: number; readonly oldest: number | null } {
  const key = `${kind}:${addressKey(address)}`;
  const recent = (seen.get(key) ?? []).filter((at) => now - at < windowMs);
  // Moved to the end of the map, so the first entries are always the least recently seen.
  seen.delete(key);
  const allowed = recent.length < limit;
  if (allowed && count) recent.push(now);
  seen.set(key, recent);
  while (seen.size > MAX_KEYS) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return { allowed, used: recent.length, oldest: recent[0] ?? null };
}

/**
 * The wider network an address belongs to, for counts a whole network shares (security audit, Dec 2026, S4): an IPv6
 * address by its /48, a site's usual allocation, since one person can hold 65,536 /64s; an IPv4 address alone, since
 * many people share one behind a carrier's NAT and a wider count would hold them all.
 */
export function networkKey(raw: string): string {
  const key = addressKey(raw);
  const v6 = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(key);
  return v6 === null ? key : `${v6[1]}:${v6[2]}:${v6[3]}::/48`;
}

/** True, and counted, while fewer than `limit` such requests came from this address in the last `windowMs`. */
export function withinLimit(kind: string, address: string, limit: number, windowMs: number, now = Date.now()): boolean {
  return countIn(kind, address, limit, windowMs, now).allowed;
}

/** How many addresses are remembered. For tests. */
export function rememberedAddresses(): number {
  return seen.size;
}

/** Forgets every count. For tests only. */
export function resetAddressLimits(): void {
  seen.clear();
}
