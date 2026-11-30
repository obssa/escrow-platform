/**
 * Limits on signing in by the caller's address (docs/adr/0005-sign-in.md). The API is reachable directly, not only
 * through the web app, so it keeps its own: the address is the socket's, or, behind a proxy named in TRUST_PROXY
 * (such as the web app's server), the one that proxy forwards. Kept in memory, per process.
 */

const seen = new Map<string, number[]>();

export const ADDRESS_LIMITS = {
  /** Codes asked for from one address in an hour. */
  codesPerHour: 10,
  /** Codes, PINs and devices tried from one address in ten minutes. */
  triesPerTenMinutes: 30,
} as const;

/** True, and counted, while fewer than `limit` such requests came from this address in the last `windowMs`. */
export function withinLimit(kind: string, address: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const key = `${kind}:${address}`;
  const recent = (seen.get(key) ?? []).filter((at) => now - at < windowMs);
  if (recent.length >= limit) {
    seen.set(key, recent);
    return false;
  }
  recent.push(now);
  seen.set(key, recent);
  // Keep the map small: forget addresses not seen for a day.
  if (seen.size > 10_000) for (const [other, times] of seen) if (times.every((at) => now - at > 86_400_000)) seen.delete(other);
  return true;
}

/** Forgets every count. For tests only. */
export function resetAddressLimits(): void {
  seen.clear();
}
