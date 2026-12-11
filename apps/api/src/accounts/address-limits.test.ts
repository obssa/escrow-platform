import { afterEach, describe, expect, it } from "vitest";
import { addressKey, networkKey, rememberedAddresses, resetAddressLimits, withinLimit } from "./address-limits.js";

/** Limits by address (review of #67): bounded memory, and an IPv6 network counted as one. */

afterEach(() => {
  resetAddressLimits();
});

describe("limits by address", () => {
  it("counts within the window only, and refuses past the limit", () => {
    expect([withinLimit("k", "a", 2, 1_000, 0), withinLimit("k", "a", 2, 1_000, 10), withinLimit("k", "a", 2, 1_000, 20)]).toEqual([true, true, false]);
    expect(withinLimit("k", "a", 2, 1_000, 1_001)).toBe(true);
  });

  it("remembers at most fifty thousand addresses, forgetting the least recently seen, not the first seen", () => {
    const address = (n: number) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    for (let n = 0; n < 50_000; n += 1) withinLimit("k", address(n), 1, 60_000, 0);
    // The very first is seen again (refused, but now the most recent); then ten more push the oldest out.
    expect(withinLimit("k", address(0), 1, 60_000, 0)).toBe(false);
    for (let n = 50_000; n < 50_010; n += 1) withinLimit("k", address(n), 1, 60_000, 0);
    expect(rememberedAddresses()).toBe(50_000);
    expect(withinLimit("k", address(0), 1, 60_000, 1)).toBe(false);
    expect(withinLimit("k", address(1), 1, 60_000, 1)).toBe(true);
  });

  it("counts an IPv6 address by its /64 network, however it is written", () => {
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
    // An IPv4 address written as IPv6 (a server listening on ::) is that IPv4 address, in either spelling.
    expect([addressKey("::ffff:1.2.3.4"), addressKey("::FFFF:5.6.7.8"), addressKey("::ffff:7b7b:7b7b")]).toEqual(["1.2.3.4", "5.6.7.8", "123.123.123.123"]);
    // A zone names the network card, not the person.
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(withinLimit("k", "2001:db8:1:2::a", 1, 60_000, 0)).toBe(true);
    expect(withinLimit("k", "2001:db8:1:2::b", 1, 60_000, 0)).toBe(false);
  });
});

describe("the wider network of an address (audit S4)", () => {
  it("is an IPv6 address's /48 and an IPv4 address itself", () => {
    expect(networkKey("2001:db8:aa:1::5")).toBe("2001:db8:aa::/48");
    expect(networkKey("2001:db8:aa:ffff:1:2:3:4")).toBe("2001:db8:aa::/48");
    expect(networkKey("[2001:db8:ab::1]:443")).toBe("2001:db8:ab::/48");
    expect(networkKey("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(networkKey("203.0.113.9")).toBe("203.0.113.9");
    expect(networkKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(networkKey("unknown")).toBe("unknown");
  });
});
