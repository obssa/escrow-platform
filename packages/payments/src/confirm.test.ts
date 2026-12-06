import { type Currency, type Money, ok, unwrap } from "@escrow/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { confirmCollection, confirmTransfer, receiveCallback } from "./confirm.js";
import type { CollectionStatus, Destination, PaymentProvider, TransferStatus } from "./provider.js";
import { Simulator } from "./simulator.js";

const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });
const birr = (amount: bigint): Money => santim(amount * 100n);
const dollars: Money = { amount: 1_000_000n, currency: "USD" as Currency };
const seller: Destination = { kind: "wallet", institution: "telebirr", accountNumber: "0911000000", accountName: "Sara" };

const START = Date.UTC(2026, 10, 29, 9, 0, 0);
let now = START;
let sim: Simulator;
const expected = { reference: "pay_1", amount: birr(10_000n) };

beforeEach(async () => {
  now = START;
  sim = new Simulator({ secret: "s3cret", now: () => now });
  unwrap(await sim.createCollection({ reference: "pay_1", amount: birr(10_000n), description: "Phone", expiresAt: START + 3_600_000 }));
});

/** A provider that answers verify calls with whatever the test gives it. Stands in for a provider that reports something odd. */
const answering = (answers: { collection?: CollectionStatus; transfer?: TransferStatus }): PaymentProvider =>
  Object.assign(Object.create(sim) as PaymentProvider, {
    verifyCollection: () => Promise.resolve(answers.collection === undefined ? sim.verifyCollection("none") : ok(answers.collection)),
    verifyTransfer: () => Promise.resolve(answers.transfer === undefined ? sim.verifyTransfer("none") : ok(answers.transfer)),
    verifyRefund: () => Promise.resolve(answers.transfer === undefined ? sim.verifyRefund("none") : ok(answers.transfer)),
  });

describe("believing a payment", () => {
  it("is funded only when the provider itself says the exact amount was paid", async () => {
    expect(await confirmCollection(sim, expected)).toEqual({ outcome: "not_yet" });
    sim.customerPays("pay_1");
    expect(await confirmCollection(sim, expected)).toEqual({
      outcome: "funded",
      paid: birr(10_000n),
      providerCharge: birr(150n),
      providerReference: "simcol_1",
    });
  });

  it("a genuine callback only says where to look; the verify call decides", async () => {
    sim.customerPays("pay_1");
    const [callback] = sim.takeDueCallbacks();
    if (callback === undefined) throw new Error("no callback");
    const received = receiveCallback(sim, callback.rawBody, callback.headers);
    expect(received).toEqual({ outcome: "accepted", callback: { eventId: "simevt_2", kind: "collection", reference: "pay_1" } });
    expect((await confirmCollection(sim, expected)).outcome).toBe("funded");
  });

  it("a forged callback is dropped, and even if it were believed the verify call would say not paid", async () => {
    const forged = sim.forgeCallback("collection", "pay_1");
    expect(receiveCallback(sim, forged.rawBody, forged.headers)).toEqual({ outcome: "rejected", error: { code: "BAD_SIGNATURE" } });
    expect(await confirmCollection(sim, expected)).toEqual({ outcome: "not_yet" });
  });

  it("a lost callback does not lose the payment: the poll finds it", async () => {
    sim.faults.callback = "lost";
    sim.customerPays("pay_1");
    expect(sim.takeDueCallbacks()).toEqual([]);
    expect((await confirmCollection(sim, expected)).outcome).toBe("funded");
  });

  it("the same callback three times gives the same answer three times", async () => {
    sim.faults.callback = "duplicate";
    sim.customerPays("pay_1");
    const outcomes = [];
    for (const callback of sim.takeDueCallbacks()) {
      expect(receiveCallback(sim, callback.rawBody, callback.headers).outcome).toBe("accepted");
      outcomes.push(await confirmCollection(sim, expected));
    }
    expect(outcomes).toHaveLength(3);
    expect(new Set(outcomes.map((o) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)))).size).toBe(1);
  });

  it("a failed or expired payment is never funded", async () => {
    sim.customerFails("pay_1");
    expect(await confirmCollection(sim, expected)).toEqual({ outcome: "failed", state: "failed" });
    unwrap(await sim.createCollection({ reference: "pay_2", amount: birr(5n), description: "", expiresAt: START + 10 }));
    now = START + 10;
    expect(await confirmCollection(sim, { reference: "pay_2", amount: birr(5n) })).toEqual({ outcome: "failed", state: "expired" });
  });

  it("a different amount is a mismatch for a person to look at, whether it is less or more", async () => {
    sim.customerPays("pay_1", birr(9_999n));
    expect(await confirmCollection(sim, expected)).toEqual({ outcome: "mismatch", reason: "AMOUNT", paid: birr(9_999n), providerCharge: santim(14_999n) });

    unwrap(await sim.createCollection({ reference: "pay_2", amount: birr(100n), description: "", expiresAt: START + 1_000 }));
    sim.customerPays("pay_2", birr(101n));
    expect((await confirmCollection(sim, { reference: "pay_2", amount: birr(100n) })).outcome).toBe("mismatch");
  });

  it("a success that cannot be right is never recorded: nothing paid, or a charge larger than the payment", async () => {
    const paid: CollectionStatus = {
      reference: "pay_1",
      providerReference: "x",
      state: "succeeded",
      requested: birr(10_000n),
      paid: birr(10_000n),
      charge: birr(150n),
    };
    const nothing = { outcome: "invalid", reason: "NOTHING_PAID" };
    const tooMuch = { outcome: "invalid", reason: "CHARGE_EXCEEDS_PAYMENT" };
    expect(await confirmCollection(answering({ collection: { ...paid, paid: santim(0n) } }), expected)).toEqual(nothing);
    expect(await confirmCollection(answering({ collection: { ...paid, charge: birr(10_001n) } }), expected)).toEqual(tooMuch);
    expect(await confirmCollection(answering({ collection: { ...paid, charge: santim(-1n) } }), expected)).toEqual(tooMuch);
    expect(await confirmCollection(answering({ collection: { ...paid, charge: dollars } }), expected)).toEqual(tooMuch);
    expect((await confirmCollection(answering({ collection: { ...paid, charge: birr(10_000n) } }), expected)).outcome).toBe("funded");
  });

  it("a different currency or reference in the provider's answer is a mismatch", async () => {
    const paid: CollectionStatus = {
      reference: "pay_1",
      providerReference: "x",
      state: "succeeded",
      requested: birr(10_000n),
      paid: birr(10_000n),
      charge: birr(150n),
    };
    expect((await confirmCollection(answering({ collection: paid }), expected)).outcome).toBe("funded");
    expect(await confirmCollection(answering({ collection: { ...paid, paid: dollars } }), expected)).toMatchObject({ outcome: "mismatch", reason: "CURRENCY" });
    expect(await confirmCollection(answering({ collection: { ...paid, reference: "pay_9" } }), expected)).toMatchObject({
      outcome: "mismatch",
      reason: "REFERENCE",
    });
  });

  it("when the provider cannot be reached the answer is to try again, never a guess", async () => {
    sim.customerPays("pay_1");
    sim.faults.outages = 1;
    expect(await confirmCollection(sim, expected)).toEqual({ outcome: "retry", error: { code: "UNAVAILABLE", noAnswer: true } });
    expect((await confirmCollection(sim, expected)).outcome).toBe("funded");
    expect(await confirmCollection(sim, { reference: "unknown", amount: birr(1n) })).toEqual({ outcome: "retry", error: { code: "NOT_FOUND" } });
  });
});

describe("believing a payout or refund", () => {
  beforeEach(() => {
    sim.customerPays("pay_1");
    sim.topUp(birr(150n));
  });

  it("a payout is confirmed only when the provider says the money left", async () => {
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(9_655n), destination: seller }));
    const wanted = { reference: "po_1", amount: birr(9_655n) };
    expect(await confirmTransfer(sim, "transfer", wanted)).toEqual({ outcome: "not_yet" });
    sim.processOutgoing();
    expect(await confirmTransfer(sim, "transfer", wanted)).toEqual({
      outcome: "confirmed",
      amount: birr(9_655n),
      providerCharge: santim(0n),
      providerReference: "simout_3",
    });
  });

  it("a refund is confirmed the same way, through the refund check", async () => {
    unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(10_000n) }));
    const wanted = { reference: "rf_1", amount: birr(10_000n) };
    expect(await confirmTransfer(sim, "refund", wanted)).toEqual({ outcome: "not_yet" });
    expect(await confirmTransfer(sim, "transfer", wanted)).toEqual({ outcome: "retry", error: { code: "NOT_FOUND" } });
    sim.processOutgoing();
    expect((await confirmTransfer(sim, "refund", wanted)).outcome).toBe("confirmed");
  });

  it("a failed payout is reported with the provider's reason", async () => {
    sim.faults.transfers = "fail";
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(100n), destination: seller }));
    sim.processOutgoing();
    expect(await confirmTransfer(sim, "transfer", { reference: "po_1", amount: birr(100n) })).toEqual({
      outcome: "failed",
      reason: "the receiving bank refused it",
    });
  });

  it("anything that does not match what we sent is a mismatch, even if the provider calls it a success", async () => {
    const sent: TransferStatus = { reference: "po_1", providerReference: "x", state: "succeeded", amount: birr(100n), charge: santim(0n), failureReason: null };
    const wanted = { reference: "po_1", amount: birr(100n) };
    expect((await confirmTransfer(answering({ transfer: sent }), "transfer", wanted)).outcome).toBe("confirmed");
    expect(await confirmTransfer(answering({ transfer: { ...sent, amount: birr(101n) } }), "transfer", wanted)).toEqual({
      outcome: "mismatch",
      reason: "AMOUNT",
    });
    expect(await confirmTransfer(answering({ transfer: { ...sent, amount: dollars } }), "refund", wanted)).toEqual({ outcome: "mismatch", reason: "CURRENCY" });
    expect(await confirmTransfer(answering({ transfer: { ...sent, reference: "po_2" } }), "transfer", wanted)).toEqual({
      outcome: "mismatch",
      reason: "REFERENCE",
    });
    // The charge only matters once the transfer is made: a pending or failed answer is read as such, whatever it says.
    expect(await confirmTransfer(answering({ transfer: { ...sent, state: "pending", charge: santim(-5n) } }), "transfer", wanted)).toEqual({
      outcome: "not_yet",
    });
    expect((await confirmTransfer(answering({ transfer: { ...sent, state: "failed", charge: dollars } }), "transfer", wanted)).outcome).toBe("failed");
    // A charge below zero, or in another currency, cannot be right (independent review of #22).
    for (const charge of [santim(-5n), dollars]) {
      expect(await confirmTransfer(answering({ transfer: { ...sent, charge } }), "refund", wanted)).toEqual({ outcome: "mismatch", reason: "CHARGE" });
    }
    expect(await confirmTransfer(answering({ transfer: { ...sent, state: "failed" } }), "transfer", wanted)).toEqual({
      outcome: "failed",
      reason: "no reason given",
    });
  });

  it("when the provider cannot be reached the answer is to try again", async () => {
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(100n), destination: seller }));
    sim.faults.outages = 1;
    expect(await confirmTransfer(sim, "transfer", { reference: "po_1", amount: birr(100n) })).toEqual({
      outcome: "retry",
      error: { code: "UNAVAILABLE", noAnswer: true },
    });
  });
});
