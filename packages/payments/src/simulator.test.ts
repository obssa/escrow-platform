import { type Currency, MAX_AMOUNT, type Money, unwrap } from "@escrow/domain";
import { beforeEach, describe, expect, it } from "vitest";
import type { Destination } from "./provider.js";
import { sign, signatureMatches } from "./signature.js";
import { inTransferHours, SIGNATURE_HEADER, Simulator } from "./simulator.js";

const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });
const birr = (amount: bigint): Money => santim(amount * 100n);
const foreign: Money = { amount: 500n, currency: "USD" as Currency };
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const SECRET = "test-secret";
const DAY_1 = Date.UTC(2026, 10, 29, 9, 0, 0);
const seller: Destination = { kind: "bank", institution: "cbe", accountNumber: "1000123", accountName: "Abebe Kebede" };

let now = DAY_1;
let sim: Simulator;

beforeEach(() => {
  now = DAY_1;
  sim = new Simulator({ secret: SECRET, now: () => now, accountNames: { "1000123": "ABEBE KEBEDE" } });
});

const open = async (reference = "pay_1", amount = birr(10_000n)) =>
  unwrap(await sim.createCollection({ reference, amount, description: "Phone", expiresAt: DAY_1 + 3_600_000 }));
const balance = async (): Promise<bigint> => unwrap(await sim.getBalance()).available.amount;

describe("signatures", () => {
  it("accepts only the signature of exactly these bytes", () => {
    const body = bytes('{"a":1}');
    const good = sign(SECRET, body);
    expect(good).toMatch(/^[0-9a-f]{64}$/);
    expect(signatureMatches(SECRET, body, good)).toBe(true);
    expect(signatureMatches(SECRET, bytes('{"a": 1}'), good)).toBe(false);
    expect(signatureMatches("other", body, good)).toBe(false);
    expect(signatureMatches(SECRET, body, undefined)).toBe(false);
    expect(signatureMatches(SECRET, body, "")).toBe(false);
    expect(signatureMatches(SECRET, body, good.toUpperCase())).toBe(false);
    expect(signatureMatches(SECRET, body, `${good}00`)).toBe(false);
  });
});

describe("collecting a payment", () => {
  it("opens a payment that waits for the customer", async () => {
    const session = await open();
    expect(session).toEqual({
      reference: "pay_1",
      providerReference: "simcol_1",
      checkoutUrl: "https://pay.simulator.invalid/simcol_1",
      expiresAt: DAY_1 + 3_600_000,
    });
    expect(unwrap(await sim.verifyCollection("pay_1"))).toEqual({
      reference: "pay_1",
      providerReference: "simcol_1",
      state: "pending",
      requested: birr(10_000n),
      paid: santim(0n),
      charge: santim(0n),
    });
    expect(sim.code).toBe("sim");
  });

  it("opening the same reference again returns the same payment, and a different amount is refused", async () => {
    const first = await open();
    expect(await open()).toEqual(first);
    const other = await sim.createCollection({ reference: "pay_1", amount: birr(9_000n), description: "Phone", expiresAt: DAY_1 + 1 });
    expect(other).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
  });

  it("when the customer pays, the provider keeps its charge and the rest reaches our balance", async () => {
    await open();
    expect(sim.customerPays("pay_1")).toEqual({ ok: true, value: "succeeded" });
    const status = unwrap(await sim.verifyCollection("pay_1"));
    expect(status.state).toBe("succeeded");
    expect(status.paid).toEqual(birr(10_000n));
    expect(status.charge).toEqual(birr(150n));
    expect(await balance()).toBe(985_000n);
  });

  it("uses the charge and the code it is given", async () => {
    const other = new Simulator({ secret: SECRET, now: () => now, code: "bank-x", collectionChargeBps: 0n, transferCharge: birr(5n) });
    unwrap(await other.createCollection({ reference: "p", amount: birr(100n), description: "", expiresAt: DAY_1 + 1_000 }));
    other.customerPays("p");
    expect(other.code).toBe("bank-x");
    expect(unwrap(await other.getBalance()).available).toEqual(birr(100n));
    const sent = unwrap(await other.createTransfer({ reference: "po", amount: birr(50n), destination: seller }));
    expect(sent.charge).toEqual(birr(5n));
    expect(unwrap(await other.getBalance()).available).toEqual(birr(45n));
    expect(await other.resolveAccountName(seller)).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("a customer can pay only once, only in the right currency, and only an open payment", async () => {
    await open();
    expect(sim.customerPays("pay_1", foreign)).toEqual({ ok: false, error: { code: "REJECTED", reason: "wrong currency" } });
    sim.customerPays("pay_1");
    expect(sim.customerPays("pay_1")).toEqual({ ok: false, error: { code: "REJECTED", reason: "the payment is succeeded" } });
    expect(sim.customerFails("pay_1")).toEqual({ ok: false, error: { code: "REJECTED", reason: "the payment is succeeded" } });
    expect(sim.customerPays("nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(sim.customerFails("nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await sim.verifyCollection("nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await balance()).toBe(985_000n);
  });

  it("a payment the customer gives up on is failed, and nothing arrives", async () => {
    await open();
    expect(sim.customerFails("pay_1")).toEqual({ ok: true, value: "failed" });
    expect(unwrap(await sim.verifyCollection("pay_1")).state).toBe("failed");
    expect(await balance()).toBe(0n);
  });

  it("a payment expires at its time, and cannot be paid after that", async () => {
    await open();
    now = DAY_1 + 3_600_000;
    expect(unwrap(await sim.verifyCollection("pay_1")).state).toBe("expired");
    expect(sim.customerPays("pay_1")).toEqual({ ok: false, error: { code: "REJECTED", reason: "the payment is expired" } });

    await open("pay_2");
    now += 3_600_000;
    expect(sim.customerPays("pay_2")).toEqual({ ok: false, error: { code: "REJECTED", reason: "the payment is expired" } });
  });
});

describe("callbacks", () => {
  it("sends one signed callback that says only which reference to look at", async () => {
    await open();
    sim.customerPays("pay_1");
    const [callback, ...rest] = sim.takeDueCallbacks();
    expect(rest).toEqual([]);
    if (callback === undefined) throw new Error("no callback");
    expect(JSON.parse(new TextDecoder().decode(callback.rawBody))).toEqual({ event_id: "simevt_2", kind: "collection", reference: "pay_1" });
    expect(sim.parseCallback(callback.rawBody, callback.headers)).toEqual({ ok: true, value: { eventId: "simevt_2", kind: "collection", reference: "pay_1" } });
    expect(sim.takeDueCallbacks()).toEqual([]);
  });

  it("refuses a callback that is forged, altered or unsigned", async () => {
    await open();
    sim.customerPays("pay_1");
    const [genuine] = sim.takeDueCallbacks();
    if (genuine === undefined) throw new Error("no callback");
    const bad = { ok: false, error: { code: "BAD_SIGNATURE" } };

    const forged = sim.forgeCallback("collection", "pay_1");
    expect(sim.parseCallback(forged.rawBody, forged.headers)).toEqual(bad);
    const guessedWell = sim.forgeCallback("collection", "pay_1", SECRET);
    expect(sim.parseCallback(guessedWell.rawBody, guessedWell.headers).ok).toBe(true);

    const altered = bytes(new TextDecoder().decode(genuine.rawBody).replace("pay_1", "pay_2"));
    expect(sim.parseCallback(altered, genuine.headers)).toEqual(bad);
    expect(sim.parseCallback(genuine.rawBody, {})).toEqual(bad);
    // The same content with different spacing is different bytes, so it is refused.
    expect(sim.parseCallback(bytes(`${new TextDecoder().decode(genuine.rawBody)} `), genuine.headers)).toEqual(bad);
  });

  it("refuses a correctly signed callback it cannot read", () => {
    const signed = (body: Uint8Array) => sim.parseCallback(body, { [SIGNATURE_HEADER]: sign(SECRET, body) });
    const malformed = { ok: false, error: { code: "MALFORMED" } };
    expect(signed(bytes("not json"))).toEqual(malformed);
    expect(signed(bytes("null"))).toEqual(malformed);
    expect(signed(new Uint8Array([0xff, 0xfe, 0xfd]))).toEqual(malformed);
    expect(signed(bytes('{"event_id":"e","kind":"collection"}'))).toEqual(malformed);
    expect(signed(bytes('{"event_id":7,"kind":"collection","reference":"r"}'))).toEqual(malformed);
    expect(signed(bytes('{"event_id":"e","kind":"gift","reference":"r"}'))).toEqual(malformed);
    expect(signed(bytes('{"event_id":"e","kind":"refund","reference":"r"}'))).toEqual({ ok: true, value: { eventId: "e", kind: "refund", reference: "r" } });
  });

  it("fault: a late callback arrives only after its delay", async () => {
    sim.faults.callback = "late";
    sim.faults.lateByMs = 5_000;
    await open();
    sim.customerPays("pay_1");
    expect(sim.takeDueCallbacks()).toEqual([]);
    expect(sim.pendingCallbacks).toBe(1);
    now += 4_999;
    expect(sim.takeDueCallbacks()).toEqual([]);
    now += 1;
    expect(sim.takeDueCallbacks()).toHaveLength(1);
    expect(sim.pendingCallbacks).toBe(0);
  });

  it("fault: a duplicate callback arrives three times with the same event id", async () => {
    sim.faults.callback = "duplicate";
    await open();
    sim.customerPays("pay_1");
    const ids = sim.takeDueCallbacks().map((c) => unwrap(sim.parseCallback(c.rawBody, c.headers)).eventId);
    expect(ids).toEqual(["simevt_2", "simevt_2", "simevt_2"]);
  });

  it("fault: a lost callback never arrives, but the provider still knows the payment", async () => {
    sim.faults.callback = "lost";
    await open();
    sim.customerPays("pay_1");
    now += 86_400_000;
    expect(sim.takeDueCallbacks()).toEqual([]);
    expect(unwrap(await sim.verifyCollection("pay_1")).state).toBe("succeeded");
  });

  it("hands over callbacks oldest first", async () => {
    await open("pay_a");
    await open("pay_b");
    sim.faults.callback = "late";
    sim.customerPays("pay_a");
    sim.faults.callback = "normal";
    sim.customerFails("pay_b");
    now += 60_000;
    const order = sim.takeDueCallbacks().map((c) => unwrap(sim.parseCallback(c.rawBody, c.headers)).reference);
    expect(order).toEqual(["pay_b", "pay_a"]);
  });
});

describe("paying out and refunding", () => {
  beforeEach(async () => {
    await open();
    sim.customerPays("pay_1");
    sim.takeDueCallbacks();
  });

  it("a payout leaves the balance at once and is confirmed when the provider processes it", async () => {
    const sent = unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(9_655n), destination: seller }));
    expect(sent).toEqual({ reference: "po_1", providerReference: "simout_3", state: "pending", amount: birr(9_655n), charge: santim(0n), failureReason: null });
    expect(await balance()).toBe(19_500n);
    expect(sim.processOutgoing()).toBe(1);
    expect(unwrap(await sim.verifyTransfer("po_1")).state).toBe("succeeded");
    expect(sim.processOutgoing()).toBe(0);
    const [callback] = sim.takeDueCallbacks();
    if (callback === undefined) throw new Error("no callback");
    expect(unwrap(sim.parseCallback(callback.rawBody, callback.headers))).toMatchObject({ kind: "transfer", reference: "po_1" });
  });

  it("the same payout reference sent twice pays once", async () => {
    const first = unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(1_000n), destination: seller }));
    const again = unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(1_000n), destination: seller }));
    expect(again).toEqual(first);
    expect(await balance()).toBe(885_000n);
    expect(await sim.createTransfer({ reference: "po_1", amount: birr(2_000n), destination: seller })).toEqual({
      ok: false,
      error: { code: "REFERENCE_REUSED" },
    });
    expect(await sim.createRefund({ reference: "po_1", collectionReference: "pay_1", amount: birr(1_000n) })).toEqual({
      ok: false,
      error: { code: "REFERENCE_REUSED" },
    });
  });

  it("refuses a payout larger than the balance, or one it cannot add up", async () => {
    expect(await sim.createTransfer({ reference: "po_big", amount: birr(9_851n), destination: seller })).toEqual({
      ok: false,
      error: { code: "INSUFFICIENT_BALANCE" },
    });
    expect(await sim.createTransfer({ reference: "po_usd", amount: foreign, destination: seller })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "the amount is not valid" },
    });
    const charging = new Simulator({ secret: SECRET, now: () => now, transferCharge: santim(MAX_AMOUNT) });
    expect(await charging.createTransfer({ reference: "po", amount: santim(1n), destination: seller })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "the amount is not valid" },
    });
    expect(await sim.verifyTransfer("po_big")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await balance()).toBe(985_000n);
  });

  it("fault: a failed payout puts the money back", async () => {
    sim.faults.transfers = "fail";
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(9_000n), destination: seller }));
    expect(await balance()).toBe(85_000n);
    sim.processOutgoing();
    expect(unwrap(await sim.verifyTransfer("po_1"))).toMatchObject({ state: "failed", failureReason: "the receiving bank refused it" });
    expect(await balance()).toBe(985_000n);
  });

  it("fault: a payout can stay pending for as long as the test wants", async () => {
    sim.faults.transfers = "stay_pending";
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(9_000n), destination: seller }));
    expect(sim.processOutgoing()).toBe(0);
    expect(unwrap(await sim.verifyTransfer("po_1")).state).toBe("pending");
    sim.faults.transfers = "succeed";
    expect(sim.processOutgoing()).toBe(1);
  });

  it("a refund comes out of our balance, and the provider does not give its charge back", async () => {
    const refund = unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(9_850n) }));
    expect(refund.charge).toEqual(santim(0n));
    expect(await balance()).toBe(0n);
    // The customer paid 10,000.00 but only 9,850.00 reached us: refunding all of it needs our own money.
    expect(await sim.createRefund({ reference: "rf_2", collectionReference: "pay_1", amount: birr(150n) })).toEqual({
      ok: false,
      error: { code: "INSUFFICIENT_BALANCE" },
    });
    sim.topUp(birr(150n));
    unwrap(await sim.createRefund({ reference: "rf_2", collectionReference: "pay_1", amount: birr(150n) }));
    sim.processOutgoing();
    expect(unwrap(await sim.verifyRefund("rf_1")).state).toBe("succeeded");
    expect(await sim.verifyRefund("po_x")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await sim.verifyTransfer("rf_1")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("refuses a refund of more than was paid, of an unpaid payment, or of an unknown one", async () => {
    sim.topUp(birr(50_000n));
    const tooMuch = { ok: false, error: { code: "REJECTED", reason: "more than was paid" } };
    expect(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(10_001n) })).toEqual(tooMuch);
    expect(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: foreign })).toEqual(tooMuch);
    unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(6_000n) }));
    expect(await sim.createRefund({ reference: "rf_2", collectionReference: "pay_1", amount: birr(4_001n) })).toEqual(tooMuch);
    // Asking again for a refund already started returns it, even though the payment is now partly refunded.
    expect(unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(6_000n) })).state).toBe("pending");

    await open("pay_2");
    expect(await sim.createRefund({ reference: "rf_3", collectionReference: "pay_2", amount: birr(1n) })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "the payment was not completed" },
    });
    expect(await sim.createRefund({ reference: "rf_4", collectionReference: "nope", amount: birr(1n) })).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("fault: a failed refund puts the money back and the payment can be refunded again", async () => {
    sim.topUp(birr(150n));
    sim.faults.transfers = "fail";
    unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(10_000n) }));
    sim.processOutgoing();
    expect(unwrap(await sim.verifyRefund("rf_1")).state).toBe("failed");
    expect(await balance()).toBe(1_000_000n);
    sim.faults.transfers = "succeed";
    unwrap(await sim.createRefund({ reference: "rf_2", collectionReference: "pay_1", amount: birr(10_000n) }));
    expect(sim.processOutgoing()).toBe(1);
    expect(await balance()).toBe(0n);
  });
});

describe("outages, reports and the name check", () => {
  it("fault: during an outage nothing happens and the caller is told to ask again", async () => {
    sim.faults.outages = 2;
    const input = { reference: "pay_1", amount: birr(100n), description: "", expiresAt: DAY_1 + 1_000 };
    expect(await sim.createCollection(input)).toEqual({ ok: false, error: { code: "UNAVAILABLE", noAnswer: true } });
    expect(await sim.verifyCollection("pay_1")).toEqual({ ok: false, error: { code: "UNAVAILABLE", noAnswer: true } });
    expect(await sim.verifyCollection("pay_1")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(sim.faults.outages).toBe(0);
  });

  it("fault: the answer is lost but the payout was made, and asking again does not pay twice", async () => {
    sim.topUp(birr(1_000n));
    sim.faults.outages = 1;
    sim.faults.outageAfterEffect = true;
    const input = { reference: "po_1", amount: birr(400n), destination: seller };
    expect(await sim.createTransfer(input)).toEqual({ ok: false, error: { code: "UNAVAILABLE", noAnswer: true } });
    expect(await balance()).toBe(60_000n);
    expect(unwrap(await sim.createTransfer(input)).state).toBe("pending");
    expect(await balance()).toBe(60_000n);
  });

  it("reports each completed movement on the day it happened", async () => {
    await open();
    sim.customerPays("pay_1");
    unwrap(await sim.createTransfer({ reference: "po_1", amount: birr(5_000n), destination: seller }));
    now += 86_400_000;
    sim.processOutgoing();
    unwrap(await sim.createRefund({ reference: "rf_1", collectionReference: "pay_1", amount: birr(100n) }));
    sim.processOutgoing();

    expect(unwrap(await sim.fetchSettlementReport("2026-11-29"))).toEqual([
      { kind: "collection", reference: "pay_1", providerReference: "simcol_1", amount: birr(10_000n), charge: birr(150n), at: DAY_1 },
    ]);
    const nextDay = unwrap(await sim.fetchSettlementReport("2026-11-30"));
    expect(nextDay.map((line) => [line.kind, line.reference, line.amount.amount])).toEqual([
      ["transfer", "po_1", 500_000n],
      ["refund", "rf_1", 10_000n],
    ]);
    expect(unwrap(await sim.fetchSettlementReport("2026-12-01"))).toEqual([]);
  });

  it("gives the name the bank holds for an account, when it knows it", async () => {
    expect(await sim.resolveAccountName(seller)).toEqual({ ok: true, value: "ABEBE KEBEDE" });
    expect(await sim.resolveAccountName({ ...seller, accountNumber: "999" })).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });
});

describe("as strict as Chapa (security audit, Dec 2026, M0)", () => {
  // Monday 30 Nov 2026, 12:00 in Addis Ababa: inside Chapa's transfer hours (claim C6).
  const MONDAY_NOON = Date.UTC(2026, 10, 30, 9, 0, 0);
  const chapaBank: Destination = { ...seller, institution: "128" };
  let strict: Simulator;
  beforeEach(() => {
    now = MONDAY_NOON;
    strict = new Simulator({ secret: SECRET, now: () => now, behaves: "like_chapa" });
  });
  const paid = async (reference = "pay_1", amount = birr(10_000n)) => {
    unwrap(await strict.createCollection({ reference, amount, description: "Phone", expiresAt: now + 3_600_000 }));
    strict.customerPays(reference);
    strict.takeDueCallbacks();
  };
  const kinds = () =>
    strict.takeDueCallbacks().map((c) => {
      const body = JSON.parse(new TextDecoder().decode(c.rawBody)) as { kind: string; reference: string };
      return `${body.kind}:${body.reference}`;
    });

  it("refuses a payment's reference used before, even for the same amount (claim C2), where the kind one answers again", async () => {
    expect(strict.behaves).toBe("like_chapa");
    const input = { reference: "pay_1", amount: birr(10n), description: "Phone", expiresAt: now + 3_600_000 };
    expect((await strict.createCollection(input)).ok).toBe(true);
    expect(await strict.createCollection(input)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    expect((await sim.createCollection(input)).ok).toBe(true);
    expect((await sim.createCollection(input)).ok).toBe(true);
    // A lost answer to opening it cannot be had again by asking again.
    Object.assign(strict.faults, { outages: 1, outageAfterEffect: true });
    const lost = { ...input, reference: "pay_2" };
    expect(await strict.createCollection(lost)).toEqual({ ok: false, error: { code: "UNAVAILABLE", noAnswer: true } });
    expect(await strict.createCollection(lost)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
  });

  it("never expires a checkout: it can be paid after we stopped waiting, where the kind one refuses", async () => {
    const input = { reference: "pay_1", amount: birr(10n), description: "Phone", expiresAt: now + 60_000 };
    const session = unwrap(await strict.createCollection(input));
    unwrap(await sim.createCollection(input));
    now += 3_600_000;
    expect(unwrap(await strict.verifyCollection("pay_1")).state).toBe("pending");
    expect(unwrap(await sim.verifyCollection("pay_1")).state).toBe("expired");
    // Paid with only the address, as a customer would.
    expect(strict.customerPaysAt(session.checkoutUrl)).toEqual({ ok: true, value: "succeeded" });
    expect(strict.customerPaysAt("https://pay.simulator.invalid/nothing")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("refuses a payout's reference used before (claim C5), and never says a payout or refund is not found (claim C7)", async () => {
    await paid();
    const payout = { reference: "out_1", amount: birr(100n), destination: chapaBank };
    expect(unwrap(await strict.createTransfer(payout)).state).toBe("pending");
    expect(await strict.createTransfer(payout)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    expect(await strict.verifyTransfer("never-sent")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await strict.verifyRefund("never-sent")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await sim.verifyTransfer("never-sent")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    // A bank by name is refused before anything is sent, as the adapter does.
    expect(await strict.createTransfer({ ...payout, reference: "out_2", destination: seller })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "BANK_CODE_UNKNOWN" },
    });
  });

  it("shows a payout or refund just made only after a while (claim C7)", async () => {
    await paid();
    strict.faults.visibleAfterMs = 10 * 60_000;
    unwrap(await strict.createTransfer({ reference: "out_1", amount: birr(100n), destination: chapaBank }));
    unwrap(await strict.createRefund({ reference: "ref_1", collectionReference: "pay_1", amount: birr(100n) }));
    expect(await strict.verifyTransfer("out_1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await strict.verifyRefund("ref_1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    now += 10 * 60_000;
    expect(unwrap(await strict.verifyTransfer("out_1")).state).toBe("pending");
    expect(unwrap(await strict.verifyRefund("ref_1")).state).toBe("pending");
  });

  it("makes payouts only in Chapa's transfer hours, Monday to Saturday 08:30-16:30 in Addis Ababa (claim C6)", async () => {
    await paid();
    const send = (reference: string) => strict.createTransfer({ reference, amount: birr(1n), destination: chapaBank });
    // Sunday noon in Addis Ababa: refused as unknown, try later (as the adapter reports it).
    now = MONDAY_NOON - 24 * 3_600_000;
    expect(await send("sun")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    // Saturday 16:29 is in; 16:30 is out. Monday 08:29 is out; 08:30 is in.
    const saturday = Date.UTC(2026, 10, 28, 13, 29, 0);
    now = saturday;
    expect((await send("sat-in")).ok).toBe(true);
    now = saturday + 60_000;
    expect(await send("sat-out")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    now = Date.UTC(2026, 10, 30, 5, 29, 0);
    expect(await send("mon-early")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    now += 60_000;
    expect((await send("mon-open")).ok).toBe(true);
    expect(inTransferHours(Date.UTC(2026, 10, 30, 13, 30, 0))).toBe(false);
  });

  it("finds a refund only when the answer to sending it arrived (claim C8); one whose answer was lost stays unknown", async () => {
    await paid();
    const refund = { reference: "ref_1", collectionReference: "pay_1", amount: birr(1_000n) };
    expect(unwrap(await strict.createRefund(refund)).state).toBe("pending");
    expect(unwrap(await strict.verifyRefund("ref_1")).state).toBe("pending");
    Object.assign(strict.faults, { outages: 1, outageAfterEffect: true });
    expect((await strict.createRefund({ ...refund, reference: "ref_2" })).ok).toBe(false);
    strict.processOutgoing();
    // Made and paid, but never to be looked up.
    expect(await strict.verifyRefund("ref_2")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(unwrap(await strict.verifyRefund("ref_1")).state).toBe("succeeded");
    // A refund is told as an event of its payment (charge.refunded, claim C4).
    expect(kinds()).toEqual(["collection:pay_1", "collection:pay_1"]);
    // A refund for a payment the provider does not know is refused, as the adapter reports it.
    expect(await strict.createRefund({ ...refund, reference: "ref_3", collectionReference: "nope" })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "CHAPA_404" },
    });
  });

  it("refuses a refund sent again (claim C15), answers with the first, or in the worst case makes it again, never for more than was paid", async () => {
    await paid();
    const start = await balanceOf(strict);
    const refund = { reference: "ref_1", collectionReference: "pay_1", amount: birr(4_000n) };
    unwrap(await strict.createRefund(refund));
    expect(await strict.createRefund(refund)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    strict.faults.resentRefund = "answered_first";
    expect(unwrap(await strict.createRefund(refund)).reference).toBe("ref_1");
    expect(strict.refundsMadeAgain).toBe(0);
    strict.faults.resentRefund = "made_again";
    expect(unwrap(await strict.createRefund(refund)).reference).toBe("ref_1");
    expect(strict.refundsMadeAgain).toBe(1);
    expect(await balanceOf(strict)).toBe(start - 2n * birr(4_000n).amount);
    // Not a third time: 8,000 of 10,000 is refunded, and 4,000 more would be more than was paid.
    expect(await strict.createRefund(refund)).toEqual({ ok: false, error: { code: "REJECTED", reason: "more than was paid" } });
    // A different amount under the same reference is still a reused reference.
    expect(await strict.createRefund({ ...refund, amount: birr(5n) })).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    // The one made again is worked through, told and reported like any other.
    expect(strict.processOutgoing()).toBe(2);
    expect(kinds()).toEqual(["collection:pay_1", "collection:pay_1"]);
    const day = new Date(now).toISOString().slice(0, 10);
    expect(unwrap(await strict.fetchSettlementReport(day)).filter((line) => line.kind === "refund")).toHaveLength(2);
  });

  it("finds a refund made again whose answer arrived, when the first one's answer was lost", async () => {
    await paid();
    strict.faults.resentRefund = "made_again";
    const refund = { reference: "ref_1", collectionReference: "pay_1", amount: birr(1_000n) };
    Object.assign(strict.faults, { outages: 1, outageAfterEffect: true });
    expect((await strict.createRefund(refund)).ok).toBe(false);
    expect(await strict.verifyRefund("ref_1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    unwrap(await strict.createRefund(refund));
    // Chapa would show the one it gave an id for: one refund in the books, two made.
    expect(unwrap(await strict.verifyRefund("ref_1"))).toMatchObject({ reference: "ref_1", state: "pending" });
    expect(strict.refundsMadeAgain).toBe(1);
  });
});

describe("money that comes back after it succeeded (security audit, Dec 2026, M0)", () => {
  it("reverses a payment that succeeded: the money leaves the balance and the payment reads as failed", async () => {
    await open();
    expect(sim.reverseCollection("pay_1")).toEqual({ ok: false, error: { code: "REJECTED", reason: "the payment is pending" } });
    sim.customerPays("pay_1");
    sim.takeDueCallbacks();
    expect(await balance()).toBe(birr(10_000n).amount - birr(150n).amount);
    expect(sim.reverseCollection("pay_1")).toEqual({ ok: true, value: "failed" });
    // All 10,000 the customer paid leaves; the provider's 150 is kept, so 150 more than our balance is owed.
    expect(await balance()).toBe(0n);
    expect(sim.owed).toEqual(birr(150n));
    // Money coming in pays that off first.
    sim.topUp(birr(200n));
    expect(sim.owed).toEqual(birr(0n));
    expect(await balance()).toBe(birr(50n).amount);
    expect(unwrap(await sim.verifyCollection("pay_1")).state).toBe("failed");
    expect(sim.takeDueCallbacks()).toHaveLength(1);
    expect(sim.reverseCollection("nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("bounces a payout or refund that succeeded back into the balance", async () => {
    await open();
    sim.customerPays("pay_1");
    unwrap(await sim.createTransfer({ reference: "out_1", amount: birr(100n), destination: seller }));
    unwrap(await sim.createRefund({ reference: "ref_1", collectionReference: "pay_1", amount: birr(100n) }));
    expect(sim.bounceOutgoing("out_1")).toEqual({ ok: false, error: { code: "REJECTED", reason: "it is pending" } });
    sim.processOutgoing();
    sim.takeDueCallbacks();
    const before = await balance();
    expect(sim.bounceOutgoing("out_1")).toEqual({ ok: true, value: "failed" });
    expect(unwrap(await sim.verifyTransfer("out_1"))).toMatchObject({ state: "failed", failureReason: "returned by the receiving bank" });
    expect(sim.bounceOutgoing("ref_1")).toEqual({ ok: true, value: "failed" });
    expect(await balance()).toBe(before + 2n * birr(100n).amount);
    // The refunded part of the payment can be refunded again.
    expect((await sim.createRefund({ reference: "ref_2", collectionReference: "pay_1", amount: birr(9_850n) })).ok).toBe(true);
    expect(sim.takeDueCallbacks()).toHaveLength(2);
    expect(sim.bounceOutgoing("nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  });
});

async function balanceOf(provider: Simulator): Promise<bigint> {
  return unwrap(await provider.getBalance()).available.amount;
}
