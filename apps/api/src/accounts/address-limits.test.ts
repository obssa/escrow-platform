import { afterEach, describe, expect, it } from "vitest";
import { addressKey, rememberedAddresses, resetAddressLimits, withinLimit } from "./address-limits.js";

/** Limits by address (review of #67): bounded memory, and an IPv6 network counted as one. */

afterEach(() => {
  resetAddressLimits();
});

describe("limits by address", () => {
  it("counts within the window only, and refuses past the limit", () => {
    expect([withinLimit("k", "a", 2, 1_000, 0), withinLimit("k", "a", 2, 1_000, 10), withinLimit("k", "a", 2, 1_000, 20)]).toEqual([true, true, false]);
    expect(withinLimit("k", "a", 2, 1_000, 1_001)).toBe(true);
  });

  it("remembers at most fifty thousand addresses, forgetting the least recently seen", () => {
    for (let n = 0; n < 50_010; n += 1) withinLimit("k", `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, 1, 60_000, 0);
    expect(rememberedAddresses()).toBe(50_000);
    // The first ones were forgotten, so they are allowed again; a recent one is still counted.
    expect(withinLimit("k", "10.0.0.0", 1, 60_000, 1)).toBe(true);
    expect(withinLimit("k", "10.0.195.89", 1, 60_000, 1)).toBe(false);
  });

  it("counts an IPv6 address by its /64 network, however it is written", () => {
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
    expect(withinLimit("k", "2001:db8:1:2::a", 1, 60_000, 0)).toBe(true);
    expect(withinLimit("k", "2001:db8:1:2::b", 1, 60_000, 0)).toBe(false);
  });
});
