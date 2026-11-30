import { isIPv6 } from "node:net";

/**
 * Limits on signing in by the caller's address (docs/adr/0005-sign-in.md). The API is reachable directly, not only
 * through the web app, so it keeps its own: the address is the socket's, or, behind a proxy named in TRUST_PROXY
 * (such as the web app's server), the one that proxy forwards. Kept in memory, per process.
 *
 * The memory is bounded whatever callers do: at most MAX_KEYS addresses are remembered, the least recently seen
 * forgotten first, and each address keeps only the times inside its window. An IPv6 address counts by its /64
 * network, since one person can use a whole /64.
 */

const MAX_KEYS = 50_000;
const seen = new Map<string, number[]>();

export const ADDRESS_LIMITS = {
  /** Codes asked for from one address in an hour. */
  codesPerHour: 10,
  /** Codes, PINs and devices tried from one address in ten minutes. */
  triesPerTenMinutes: 30,
} as const;

/** The part of an address that one person controls: the whole IPv4 address, or the /64 network of an IPv6 one. */
export function addressKey(given: string): string {
  // A zone ("%eth0") names the network card, not the person; an IPv4 address written as IPv6 is that IPv4 address.
  const address = given.split("%")[0]?.toLowerCase() ?? "";
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(address);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (mapped?.[2] !== undefined && mapped[3] !== undefined) {
    const [high, low] = [Number.parseInt(mapped[2], 16), Number.parseInt(mapped[3], 16)];
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  if (!isIPv6(address)) return address;
  const [head = "", tail = ""] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const groups = address.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** True, and counted, while fewer than `limit` such requests came from this address in the last `windowMs`. */
export function withinLimit(kind: string, address: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const key = `${kind}:${addressKey(address)}`;
  const recent = (seen.get(key) ?? []).filter((at) => now - at < windowMs);
  // Moved to the end of the map, so the first entries are always the least recently seen.
  seen.delete(key);
  const allowed = recent.length < limit;
  if (allowed) recent.push(now);
  seen.set(key, recent);
  while (seen.size > MAX_KEYS) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return allowed;
}

/** How many addresses are remembered. For tests. */
export function rememberedAddresses(): number {
  return seen.size;
}

/** Forgets every count. For tests only. */
export function resetAddressLimits(): void {
  seen.clear();
}
