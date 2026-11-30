import { isIP } from "node:net";

/**
 * Network addresses for the limits on signing in (docs/adr/0005-sign-in.md). The same file is in the API
 * (apps/api/src/accounts/addresses.ts) and the web app (apps/web/app/lib/addresses.ts), and a test keeps the two equal,
 * so both apps count a person the same way.
 */

/**
 * An address as a client, a proxy or a socket wrote it, made plain: no port ("1.2.3.4:5678", "[2001:db8::1]:443"),
 * no brackets, no zone ("fe80::1%eth0"), lower case. Null when it is not an IP address at all.
 */
export function plainAddress(raw: string): string | null {
  let value = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(value);
  if (bracketed?.[1] !== undefined) value = bracketed[1];
  else if (withPort?.[1] !== undefined) value = withPort[1];
  value = (value.split("%")[0] ?? "").toLowerCase();
  return isIP(value) === 0 ? null : value;
}

/**
 * The part of an address one person controls, which the limits count: an IPv4 address, also when written inside
 * IPv6 (::ffff:1.2.3.4, ::ffff:7b7b:7b7b, 0:0:0:0:0:ffff:1.2.3.4, ::ffff:0:1.2.3.4, ::1.2.3.4); otherwise the /64
 * network of an IPv6 address, which one person can fill. Anything that is not an address is kept as it is.
 */
export function addressKey(raw: string): string {
  const address = plainAddress(raw);
  if (address === null) return raw;
  if (isIP(address) === 4) return address;
  const groups = ipv6Groups(address);
  if (groups === null) return address;
  const zeros = (count: number) => groups.slice(0, count).every((group) => group === 0);
  const [, , , , fifth = 0, sixth = 0, high = 0, low = 0] = groups;
  const embedsIPv4 = (zeros(5) && sixth === 0xffff) || (zeros(4) && fifth === 0xffff && sixth === 0) || (zeros(6) && (high !== 0 || low > 1));
  if (embedsIPv4) return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** The eight 16-bit groups of an IPv6 address, with a trailing IPv4 part read as the last two. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail = ""] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const groups = text.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return groups.length === 8 ? groups.map((group) => Number.parseInt(group, 16)) : null;
}
