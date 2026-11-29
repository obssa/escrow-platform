import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { feeOn, quote, refundAmounts, vatOn } from "./fees.js";
import { type Currency, MAX_AMOUNT } from "./money.js";
import { unwrap } from "./result.js";
import { FEE_PAYERS, type FeeBand, type FeeRules, PLACEHOLDER_RULE_SET as rules } from "./rules.js";
import { birr, santim, variant } from "./test-helpers.js";

const foreign = { amount: 100_000n, currency: "USD" as Currency };

describe("the fee table", () => {
  it("charges the first band's rate on a price inside the first band", () => {
    expect(feeOn(rules.fees, birr(58_000n))).toEqual(birr(870n));
  });

  it("is graduated: each rate applies only to the part of the price inside its band", () => {
    // 100,000 at 1.5% = 1,500, then 150,000 at 1% = 1,500
    expect(feeOn(rules.fees, birr(250_000n))).toEqual(birr(3_000n));
    // 1,500 + 900,000 at 1% = 9,000 + 1,000,000 at 0.5% = 5,000
    expect(feeOn(rules.fees, birr(2_000_000n))).toEqual(birr(15_500n));
  });

  it("has no jump at a band edge", () => {
    const edge = birr(100_000n);
    expect(feeOn(rules.fees, edge)).toEqual(birr(1_500n));
    expect(feeOn(rules.fees, santim(edge.amount + 100n))).toEqual(santim(150_001n));
  });

  it("never goes below the minimum or above the maximum", () => {
    expect(feeOn(rules.fees, birr(100n))).toEqual(birr(20n));
    expect(feeOn(rules.fees, birr(10_000_000n))).toEqual(birr(25_000n));
  });

  it("has no ceiling when the rule set sets none", () => {
    const open = variant((r) => {
      r.fees.maximum = null;
    });
    expect(feeOn(open.fees, birr(10_000_000n))).toEqual(birr(55_500n));
  });

  it("rounds each part half up to the santim", () => {
    const noMinimum = variant((r) => {
      r.fees.minimum = 0n;
    });
    expect(feeOn(noMinimum.fees, santim(33n))).toEqual(santim(0n)); // 0.495
    expect(feeOn(noMinimum.fees, santim(34n))).toEqual(santim(1n)); // 0.51
    expect(feeOn(noMinimum.fees, santim(100n))).toEqual(santim(2n)); // 1.5
  });

  it("works out VAT on the fee, rounded half up", () => {
    expect(vatOn(rules.fees, birr(870n))).toEqual(santim(13_050n));
    expect(vatOn(rules.fees, santim(7_501n))).toEqual(santim(1_125n)); // 1,125.15
    expect(vatOn(rules.fees, santim(10n))).toEqual(santim(2n)); // 1.5
  });

  it("throws on an unsound table rather than return a wrong fee", () => {
    const descending: FeeRules = {
      ...rules.fees,
      bands: [
        { upTo: 900n, basisPoints: 100n },
        { upTo: 500n, basisPoints: 100n },
        { upTo: null, basisPoints: 100n },
      ],
    };
    expect(() => feeOn(descending, santim(800n))).toThrow();
    const overRate: FeeRules = { ...rules.fees, bands: [{ upTo: null, basisPoints: 10_001n }] };
    expect(() => feeOn(overRate, santim(800n))).toThrow();
  });
});

describe("the money breakdown", () => {
  it("seller pays: the buyer pays the price and the seller receives the price less fee and VAT", () => {
    const q = unwrap(quote(rules, birr(58_000n), "seller"));
    expect(q.ruleSetVersion).toBe(1);
    expect(q.feePayer).toBe("seller");
    expect(q.fee).toEqual(birr(870n));
    expect(q.vat).toEqual(santim(13_050n));
    expect(q.buyerPays).toEqual(birr(58_000n));
    expect(q.sellerReceives).toEqual(santim(5_699_950n));
    expect(q.buyer).toEqual({ fee: santim(0n), vat: santim(0n), total: santim(0n) });
    expect(q.seller).toEqual({ fee: birr(870n), vat: santim(13_050n), total: santim(100_050n) });
  });

  it("buyer pays: the buyer pays the price plus fee and VAT and the seller receives the full price", () => {
    const q = unwrap(quote(rules, birr(58_000n), "buyer"));
    expect(q.buyerPays).toEqual(santim(5_900_050n));
    expect(q.sellerReceives).toEqual(birr(58_000n));
    expect(q.seller.total).toEqual(santim(0n));
  });

  it("shared: each side pays half the fee and the VAT on its half", () => {
    const q = unwrap(quote(rules, birr(58_000n), "split"));
    expect(q.buyer).toEqual({ fee: birr(435n), vat: santim(6_525n), total: santim(50_025n) });
    expect(q.seller).toEqual(q.buyer);
    expect(q.buyerPays).toEqual(santim(5_850_025n));
    expect(q.sellerReceives).toEqual(santim(5_749_975n));
  });

  it("shared with an odd fee: the extra santim goes to the side the rule set names", () => {
    const price = santim(1_000_067n); // fee 15,001 santim
    const toBuyer = unwrap(quote(rules, price, "split"));
    expect(toBuyer.fee).toEqual(santim(15_001n));
    expect(toBuyer.buyer.fee).toEqual(santim(7_501n));
    expect(toBuyer.seller.fee).toEqual(santim(7_500n));

    const toSeller = unwrap(
      quote(
        variant((r) => {
          r.fees.oddSantimTo = "seller";
        }),
        price,
        "split",
      ),
    );
    expect(toSeller.buyer.fee).toEqual(santim(7_500n));
    expect(toSeller.seller.fee).toEqual(santim(7_501n));
  });

  it("matches the worked example in docs/03: 10,000 at 3% with 15% VAT, seller pays", () => {
    const threePercent = variant((r) => {
      r.fees.bands = [{ upTo: null, basisPoints: 300n }];
    });
    const q = unwrap(quote(threePercent, birr(10_000n), "seller"));
    expect(q.fee).toEqual(birr(300n));
    expect(q.vat).toEqual(birr(45n));
    expect(q.sellerReceives).toEqual(birr(9_655n));
  });

  it("refuses a price in another currency and a price of zero", () => {
    expect(quote(rules, foreign, "buyer")).toEqual({ ok: false, error: { code: "CURRENCY_MISMATCH" } });
    expect(quote(rules, santim(0n), "buyer")).toEqual({ ok: false, error: { code: "ZERO_PRICE" } });
  });

  it("refuses a deal that would leave the seller nothing", () => {
    // minimum fee 20.00 plus VAT 3.00
    expect(quote(rules, birr(23n), "seller")).toEqual({ ok: false, error: { code: "FEE_EXCEEDS_PRICE" } });
    expect(quote(rules, birr(10n), "seller")).toEqual({ ok: false, error: { code: "FEE_EXCEEDS_PRICE" } });
    expect(unwrap(quote(rules, santim(2_301n), "seller")).sellerReceives).toEqual(santim(1n));
  });

  it("refuses an amount beyond the largest the system handles", () => {
    expect(quote(rules, santim(MAX_AMOUNT), "buyer")).toEqual({ ok: false, error: { code: "AMOUNT_TOO_LARGE" } });
    const everything = variant((r) => {
      r.fees.bands = [{ upTo: null, basisPoints: 10_000n }];
      r.fees.maximum = null;
      r.fees.vatBasisPoints = 10_000n;
    });
    expect(quote(everything, santim(MAX_AMOUNT), "buyer")).toEqual({ ok: false, error: { code: "AMOUNT_TOO_LARGE" } });
    expect(quote(everything, santim(MAX_AMOUNT), "seller")).toEqual({ ok: false, error: { code: "AMOUNT_TOO_LARGE" } });
  });
});

/* ---- Properties over random fee tables ---- */

const bands = fc
  .tuple(
    fc.uniqueArray(fc.bigInt({ min: 1n, max: 10n ** 10n }), { maxLength: 3 }),
    fc.array(fc.bigInt({ min: 0n, max: 10_000n }), { minLength: 4, maxLength: 4 }),
  )
  .map(([edges, rates]): FeeBand[] => {
    const sorted = [...edges].sort((a, b) => (a < b ? -1 : 1));
    return [...sorted, null].map((upTo, index) => ({ upTo, basisPoints: rates[index] ?? 0n }));
  });

const feeRules = fc
  .record({
    bands,
    minimum: fc.bigInt({ min: 0n, max: 5_000n }),
    extra: fc.option(fc.bigInt({ min: 0n, max: 10n ** 9n }), { nil: null }),
    vatBasisPoints: fc.bigInt({ min: 0n, max: 10_000n }),
    oddSantimTo: fc.constantFrom("buyer" as const, "seller" as const),
  })
  .map(({ extra, ...rest }): FeeRules => ({ ...rest, maximum: extra === null ? null : rest.minimum + extra }));

const price = fc.bigInt({ min: 1n, max: 10n ** 12n });

describe("fee and breakdown properties", () => {
  it("a larger price never has a smaller fee", () => {
    fc.assert(
      fc.property(feeRules, price, price, (fees, a, b) => {
        const [small, large] = a < b ? [a, b] : [b, a];
        expect(feeOn(fees, santim(small)).amount <= feeOn(fees, santim(large)).amount).toBe(true);
      }),
    );
  });

  it("the fee always sits between the minimum and the maximum", () => {
    fc.assert(
      fc.property(feeRules, price, (fees, p) => {
        const fee = feeOn(fees, santim(p)).amount;
        expect(fee >= fees.minimum).toBe(true);
        if (fees.maximum !== null) expect(fee <= fees.maximum).toBe(true);
      }),
    );
  });

  it("the breakdown always adds up, whoever pays", () => {
    fc.assert(
      fc.property(feeRules, price, fc.constantFrom(...FEE_PAYERS), (fees, p, feePayer) => {
        const result = quote({ ...rules, fees }, santim(p), feePayer);
        if (!result.ok) {
          expect(result.error.code).toBe("FEE_EXCEEDS_PRICE");
          return;
        }
        const q = result.value;
        // What the buyer pays is exactly what the seller receives plus our fee plus VAT.
        expect(q.buyerPays.amount).toBe(q.sellerReceives.amount + q.fee.amount + q.vat.amount);
        expect(q.fee.amount).toBe(q.buyer.fee.amount + q.seller.fee.amount);
        expect(q.vat.amount).toBe(q.buyer.vat.amount + q.seller.vat.amount);
        expect(q.buyer.total.amount).toBe(q.buyer.fee.amount + q.buyer.vat.amount);
        expect(q.seller.total.amount).toBe(q.seller.fee.amount + q.seller.vat.amount);
        expect(q.buyerPays.amount).toBe(p + q.buyer.total.amount);
        expect(q.sellerReceives.amount).toBe(p - q.seller.total.amount);
        expect(q.sellerReceives.amount > 0n).toBe(true);
        expect(q.fee).toEqual(feeOn(fees, santim(p)));

        if (feePayer === "buyer") expect(q.seller.total.amount).toBe(0n);
        if (feePayer === "seller") expect(q.buyer.total.amount).toBe(0n);
        if (feePayer === "split") {
          const [more, less] = fees.oddSantimTo === "buyer" ? [q.buyer.fee.amount, q.seller.fee.amount] : [q.seller.fee.amount, q.buyer.fee.amount];
          expect(more - less === 0n || more - less === 1n).toBe(true);
        }
      }),
    );
  });
});

describe("refund amounts", () => {
  const buyerBears = variant((r) => {
    r.refund.providerChargeBorneBy = "buyer";
  });

  it("returns everything to the buyer when the platform bears the provider's charge", () => {
    expect(refundAmounts(rules, birr(10_000n), birr(150n))).toEqual({ ok: true, value: { toBuyer: birr(10_000n), kept: santim(0n) } });
  });

  it("keeps the provider's charge when the rule set makes the buyer bear it", () => {
    expect(refundAmounts(buyerBears, birr(10_000n), birr(150n))).toEqual({ ok: true, value: { toBuyer: birr(9_850n), kept: birr(150n) } });
  });

  it("never keeps more than was held", () => {
    expect(refundAmounts(buyerBears, birr(100n), birr(150n))).toEqual({ ok: true, value: { toBuyer: santim(0n), kept: birr(100n) } });
  });

  it("refuses another currency", () => {
    expect(refundAmounts(rules, foreign, birr(1n))).toEqual({ ok: false, error: { code: "CURRENCY_MISMATCH" } });
    expect(refundAmounts(rules, birr(1n), foreign)).toEqual({ ok: false, error: { code: "CURRENCY_MISMATCH" } });
  });

  it("what goes back plus what is kept always equals what was held", () => {
    const amount = fc.bigInt({ min: 0n, max: 10n ** 12n });
    fc.assert(
      fc.property(amount, amount, fc.boolean(), (held, charge, buyerPaysCharge) => {
        const r = unwrap(refundAmounts(buyerPaysCharge ? buyerBears : rules, santim(held), santim(charge)));
        expect(r.toBuyer.amount + r.kept.amount).toBe(held);
        expect(r.kept.amount <= charge).toBe(true);
      }),
    );
  });
});
