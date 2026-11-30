import { describe, expect, it } from "vitest";
import { addressKey, plainAddress } from "./addresses.js";

/** Addresses for the sign-in limits (review of #69). The web app runs the same table on its copy of the file. */

export const PLAIN: readonly (readonly [string, string | null])[] = [
  ["203.0.113.9", "203.0.113.9"],
  [" 203.0.113.9 ", "203.0.113.9"],
  ["203.0.113.9:51234", "203.0.113.9"],
  ["[2001:db8::1]:443", "2001:db8::1"],
  ["[2001:db8::1]", "2001:db8::1"],
  ["2001:DB8::1", "2001:db8::1"],
  ["fe80::1%eth0", "fe80::1"],
  ["not-an-address", null],
  ["", null],
  ["999.1.1.1", null],
];

export const KEYS: readonly (readonly [string, string])[] = [
  ["203.0.113.9", "203.0.113.9"],
  ["203.0.113.9:51234", "203.0.113.9"],
  ["::ffff:1.2.3.4", "1.2.3.4"],
  ["::FFFF:5.6.7.8", "5.6.7.8"],
  ["::ffff:7b7b:7b7b", "123.123.123.123"],
  ["0:0:0:0:0:ffff:1.2.3.4", "1.2.3.4"],
  ["::ffff:0:1.2.3.4", "1.2.3.4"],
  ["::1.2.3.4", "1.2.3.4"],
  ["2001:db8:1:2:aaaa::1", "2001:db8:1:2::/64"],
  ["2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee", "2001:db8:1:2::/64"],
  ["[2001:db8:1:2::9]:443", "2001:db8:1:2::/64"],
  ["2001:db8::1", "2001:db8:0:0::/64"],
  ["fe80::1%eth0", "fe80:0:0:0::/64"],
  ["::1", "0:0:0:0::/64"],
  ["unknown", "unknown"],
];

describe("addresses for the sign-in limits", () => {
  it("makes an address plain: no port, brackets, zone or capitals, and nothing that is not an address", () => {
    for (const [raw, plain] of PLAIN) expect(plainAddress(raw), raw).toBe(plain);
  });

  it("counts an IPv4 address however IPv6 writes it, and an IPv6 address by its /64 network", () => {
    for (const [raw, key] of KEYS) expect(addressKey(raw), raw).toBe(key);
  });
});
