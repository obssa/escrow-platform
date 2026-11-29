import { type Currency, MAX_AMOUNT, type Money, unwrap } from "@escrow/domain";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ACCOUNT_KINDS, accountName, accounts } from "./accounts.js";
import { credit, debit, type Entry, entryProblems } from "./entry.js";
import {
  bufferToppedUp,
  fundingConfirmed,
  heldOwedBack,
  payoutConfirmed,
  payoutFailed,
  payoutSubmitted,
  refundChargeKept,
  refundConfirmed,
  refundFailed,
  refundSubmitted,
  releaseDecided,
  returnConfirmed,
  returnFailed,
  returnSubmitted,
  unmatchedPayment,
  unmatchedReceipt,
} from "./events.js";
import { column, post, type Queryable, text, wholeNumber } from "./post.js";

const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });
const birr = (amount: bigint): Money => santim(amount * 100n);
const foreign: Money = { amount: 500n, currency: "USD" as Currency };

const sample = (change: Partial<Entry> = {}): Entry => ({
  idempotencyKey: "funding:pay_1",
  event: "funding_confirmed",
  reference: "h_1",
  postings: [debit(accounts.providerBalance("sim"), birr(100n)), credit(accounts.dealHeld("h_1"), birr(100n))],
  ...change,
});

const totals = (entry: Entry) => {
  const side = (direction: "debit" | "credit") => entry.postings.filter((p) => p.direction === direction).reduce((acc, p) => acc + p.amount.amount, 0n);
  return { debits: side("debit"), credits: side("credit") };
};

describe("accounts", () => {
  it("names a per-deal account with its subject and a shared account without", () => {
    expect(accountName(accounts.dealHeld("h_1"))).toBe("deal_held:h_1");
    expect(accountName(accounts.feeRevenue)).toBe("fee_revenue");
  });

  it("builds every kind in the chart", () => {
    const built = [
      accounts.providerBalance("p"),
      accounts.providerPending("p"),
      accounts.operatingBuffer("p"),
      accounts.dealHeld("h"),
      accounts.sellerPayable("h"),
      accounts.payoutInTransit("po"),
      accounts.refundInTransit("r"),
      accounts.unallocatedReceipts,
      accounts.owedBack("pay"),
      accounts.vatPayable,
      accounts.feeRevenue,
      accounts.providerCharges,
    ];
    expect(built.map((a) => a.kind).sort()).toEqual(Object.keys(ACCOUNT_KINDS).sort());
    for (const a of built) expect(a.subject !== "").toBe(ACCOUNT_KINDS[a.kind].perSubject);
  });

  it("keeps a running balance for exactly the customer money of one deal or one payment", () => {
    const tracked = Object.entries(ACCOUNT_KINDS)
      .filter(([, info]) => info.tracked)
      .map(([kind]) => kind);
    expect(tracked.sort()).toEqual(["deal_held", "owed_back", "payout_in_transit", "refund_in_transit", "seller_payable"]);
  });
});

describe("the entry rules", () => {
  it("accepts a balanced entry", () => {
    expect(entryProblems(sample())).toEqual([]);
  });

  const cases: readonly [name: string, entry: Entry, problem: string][] = [
    ["an empty key", sample({ idempotencyKey: "" }), "idempotency key must be 1 to 200 characters"],
    ["a key that is too long", sample({ idempotencyKey: "k".repeat(201) }), "idempotency key must be 1 to 200 characters"],
    ["an empty event", sample({ event: "" }), "event must be 1 to 64 characters"],
    ["an event that is too long", sample({ event: "e".repeat(65) }), "event must be 1 to 64 characters"],
    ["a reference that is too long", sample({ reference: "r".repeat(101) }), "reference is longer than 100 characters"],
    ["a single posting", sample({ postings: [debit(accounts.providerBalance("sim"), birr(1n))] }), "an entry needs at least two postings"],
    [
      "a per-deal account without a subject",
      sample({ postings: [debit(accounts.providerBalance("sim"), birr(1n)), credit(accounts.dealHeld(""), birr(1n))] }),
      "posting 2 (deal_held) needs a subject",
    ],
    [
      "a shared account with a subject",
      sample({ postings: [debit(accounts.providerBalance("sim"), birr(1n)), credit({ kind: "fee_revenue", subject: "x" }, birr(1n))] }),
      "posting 2 (fee_revenue:x) must not have a subject",
    ],
    [
      "a subject that is too long",
      sample({ postings: [debit(accounts.providerBalance("p".repeat(101)), birr(1n)), credit(accounts.dealHeld("h"), birr(1n))] }),
      `posting 1 (provider_balance:${"p".repeat(101)}) has a subject longer than 100 characters`,
    ],
    [
      "a zero amount",
      sample({ postings: [debit(accounts.providerBalance("sim"), santim(0n)), credit(accounts.dealHeld("h"), santim(0n))] }),
      "posting 1 (provider_balance:sim) must have an amount above zero",
    ],
    [
      "a negative amount",
      sample({ postings: [debit(accounts.providerBalance("sim"), santim(-5n)), credit(accounts.dealHeld("h"), santim(-5n))] }),
      "posting 2 (deal_held:h) must have an amount above zero",
    ],
    [
      "an amount beyond the largest the system handles",
      sample({ postings: [debit(accounts.providerBalance("sim"), santim(MAX_AMOUNT + 1n)), credit(accounts.dealHeld("h"), santim(MAX_AMOUNT + 1n))] }),
      "posting 1 (provider_balance:sim) must have an amount above zero",
    ],
    [
      "two currencies",
      sample({ postings: [debit(accounts.providerBalance("sim"), birr(5n)), credit(accounts.dealHeld("h"), foreign)] }),
      "all postings must be in one currency",
    ],
    [
      "debits that differ from credits",
      sample({ postings: [debit(accounts.providerBalance("sim"), birr(100n)), credit(accounts.dealHeld("h"), birr(99n))] }),
      "debits 10000 do not equal credits 9900",
    ],
    [
      "a total beyond the largest the system handles",
      sample({
        postings: [
          debit(accounts.providerBalance("sim"), santim(MAX_AMOUNT)),
          debit(accounts.providerCharges, santim(MAX_AMOUNT)),
          credit(accounts.dealHeld("h"), santim(MAX_AMOUNT)),
          credit(accounts.sellerPayable("h"), santim(MAX_AMOUNT)),
        ],
      }),
      "the entry total is too large",
    ],
  ];

  it.each(cases)("reports %s", (_name, entry, problem) => {
    expect(entryProblems(entry)).toContain(problem);
  });
});

describe("the entry for each event", () => {
  it("funding: the whole payment is held, and the provider's charge is our expense", () => {
    const entry = unwrap(fundingConfirmed({ paymentId: "pay_1", holdingId: "h_1", provider: "sim", paid: birr(10_000n), providerCharge: birr(150n) }));
    expect(entry).toEqual({
      idempotencyKey: "payment_collected:pay_1",
      event: "funding_confirmed",
      reference: "h_1",
      postings: [
        debit(accounts.providerBalance("sim"), birr(9_850n)),
        debit(accounts.providerCharges, birr(150n)),
        credit(accounts.dealHeld("h_1"), birr(10_000n)),
      ],
    });
  });

  it("funding with no provider charge leaves the charge line out", () => {
    const entry = unwrap(fundingConfirmed({ paymentId: "pay_2", holdingId: "h_1", provider: "sim", paid: birr(500n), providerCharge: santim(0n) }));
    expect(entry.postings).toEqual([debit(accounts.providerBalance("sim"), birr(500n)), credit(accounts.dealHeld("h_1"), birr(500n))]);
  });

  it("funding refuses a charge larger than the payment, or in another currency", () => {
    const tooLarge = fundingConfirmed({ paymentId: "p", holdingId: "h", provider: "sim", paid: birr(1n), providerCharge: birr(2n) });
    expect(tooLarge).toEqual({ ok: false, error: { code: "INVALID_ENTRY", problems: ["the provider charge does not fit inside the payment"] } });
    expect(fundingConfirmed({ paymentId: "p", holdingId: "h", provider: "sim", paid: birr(1n), providerCharge: foreign }).ok).toBe(false);
  });

  it("release: the seller's part, our fee and the VAT together equal what leaves holding", () => {
    const entry = unwrap(releaseDecided({ holdingId: "h_1", held: birr(10_000n), sellerReceives: birr(9_655n), fee: birr(300n), vat: birr(45n) }));
    expect(entry.idempotencyKey).toBe("release:h_1");
    expect(entry.postings).toEqual([
      debit(accounts.dealHeld("h_1"), birr(10_000n)),
      credit(accounts.sellerPayable("h_1"), birr(9_655n)),
      credit(accounts.feeRevenue, birr(300n)),
      credit(accounts.vatPayable, birr(45n)),
    ]);
  });

  it("release refuses parts that do not add up", () => {
    const result = releaseDecided({ holdingId: "h_1", held: birr(10_000n), sellerReceives: birr(9_655n), fee: birr(300n), vat: birr(44n) });
    expect(result).toEqual({ ok: false, error: { code: "INVALID_ENTRY", problems: ["debits 1000000 do not equal credits 999900"] } });
  });

  it("payout: submitted, failed and submitted again use a new key for each attempt", () => {
    const step = { holdingId: "h_1", payoutId: "po_1", amount: birr(9_655n) };
    const first = unwrap(payoutSubmitted({ ...step, attempt: 1 }));
    const failed = unwrap(payoutFailed({ ...step, attempt: 1 }));
    const second = unwrap(payoutSubmitted({ ...step, attempt: 2 }));
    expect(first.idempotencyKey).toBe("payout_submitted:po_1:1");
    expect(failed.idempotencyKey).toBe("payout_failed:po_1:1");
    expect(second.idempotencyKey).toBe("payout_submitted:po_1:2");
    expect(first.postings).toEqual([debit(accounts.sellerPayable("h_1"), birr(9_655n)), credit(accounts.payoutInTransit("po_1"), birr(9_655n))]);
    expect(failed.postings).toEqual([debit(accounts.payoutInTransit("po_1"), birr(9_655n)), credit(accounts.sellerPayable("h_1"), birr(9_655n))]);
  });

  it("payout confirmed: the money leaves the provider, with the provider's charge when there is one", () => {
    const plain = unwrap(payoutConfirmed({ payoutId: "po_1", holdingId: "h_1", provider: "sim", amount: birr(9_655n), providerCharge: santim(0n) }));
    expect(plain.postings).toEqual([debit(accounts.payoutInTransit("po_1"), birr(9_655n)), credit(accounts.providerBalance("sim"), birr(9_655n))]);
    const charged = unwrap(payoutConfirmed({ payoutId: "po_2", holdingId: "h_1", provider: "sim", amount: birr(9_655n), providerCharge: birr(10n) }));
    expect(charged.postings).toEqual([
      debit(accounts.payoutInTransit("po_2"), birr(9_655n)),
      credit(accounts.providerBalance("sim"), birr(9_655n)),
      debit(accounts.providerCharges, birr(10n)),
      credit(accounts.providerBalance("sim"), birr(10n)),
    ]);
  });

  it("refund: submitted, failed and confirmed", () => {
    const step = { holdingId: "h_1", refundId: "rf_1", attempt: 1, amount: birr(10_000n) };
    expect(unwrap(refundSubmitted(step)).postings).toEqual([
      debit(accounts.dealHeld("h_1"), birr(10_000n)),
      credit(accounts.refundInTransit("rf_1"), birr(10_000n)),
    ]);
    expect(unwrap(refundFailed(step)).postings).toEqual([
      debit(accounts.refundInTransit("rf_1"), birr(10_000n)),
      credit(accounts.dealHeld("h_1"), birr(10_000n)),
    ]);
    const confirmed = unwrap(refundConfirmed({ refundId: "rf_1", holdingId: "h_1", provider: "sim", amount: birr(10_000n), providerCharge: santim(0n) }));
    expect(confirmed.idempotencyKey).toBe("refund_confirmed:rf_1");
    expect(confirmed.postings).toEqual([debit(accounts.refundInTransit("rf_1"), birr(10_000n)), credit(accounts.providerBalance("sim"), birr(10_000n))]);
  });

  it("returning unmatched money: submitted, failed and confirmed, under the refund keys", () => {
    const step = { paymentId: "pay_1", refundId: "rf_1", attempt: 1, amount: birr(10_000n) };
    const submitted = unwrap(returnSubmitted(step));
    expect(submitted.idempotencyKey).toBe("refund_submitted:rf_1:1");
    expect(submitted.reference).toBe("pay_1");
    expect(submitted.postings).toEqual([debit(accounts.owedBack("pay_1"), birr(10_000n)), credit(accounts.refundInTransit("rf_1"), birr(10_000n))]);
    const failed = unwrap(returnFailed(step));
    expect(failed.idempotencyKey).toBe("refund_failed:rf_1:1");
    expect(failed.postings).toEqual([debit(accounts.refundInTransit("rf_1"), birr(10_000n)), credit(accounts.owedBack("pay_1"), birr(10_000n))]);
    const confirmed = unwrap(returnConfirmed({ paymentId: "pay_1", refundId: "rf_1", provider: "sim", amount: birr(10_000n), providerCharge: birr(5n) }));
    expect(confirmed.idempotencyKey).toBe("refund_confirmed:rf_1");
    expect(confirmed.postings).toEqual([
      debit(accounts.refundInTransit("rf_1"), birr(10_000n)),
      credit(accounts.providerBalance("sim"), birr(10_000n)),
      debit(accounts.providerCharges, birr(5n)),
      credit(accounts.providerBalance("sim"), birr(5n)),
    ]);
  });

  it("our own top-up and an unmatched receipt", () => {
    expect(unwrap(bufferToppedUp({ transferId: "t_1", provider: "sim", amount: birr(5_000n) })).postings).toEqual([
      debit(accounts.providerBalance("sim"), birr(5_000n)),
      credit(accounts.operatingBuffer("sim"), birr(5_000n)),
    ]);
    expect(unwrap(unmatchedReceipt({ receiptId: "rc_1", provider: "sim", amount: birr(70n) })).postings).toEqual([
      debit(accounts.providerBalance("sim"), birr(70n)),
      credit(accounts.unallocatedReceipts, birr(70n)),
    ]);
  });

  it("a payment that cannot be used for its deal is owed back in full, and the provider's charge is our expense", () => {
    const entry = unwrap(unmatchedPayment({ paymentId: "pay_9", provider: "sim", paid: birr(1_000n), providerCharge: birr(15n) }));
    expect(entry.idempotencyKey).toBe("payment_collected:pay_9");
    expect(entry.postings).toEqual([
      debit(accounts.providerBalance("sim"), birr(985n)),
      debit(accounts.providerCharges, birr(15n)),
      credit(accounts.owedBack("pay_9"), birr(1_000n)),
    ]);
    expect(unmatchedPayment({ paymentId: "p", provider: "sim", paid: birr(1n), providerCharge: birr(2n) }).ok).toBe(false);
  });

  it("a collected payment has one key whether it funds a deal or is owed back, so it can never be recorded both ways", () => {
    const paid = { paymentId: "pay_7", provider: "sim", paid: birr(100n), providerCharge: birr(1n) };
    const funding = unwrap(fundingConfirmed({ ...paid, holdingId: "h_7" }));
    const unmatched = unwrap(unmatchedPayment(paid));
    expect(funding.idempotencyKey).toBe(unmatched.idempotencyKey);
  });

  it("the part of a refund kept for the provider's charge leaves holding and repays our expense", () => {
    const entry = unwrap(refundChargeKept({ holdingId: "h_1", refundId: "rf_1", amount: birr(150n) }));
    expect(entry).toEqual({
      idempotencyKey: "refund_charge_kept:rf_1",
      event: "refund_charge_kept",
      reference: "h_1",
      postings: [debit(accounts.dealHeld("h_1"), birr(150n)), credit(accounts.providerCharges, birr(150n))],
    });
  });

  it("money held for a deal cancelled by agreement becomes owed back to the payment that funded it, once per holding", () => {
    const entry = unwrap(heldOwedBack({ holdingId: "h_1", paymentId: "pay_1", amount: birr(10_000n) }));
    expect(entry).toEqual({
      idempotencyKey: "held_owed_back:h_1",
      event: "held_owed_back",
      reference: "h_1",
      postings: [debit(accounts.dealHeld("h_1"), birr(10_000n)), credit(accounts.owedBack("pay_1"), birr(10_000n))],
    });
  });

  it("an event with nothing to move is refused", () => {
    expect(payoutSubmitted({ holdingId: "h", payoutId: "po", attempt: 1, amount: santim(0n) }).ok).toBe(false);
  });

  it("every entry built for any amounts balances", () => {
    const amount = fc.bigInt({ min: 1n, max: 10n ** 12n });
    fc.assert(
      fc.property(amount, amount, amount, amount, (a, b, c, d) => {
        const charge = b % (a + 1n);
        const built = [
          fundingConfirmed({ paymentId: "p", holdingId: "h", provider: "sim", paid: santim(a), providerCharge: santim(charge) }),
          releaseDecided({ holdingId: "h", held: santim(a + c + d), sellerReceives: santim(a), fee: santim(c), vat: santim(d) }),
          payoutSubmitted({ holdingId: "h", payoutId: "po", attempt: 1, amount: santim(a) }),
          payoutFailed({ holdingId: "h", payoutId: "po", attempt: 1, amount: santim(a) }),
          payoutConfirmed({ payoutId: "po", holdingId: "h", provider: "sim", amount: santim(a), providerCharge: santim(charge) }),
          refundSubmitted({ holdingId: "h", refundId: "rf", attempt: 1, amount: santim(a) }),
          refundFailed({ holdingId: "h", refundId: "rf", attempt: 1, amount: santim(a) }),
          refundConfirmed({ refundId: "rf", holdingId: "h", provider: "sim", amount: santim(a), providerCharge: santim(charge) }),
          returnSubmitted({ paymentId: "p", refundId: "rf", attempt: 1, amount: santim(a) }),
          returnFailed({ paymentId: "p", refundId: "rf", attempt: 1, amount: santim(a) }),
          returnConfirmed({ paymentId: "p", refundId: "rf", provider: "sim", amount: santim(a), providerCharge: santim(charge) }),
          bufferToppedUp({ transferId: "t", provider: "sim", amount: santim(a) }),
          unmatchedReceipt({ receiptId: "rc", provider: "sim", amount: santim(a) }),
        ];
        for (const result of built) {
          const entry = unwrap(result);
          const { debits, credits } = totals(entry);
          expect(debits).toBe(credits);
          expect(entryProblems(entry)).toEqual([]);
        }
      }),
    );
  });
});

describe("posting without a database", () => {
  const never: Queryable = {
    query: () => {
      throw new Error("the database must not be called");
    },
  };

  it("does not send an invalid entry to the database", async () => {
    const result = await post(never, sample({ postings: [debit(accounts.providerBalance("sim"), birr(1n))] }));
    expect(result).toEqual({ ok: false, error: { code: "INVALID_ENTRY", problems: ["an entry needs at least two postings"] } });
  });

  it("passes on an error it does not know, whatever shape it has", async () => {
    await expect(post(never, sample())).rejects.toThrow("the database must not be called");
    const odd: Queryable = { query: () => Promise.reject("a plain string") };
    await expect(post(odd, sample())).rejects.toBe("a plain string");
    const otherCheck: Queryable = { query: () => Promise.reject({ code: "23514", constraint: "some_other_check" }) };
    await expect(post(otherCheck, sample())).rejects.toEqual({ code: "23514", constraint: "some_other_check" });
  });

  it("refuses a reply from the database that is not what it expects", async () => {
    const empty: Queryable = { query: () => Promise.resolve({ rows: [] }) };
    await expect(post(empty, sample())).rejects.toThrow("no column entry_id");
    const wrongType: Queryable = { query: () => Promise.resolve({ rows: [{ entry_id: 7, was_created: true }] }) };
    await expect(post(wrongType, sample())).rejects.toThrow("not a whole number");
  });

  it("reads columns strictly", () => {
    expect(column({ a: 1 }, "a")).toBe(1);
    expect(() => column(null, "a")).toThrow();
    expect(() => column("row", "a")).toThrow();
    expect(() => column({ b: 1 }, "a")).toThrow("no column a");
    expect(wholeNumber({ n: "-42" }, "n")).toBe(-42n);
    expect(() => wholeNumber({ n: "4.2" }, "n")).toThrow();
    expect(text({ t: "x" }, "t")).toBe("x");
    expect(() => text({ t: 5 }, "t")).toThrow("is not text");
  });
});
