import { BlockList, isIP } from "node:net";

/**
 * Whether an address is one the service may send to on an organisation's behalf: on the public internet, never this
 * machine, a private network, a cloud provider's metadata service or anything reserved (docs/04; OWASP API7:2023, server
 * side request forgery). A webhook's address is checked at registration and again on every send (ADR 0007, section 3).
 */

// One list per family: a list holding IPv4-mapped IPv6 rules also applies them to IPv4 addresses themselves.
const NOT_PUBLIC_V4 = new BlockList();
const NOT_PUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared by carriers
  ["127.0.0.0", 8], // this machine
  ["169.254.0.0", 16], // link-local, cloud metadata services among them
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast among them
] as const)
  NOT_PUBLIC_V4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 96], // unspecified, this machine, and IPv4-compatible addresses (::a.b.c.d), which some systems still route
  ["::1", 128], // this machine
  ["::ffff:0:0", 96], // IPv4-mapped: judged by the IPv4 address inside when written as one, refused otherwise
  ["64:ff9b::", 96], // IPv4/IPv6 translation
  ["64:ff9b:1::", 48], // local translation
  ["100::", 64], // discard
  ["2001::", 23], // protocol assignments, Teredo among them
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local, once private
  ["3fff::", 20], // documentation
  ["5f00::", 16], // segment routing
  ["ff00::", 8], // multicast
] as const)
  NOT_PUBLIC_V6.addSubnet(network, prefix, "ipv6");

const MAPPED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 0) return false;
  if (kind === 6) {
    const inside = MAPPED.exec(address)?.[1];
    if (inside !== undefined) return isPublicAddress(inside);
    return !NOT_PUBLIC_V6.check(address, "ipv6");
  }
  return !NOT_PUBLIC_V4.check(address, "ipv4");
}

/**
 * Why a webhook's address will not do, or null when it will: https on its usual port, a name (not an address) with at
 * least one dot, no user name or password, no fragment, at most 500 characters. Where the name leads is checked apart.
 */
export function webhookUrlProblem(value: string): "NOT_HTTPS" | "NOT_A_NAME" | "NOT_ALLOWED" | null {
  if (value.length > 500) return "NOT_ALLOWED";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "NOT_ALLOWED";
  }
  if (url.protocol !== "https:") return "NOT_HTTPS";
  if (url.port !== "" && url.port !== "443") return "NOT_ALLOWED";
  if (url.username !== "" || url.password !== "" || url.hash !== "") return "NOT_ALLOWED";
  const host = url.hostname;
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0 || !host.includes(".") || host.endsWith(".") || host.endsWith(".local") || host.endsWith(".internal"))
    return "NOT_A_NAME";
  return null;
}
