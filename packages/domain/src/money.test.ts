import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  add,
  allocate,
  BASIS_POINTS,
  type Currency,
  compare,
  formatMoney,
  fromJson,
  isCurrency,
  isZero,
  MAX_AMOUNT,
  type Money,
  money,
  parseDecimal,
  subtract,
  sum,
  takeBasisPoints,
  toJson,
  zero,
} from "./money.js";
import { unwrap } from "./result.js";

const etb = (santim: bigint): Money => unwrap(money(santim));
const foreign = { amount: 1n, currency: "USD" as Currency };

// Amounts up to 10 billion birr: far above any deal, small enough that sums stay under the guard.
const amount = fc.bigInt({ min: 0n, max: 1_000_000_000_000n });
const anyMoney = amount.map(etb);
const weights = fc.array(fc.bigInt({ min: 0n, max: 1_000_000n }), { minLength: 1, maxLength: 12 }).filter((w) => w.some((x) => x > 0n));

describe("creating money", () => {
  it("accepts zero and positive santim", () => {
    expect(unwrap(money(0n))).toEqual({ amount: 0n, currency: "ETB" });
    expect(unwrap(money(5_800_000n))).toEqual({ amount: 5_800_000n, currency: "ETB" });
    expect(zero()).toEqual({ amount: 0n, currency: "ETB" });
    expect(isZero(zero())).toBe(true);
    expect(isZero(etb(1n))).toBe(false);
  });

  it("rejects a negative amount, an absurd amount and an unknown currency", () => {
    expect(money(-1n)).toEqual({ ok: false, error: { code: "NEGATIVE_AMOUNT" } });
    expect(money(MAX_AMOUNT + 1n)).toEqual({ ok: false, error: { code: "AMOUNT_TOO_LARGE" } });
    expect(money(1n, "USD" as Currency)).toEqual({ ok: false, error: { code: "UNKNOWN_CURRENCY", currency: "USD" } });
    expect(isCurrency("ETB")).toBe(true);
    expect(isCurrency(42)).toBe(false);
  });
});

describe("adding and subtracting", () => {
  it("adds", () => {
    expect(unwrap(add(etb(150n), etb(250n)))).toEqual(etb(400n));
  });

  it("refuses to go below zero", () => {
    expect(subtract(etb(100n), etb(101n))).toEqual({ ok: false, error: { code: "INSUFFICIENT" } });
    expect(unwrap(subtract(etb(100n), etb(100n)))).toEqual(etb(0n));
  });

  it("refuses to mix currencies", () => {
    const mismatch = { ok: false, error: { code: "CURRENCY_MISMATCH" } };
    expect(add(etb(1n), foreign)).toEqual(mismatch);
    expect(subtract(etb(1n), foreign)).toEqual(mismatch);
    expect(compare(etb(1n), foreign)).toEqual(mismatch);
    expect(sum([etb(1n), foreign])).toEqual(mismatch);
  });

  it("compares", () => {
    expect(unwrap(compare(etb(1n), etb(2n)))).toBe(-1);
    expect(unwrap(compare(etb(2n), etb(2n)))).toBe(0);
    expect(unwrap(compare(etb(3n), etb(2n)))).toBe(1);
  });

  it("sums a list, and an empty list is zero", () => {
    expect(unwrap(sum([etb(1n), etb(2n), etb(3n)]))).toEqual(etb(6n));
    expect(unwrap(sum([]))).toEqual(etb(0n));
  });

  it("addition does not depend on order or grouping", () => {
    fc.assert(
      fc.property(anyMoney, anyMoney, anyMoney, (a, b, c) => {
        expect(unwrap(add(a, b))).toEqual(unwrap(add(b, a)));
        expect(unwrap(add(unwrap(add(a, b)), c))).toEqual(unwrap(add(a, unwrap(add(b, c)))));
      }),
    );
  });

  it("adding then subtracting the same amount changes nothing", () => {
    fc.assert(
      fc.property(anyMoney, anyMoney, (a, b) => {
        expect(unwrap(subtract(unwrap(add(a, b)), b))).toEqual(a);
      }),
    );
  });
});

describe("allocate: splitting so the parts add up to the whole", () => {
  it("splits the worked example from the design: price into seller, fee and VAT", () => {
    // 58,000.00 with weights equal to the exact shares returns exactly those shares.
    const parts = unwrap(allocate(etb(5_800_000n), [5_699_950n, 87_000n, 13_050n]));
    expect(parts.map((p) => p.amount)).toEqual([5_699_950n, 87_000n, 13_050n]);
  });

  it("gives leftover santim to the earlier part when shares are equal", () => {
    expect(unwrap(allocate(etb(100n), [1n, 1n, 1n])).map((p) => p.amount)).toEqual([34n, 33n, 33n]);
    expect(unwrap(allocate(etb(1n), [1n, 1n])).map((p) => p.amount)).toEqual([1n, 0n]);
  });

  it("gives leftover santim to the part that lost most by rounding", () => {
    // Exact shares: 0.5, 0.25, 0.25 of 10 santim with weights 2,1,1 is exact; use 7 santim: 3.5, 1.75, 1.75.
    expect(unwrap(allocate(etb(7n), [2n, 1n, 1n])).map((p) => p.amount)).toEqual([3n, 2n, 2n]);
  });

  it("rejects no weights, a negative weight and all-zero weights", () => {
    const invalid = { ok: false, error: { code: "INVALID_WEIGHTS" } };
    expect(allocate(etb(10n), [])).toEqual(invalid);
    expect(allocate(etb(10n), [1n, -1n])).toEqual(invalid);
    expect(allocate(etb(10n), [0n, 0n])).toEqual(invalid);
  });

  it("the parts always add up exactly to the whole", () => {
    fc.assert(
      fc.property(amount, weights, (total, w) => {
        const parts = unwrap(allocate(etb(total), w));
        expect(parts.length).toBe(w.length);
        expect(parts.reduce((acc, p) => acc + p.amount, 0n)).toBe(total);
      }),
    );
  });

  it("no part is negative, a zero weight gets nothing, and each part is within one santim of its exact share", () => {
    fc.assert(
      fc.property(amount, weights, (total, w) => {
        const parts = unwrap(allocate(etb(total), w));
        const weightSum = w.reduce((a, x) => a + x, 0n);
        parts.forEach((part, i) => {
          const weight = w[i] ?? 0n;
          const floor = (total * weight) / weightSum;
          expect(part.amount >= floor && part.amount <= floor + 1n).toBe(true);
          if (weight === 0n) expect(part.amount).toBe(0n);
        });
      }),
    );
  });

  it("the same inputs always give the same split", () => {
    fc.assert(
      fc.property(amount, weights, (total, w) => {
        expect(unwrap(allocate(etb(total), w))).toEqual(unwrap(allocate(etb(total), [...w])));
      }),
    );
  });
});

describe("takeBasisPoints: fees and VAT", () => {
  it("matches the worked example: 1.5% fee, then 15% VAT on the fee", () => {
    const fee = unwrap(takeBasisPoints(etb(5_800_000n), 150n));
    expect(fee).toEqual(etb(87_000n));
    expect(unwrap(takeBasisPoints(fee, 1_500n))).toEqual(etb(13_050n));
  });

  it("rounds half up to the santim", () => {
    expect(unwrap(takeBasisPoints(etb(1n), 5_000n))).toEqual(etb(1n)); // 0.5 santim rounds up
    expect(unwrap(takeBasisPoints(etb(1n), 4_999n))).toEqual(etb(0n));
    expect(unwrap(takeBasisPoints(etb(333n), 150n))).toEqual(etb(5n)); // 4.995 rounds up
  });

  it("rejects a rate below 0% or above 100%", () => {
    expect(takeBasisPoints(etb(100n), -1n)).toEqual({ ok: false, error: { code: "INVALID_RATE" } });
    expect(takeBasisPoints(etb(100n), BASIS_POINTS + 1n)).toEqual({ ok: false, error: { code: "INVALID_RATE" } });
  });

  it("0% is nothing, 100% is everything, and the result is never more than half a santim from exact", () => {
    fc.assert(
      fc.property(amount, fc.bigInt({ min: 0n, max: BASIS_POINTS }), (a, bps) => {
        expect(unwrap(takeBasisPoints(etb(a), 0n)).amount).toBe(0n);
        expect(unwrap(takeBasisPoints(etb(a), BASIS_POINTS)).amount).toBe(a);
        const got = unwrap(takeBasisPoints(etb(a), bps)).amount;
        const diff = got * BASIS_POINTS - a * bps;
        expect(diff <= BASIS_POINTS / 2n && diff > -BASIS_POINTS / 2n).toBe(true);
        expect(got <= a).toBe(true);
      }),
    );
  });

  it("a higher rate never gives a smaller share", () => {
    fc.assert(
      fc.property(amount, fc.bigInt({ min: 0n, max: BASIS_POINTS - 1n }), (a, bps) => {
        const lower = unwrap(takeBasisPoints(etb(a), bps)).amount;
        const higher = unwrap(takeBasisPoints(etb(a), bps + 1n)).amount;
        expect(higher >= lower).toBe(true);
      }),
    );
  });
});

describe("reading and showing amounts", () => {
  it("reads what a person types", () => {
    expect(unwrap(parseDecimal("58000"))).toEqual(etb(5_800_000n));
    expect(unwrap(parseDecimal("58,000"))).toEqual(etb(5_800_000n));
    expect(unwrap(parseDecimal(" 58,000.5 "))).toEqual(etb(5_800_050n));
    expect(unwrap(parseDecimal("0.05"))).toEqual(etb(5n));
    expect(unwrap(parseDecimal("1,234,567.89"))).toEqual(etb(123_456_789n));
  });

  it("rejects anything unclear", () => {
    for (const bad of ["", "-5", "+5", "5.", ".5", "5.123", "5,00", "1,2345", "5 000", "5e3", "abc", "٥", "9".repeat(25)]) {
      expect(parseDecimal(bad), bad).toEqual({ ok: false, error: { code: "INVALID_FORMAT", input: bad } });
    }
    expect(parseDecimal("9".repeat(20))).toEqual({ ok: false, error: { code: "AMOUNT_TOO_LARGE" } });
  });

  it("formats with thousands separators and two decimals", () => {
    expect(formatMoney(etb(0n))).toBe("ETB 0.00");
    expect(formatMoney(etb(5n))).toBe("ETB 0.05");
    expect(formatMoney(etb(5_800_000n))).toBe("ETB 58,000.00");
    expect(formatMoney(etb(123_456_789n))).toBe("ETB 1,234,567.89");
  });

  it("formatting then reading gives back the same amount", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(unwrap(parseDecimal(formatMoney(m).replace("ETB ", "")))).toEqual(m);
      }),
    );
  });
});

describe("JSON", () => {
  it("carries the amount as a string", () => {
    expect(toJson(etb(5_800_000n))).toEqual({ amount: "5800000", currency: "ETB" });
  });

  it("round-trips", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(unwrap(fromJson(JSON.parse(JSON.stringify(toJson(m)))))).toEqual(m);
      }),
    );
  });

  it("rejects malformed input", () => {
    expect(fromJson(null).ok).toBe(false);
    expect(fromJson("5").ok).toBe(false);
    expect(fromJson({ amount: 5, currency: "ETB" }).ok).toBe(false);
    expect(fromJson({ amount: "-5", currency: "ETB" }).ok).toBe(false);
    expect(fromJson({ amount: "5.5", currency: "ETB" }).ok).toBe(false);
    expect(fromJson({ amount: "5", currency: "USD" })).toEqual({ ok: false, error: { code: "UNKNOWN_CURRENCY", currency: "USD" } });
    expect(fromJson({ amount: "5" }).ok).toBe(false);
  });
});
