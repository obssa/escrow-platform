import { err } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { CollectionInput } from "@escrow/payments";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { waiting } from "../platform/queue.js";
import { getDeal, requestTermsChange } from "./agreement-flow.js";
import { type PaymentView, pollOpenPayments, receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { processInbox } from "./worker.js";

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, key } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  // Start every test with nothing waiting from the test before.
  sim.takeDueCallbacks();
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.payments SET state = 'FAILED', result = NULL WHERE state IN ('CREATED', 'PENDING')");
});

const paymentRow = async (paymentId: string) => {
  const result = await db.app.query("SELECT state, result, reason, provider_reference FROM app.payments WHERE id = $1", [paymentId]);
  return result.rows[0];
};
const holdingState = async (holdingId: string): Promise<string> =>
  (await db.app.query("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).rows[0].state;
const dealState = async (dealId: string, userId: string): Promise<string> => value(await getDeal(context(), { userId }, dealId)).state;

/** Delivers every callback the simulator has ready, as the HTTP endpoint will. */
const deliverCallbacks = async (): Promise<{ accepted: boolean; stored: boolean }[]> => {
  const results = [];
  for (const callback of sim.takeDueCallbacks()) results.push(await receiveProviderCallback(context(), callback.rawBody, callback.headers));
  return results;
};

/** An agreed deal with an open payment at the provider. */
async function awaitingPayment(change: Parameters<typeof agreed>[0] = {}) {
  const deal = await agreed(change);
  const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
  return { ...deal, payment };
}

describe("asking to pay", () => {
  it("gives the buyer a payment for exactly what the terms say, and where to pay it", async () => {
    const deal = await agreed({ price: { amount: "5800000", currency: "ETB" }, feePayer: "buyer" });
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    expect(payment).toEqual({
      paymentId: payment.paymentId,
      state: "PENDING",
      amount: { amount: "5900050", currency: "ETB" },
      checkoutUrl: expect.stringContaining("https://pay.simulator.invalid/"),
      expiresAt: START + 48 * HOUR,
    } satisfies PaymentView);
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "PENDING", result: null, provider_reference: expect.stringContaining("simcol_") });
    expect(value(await sim.verifyCollection(payment.paymentId)).requested).toEqual({ amount: 5_900_050n, currency: "ETB" });
  });

  it("asking again continues the same payment and never opens a second one", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    const again = value(await startPayment(context(), { userId: buyer }, deal.id));
    expect(again).toEqual(payment);
    const copies = await Promise.all([1, 2, 3].map(() => startPayment(context(), { userId: buyer }, deal.id)));
    expect(copies.map((copy) => value(copy).paymentId)).toEqual([payment.paymentId, payment.paymentId, payment.paymentId]);
    const rows = await db.app.query("SELECT count(*)::int AS n FROM app.payments WHERE deal_id = $1", [deal.id]);
    expect(rows.rows[0].n).toBe(1);
  });

  it("is only for the buyer, only for an agreed deal, and only inside the funding window", async () => {
    const { deal, buyer, seller } = await agreed();
    expect(failure(await startPayment(context(), { userId: seller }, deal.id))).toEqual({ code: "ONLY_THE_BUYER_PAYS" });
    expect(failure(await startPayment(context(), { userId: kit.person() }, deal.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await startPayment(context(), { userId: buyer }, "nope"))).toEqual({ code: "NOT_FOUND" });

    clock.now = START + 48 * HOUR + 1;
    expect(failure(await startPayment(context(), { userId: buyer }, deal.id))).toEqual({ code: "FUNDING_WINDOW_CLOSED" });
    clock.now = START;

    const notAgreed = await kit.proposed();
    expect(failure(await startPayment(context(), { userId: notAgreed.buyer }, notAgreed.deal.id))).toEqual({ code: "WRONG_STATE", state: "PROPOSED" });

    await db.owner.query("UPDATE app.holdings SET state = 'CLOSED' WHERE deal_id = $1", [deal.id]);
    expect(failure(await startPayment(context(), { userId: buyer }, deal.id))).toEqual({ code: "WRONG_STATE", state: "AGREED" });
  });

  it("loses nothing when the provider does not answer: asking again continues", async () => {
    const { deal, buyer } = await agreed();
    sim.faults.outages = 1;
    expect(failure(await startPayment(context(), { userId: buyer }, deal.id))).toEqual({ code: "PROVIDER_UNAVAILABLE" });
    const created = await db.app.query("SELECT id, state FROM app.payments WHERE deal_id = $1", [deal.id]);
    expect(created.rows).toMatchObject([{ state: "CREATED" }]);

    // The buyer cannot have paid a payment the provider never heard of, so the poll just waits.
    expect(await settlePayment(context(), created.rows[0].id)).toBe("not_yet");

    const opened = value(await startPayment(context(), { userId: buyer }, deal.id));
    expect(opened).toMatchObject({ paymentId: created.rows[0].id, state: "PENDING" });
  });

  it("asks the provider to send the buyer back to this deal after paying at its checkout", async () => {
    const { deal, buyer } = await agreed();
    const asked: CollectionInput[] = [];
    const recording = kit.providerLike({
      createCollection: (input) => {
        asked.push(input);
        return kit.sim.createCollection(input);
      },
    });
    value(await startPayment(context({ provider: recording }), { userId: buyer }, deal.id));
    expect(asked.map((input) => input.returnPath)).toEqual([`/deals/${deal.id}`]);
  });

  it("reports a refusal by the provider", async () => {
    const { deal, buyer } = await agreed();
    const refusing = kit.providerLike({
      createCollection: () => Promise.resolve(err({ code: "REJECTED", reason: "merchant suspended" })),
    });
    expect(failure(await startPayment(context({ provider: refusing }), { userId: buyer }, deal.id))).toEqual({ code: "PROVIDER_REFUSED", reason: "REJECTED" });
  });

  it("a change of terms is refused while a payment is open", async () => {
    const { deal, buyer } = await awaitingPayment();
    const change = await requestTermsChange(
      context(),
      { userId: buyer },
      { idempotencyKey: key(), dealId: deal.id, terms: terms({ inspectionHours: 48 }), reason: "x" },
    );
    expect(failure(change)).toEqual({ code: "WRONG_STATE", state: "AGREED" });
    expect(await holdingState(deal.holding?.id ?? "")).toBe("UNFUNDED");
  });
});

describe("the money arrives", () => {
  it("the deal becomes active only after the provider itself confirms the exact amount", async () => {
    const { deal, buyer, holdingId, payment } = await awaitingPayment({ price: { amount: "1000000", currency: "ETB" } });
    const before = await balanceOf(db.app, accounts.providerBalance("sim"));

    // Nothing has been paid: asking the provider changes nothing.
    expect(await settlePayment(context(), payment.paymentId)).toBe("not_yet");
    expect(await dealState(deal.id, buyer)).toBe("AGREED");

    sim.customerPays(payment.paymentId);
    expect(await deliverCallbacks()).toEqual([{ accepted: true, stored: true }]);
    // Stored, not yet handled: still not active.
    expect(await dealState(deal.id, buyer)).toBe("AGREED");

    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await dealState(deal.id, buyer)).toBe("ACTIVE");
    expect(await holdingState(holdingId)).toBe("FUNDED");
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "SUCCEEDED", result: "funded", reason: null });

    // The ledger: 10,000.00 held for the deal; 9,850.00 arrived; 150.00 was the provider's charge.
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(1_000_000n);
    expect((await balanceOf(db.app, accounts.providerBalance("sim"))) - before).toBe(985_000n);
    expect((await checkLedger(db.app)).ok).toBe(true);
    const events = await db.app.query("SELECT event, from_state, to_state, actor FROM app.deal_events WHERE deal_id = $1 AND event = 'funded'", [deal.id]);
    expect(events.rows).toEqual([{ event: "funded", from_state: "AGREED", to_state: "ACTIVE", actor: "system" }]);
  });

  it("a deal with more than one holding becomes active only when all of them are funded", async () => {
    const { deal, buyer, holdingId, payment } = await awaitingPayment();
    // A second part of the same deal that has not been paid, as a staged deal will have.
    await db.owner.query(
      `INSERT INTO app.holdings (deal_id, state, terms_version, currency, amount, seller_receives, fee, vat, created_at, updated_at)
       SELECT deal_id, 'UNFUNDED', terms_version, currency, amount, seller_receives, fee, vat, created_at, updated_at FROM app.holdings WHERE id = $1`,
      [holdingId],
    );
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    expect(await holdingState(holdingId)).toBe("FUNDED");
    expect(await dealState(deal.id, buyer)).toBe("AGREED");
  });

  it("a forged callback is dropped and changes nothing", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    const forged = sim.forgeCallback("collection", payment.paymentId);
    expect(await receiveProviderCallback(context(), forged.rawBody, forged.headers)).toEqual({ accepted: false, stored: false });
    expect(await waiting(db.app, "inbox")).toBe(0);
    expect(await dealState(deal.id, buyer)).toBe("AGREED");
  });

  it("even a genuine callback cannot fund a deal the provider says is unpaid", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    // Signed with the real secret, as if the secret had leaked, but the customer never paid.
    const early = sim.forgeCallback("collection", payment.paymentId, "kit-secret");
    expect(await receiveProviderCallback(context(), early.rawBody, early.headers)).toEqual({ accepted: true, stored: true });
    expect(await processInbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await dealState(deal.id, buyer)).toBe("AGREED");
    const stored = await db.app.query("SELECT last_error FROM app.inbox WHERE reference = $1", [payment.paymentId]);
    expect(stored.rows).toEqual([{ last_error: "NOT_YET" }]);
  });

  it("the same callback three times is stored once and the money is recorded once", async () => {
    const { holdingId, payment } = await awaitingPayment();
    sim.faults.callback = "duplicate";
    sim.customerPays(payment.paymentId);
    expect((await deliverCallbacks()).map((r) => r.stored)).toEqual([true, false, false]);
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });

  it("a lost callback does not lose the payment: the poll finds it", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    sim.faults.callback = "lost";
    sim.customerPays(payment.paymentId);
    expect(await deliverCallbacks()).toEqual([]);
    expect(await dealState(deal.id, buyer)).toBe("AGREED");

    const tally = await pollOpenPayments(context(), 100);
    expect(tally.funded).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("ACTIVE");
    expect((await pollOpenPayments(context(), 100)).funded).toBe(0);
  });

  it("a late callback changes nothing if the poll already found the payment", async () => {
    const { holdingId, payment } = await awaitingPayment();
    sim.faults.callback = "late";
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    clock.now += 60_000;
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await settlePayment(context(), payment.paymentId)).toBe("already_settled");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });

  it("ten workers settling the same payment at the same moment record it once", async () => {
    const { deal, holdingId, payment } = await awaitingPayment();
    sim.customerPays(payment.paymentId);
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => settlePayment(context(), payment.paymentId)));
    expect(outcomes.filter((o) => o === "funded")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_settled")).toHaveLength(9);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
    const events = await db.app.query("SELECT count(*)::int AS n FROM app.deal_events WHERE deal_id = $1 AND event = 'funded'", [deal.id]);
    expect(events.rows[0].n).toBe(1);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("when the provider cannot be reached the callback waits and is handled on the next pass", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    sim.customerPays(payment.paymentId);
    await deliverCallbacks();
    sim.faults.outages = 1;
    expect(await processInbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await dealState(deal.id, buyer)).toBe("AGREED");
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await dealState(deal.id, buyer)).toBe("ACTIVE");
  });

  it("a payment whose opening answer was lost is still found when the customer pays it", async () => {
    const { deal, buyer } = await agreed();
    sim.faults.outages = 1;
    sim.faults.outageAfterEffect = true;
    expect(failure(await startPayment(context(), { userId: buyer }, deal.id))).toEqual({ code: "PROVIDER_UNAVAILABLE" });
    const created = await db.app.query("SELECT id FROM app.payments WHERE deal_id = $1 AND state = 'CREATED'", [deal.id]);
    sim.customerPays(created.rows[0].id);
    expect(await settlePayment(context(), created.rows[0].id)).toBe("funded");
    expect(await dealState(deal.id, buyer)).toBe("ACTIVE");
  });
});

describe("money that cannot be used", () => {
  it("a wrong amount never funds the deal: it is recorded as owed back and a person is told", async () => {
    const { deal, buyer, holdingId, payment } = await awaitingPayment();
    sim.customerPays(payment.paymentId, { amount: 99_900n, currency: "ETB" });
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });

    expect(await dealState(deal.id, buyer)).toBe("AGREED");
    expect(await holdingState(holdingId)).toBe("UNFUNDED");
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "SUCCEEDED", result: "unmatched", reason: "AMOUNT_MISMATCH" });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(99_900n);
    const told = await db.app.query("SELECT payload FROM app.outbox WHERE topic = 'payment.unmatched' AND payload ->> 'paymentId' = $1", [payment.paymentId]);
    expect(told.rows).toEqual([{ payload: { paymentId: payment.paymentId, dealId: deal.id, reason: "AMOUNT_MISMATCH" } }]);
    expect((await checkLedger(db.app)).ok).toBe(true);

    // The buyer can try again with a new payment for the right amount.
    const second = value(await startPayment(context(), { userId: buyer }, deal.id));
    expect(second.paymentId).not.toBe(payment.paymentId);
    sim.customerPays(second.paymentId);
    expect(await settlePayment(context(), second.paymentId)).toBe("funded");
    expect(await dealState(deal.id, buyer)).toBe("ACTIVE");
  });

  it("the right amount for a deal that is no longer waiting is also owed back", async () => {
    const { deal, holdingId, payment } = await awaitingPayment();
    await db.owner.query("UPDATE app.deals SET state = 'EXPIRED' WHERE id = $1", [deal.id]);
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "SUCCEEDED", result: "unmatched", reason: "DEAL_NOT_WAITING_FOR_MONEY" });
    expect(await holdingState(holdingId)).toBe("UNFUNDED");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
  });

  it("a payment the customer gave up on is failed, and the buyer can start another", async () => {
    const { deal, buyer, payment } = await awaitingPayment();
    sim.customerFails(payment.paymentId);
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "FAILED", result: null });
    expect(await dealState(deal.id, buyer)).toBe("AGREED");
    expect(value(await startPayment(context(), { userId: buyer }, deal.id)).paymentId).not.toBe(payment.paymentId);
  });

  it("a payment that ran out of time at the provider is expired", async () => {
    const { payment } = await awaitingPayment();
    clock.now = START + 48 * HOUR;
    expect(await settlePayment(context(), payment.paymentId)).toBe("failed");
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "EXPIRED" });
  });

  it("a payment that failed before we finished opening it is failed too", async () => {
    const { deal, buyer } = await agreed();
    sim.faults.outages = 1;
    sim.faults.outageAfterEffect = true;
    await startPayment(context(), { userId: buyer }, deal.id);
    const created = await db.app.query("SELECT id FROM app.payments WHERE deal_id = $1 AND state = 'CREATED'", [deal.id]);
    sim.customerFails(created.rows[0].id);
    expect(await settlePayment(context(), created.rows[0].id)).toBe("failed");
    expect(await paymentRow(created.rows[0].id)).toMatchObject({ state: "FAILED" });
  });
});

describe("things that are not payments we know", () => {
  it("a callback for an unknown reference is put aside and nothing happens", async () => {
    for (const reference of ["not-a-payment", "019ad000-0000-7000-8000-000000000000"]) {
      const stray = sim.forgeCallback("collection", reference, "kit-secret");
      expect(await receiveProviderCallback(context(), stray.rawBody, stray.headers)).toEqual({ accepted: true, stored: true });
    }
    expect(await processInbox(context(), pass)).toEqual({ handled: 2, deferred: 0, failed: 0 });
    expect(await settlePayment(context(), "not-a-payment")).toBe("unknown");
  });

  it("a callback about a refund we do not know is put aside and nothing happens", async () => {
    const stray = sim.forgeCallback("refund", "rf_1", "kit-secret");
    await receiveProviderCallback(context(), stray.rawBody, stray.headers);
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
  });

  it("a test payment is invisible to live mode", async () => {
    const { payment } = await awaitingPayment();
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context({ mode: "live" }), payment.paymentId)).toBe("unknown");
    expect((await pollOpenPayments(context({ mode: "live" }), 100)).funded).toBe(0);
    expect(await paymentRow(payment.paymentId)).toMatchObject({ state: "PENDING" });
  });
});
