import { err, ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { CollectionStatus, ProviderError, TransferStatus } from "@escrow/payments";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, DAY, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { publish } from "../platform/queue.js";
import { round } from "../runtime/worker-loop.js";
import { acceptTerms, confirmKeyPoint, getDeal, requestTermsChange } from "./agreement-flow.js";
import { pollOpenPayments, settlePayment, startPayment } from "./funding-flow.js";
import { acceptDelivery, markDelivered, pollSubmittedPayouts, releaseElapsedInspections, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";
import { errorCode, MAX_FAILURES, processInbox, processOutbox } from "./worker.js";

/**
 * One test for each finding of the first independent review (29 Nov 2026, docs/money-review.md).
 * Each reproduces the reviewer's scenario and shows it no longer goes wrong.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, key, agreed, active, providerLike } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.payments SET state = 'FAILED', result = NULL WHERE state IN ('CREATED', 'PENDING')");
  await db.owner.query("UPDATE app.payouts SET state = 'CONFIRMED' WHERE state = 'SUBMITTED'");
  await db.owner.query("UPDATE app.deals SET auto_release_checked_at = now() WHERE state = 'INSPECTING' AND auto_release_checked_at IS NULL");
  await setPayoutsPaused(context(), "test", false);
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const messages = async (topic: string, field: string, id: string): Promise<number> =>
  (await one("SELECT count(*)::int AS n FROM app.outbox WHERE topic = $1 AND payload ->> $2 = $3", [topic, field, id])).n;

async function awaitingPayment() {
  const deal = await agreed();
  const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
  return { ...deal, payment };
}

async function released() {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
  return { ...deal, payoutId: payout.id as string };
}

describe("finding 1: one bad item cannot hold up the others", () => {
  it("a payment of nothing is never recorded, and the payment behind it is still found", async () => {
    const bad = await awaitingPayment();
    const good = await awaitingPayment();
    sim.customerPays(bad.payment.paymentId, ETB(0n));
    sim.customerPays(good.payment.paymentId);

    const tally = await pollOpenPayments(context(), 100);
    expect(tally.anomaly).toBe(1);
    expect(tally.funded).toBe(1);
    expect(value(await getDeal(context(), { userId: good.buyer }, good.deal.id)).state).toBe("ACTIVE");

    expect(await one("SELECT state, reason FROM app.payments WHERE id = $1", [bad.payment.paymentId])).toEqual({
      state: "FAILED",
      reason: "PROVIDER_NOTHING_PAID",
    });
    expect(await messages("payment.attention", "paymentId", bad.payment.paymentId)).toBe(1);
    expect(await balanceOf(db.app, accounts.dealHeld(bad.holdingId))).toBe(0n);
    // The buyer of the bad payment can start again.
    expect(value(await startPayment(context(), { userId: bad.buyer }, bad.deal.id)).paymentId).not.toBe(bad.payment.paymentId);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("money in a currency we did not ask for is never recorded; a person is told", async () => {
    const { payment } = await awaitingPayment();
    const status: CollectionStatus = {
      reference: payment.paymentId,
      providerReference: "x",
      state: "succeeded",
      requested: ETB(100_000n),
      paid: { amount: 100_000n, currency: "USD" as "ETB" },
      charge: { amount: 0n, currency: "USD" as "ETB" },
    };
    const odd = context({ provider: providerLike({ verifyCollection: () => Promise.resolve(ok(status)) }) });
    expect(await settlePayment(odd, payment.paymentId)).toBe("anomaly");
    expect(await one("SELECT state, reason FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({ state: "FAILED", reason: "CURRENCY_MISMATCH" });
  });

  it("a payment that throws every time is counted as an error and the poll carries on", async () => {
    const stuck = await awaitingPayment();
    const fine = await awaitingPayment();
    sim.customerPays(fine.payment.paymentId);
    const errors: unknown[] = [];
    const breaking = context({
      provider: providerLike({
        verifyCollection: (reference: string) =>
          reference === stuck.payment.paymentId ? Promise.reject(new Error("broken")) : sim.verifyCollection(reference),
      }),
    });
    const tally = await pollOpenPayments(breaking, 100, (error) => errors.push(error));
    expect(tally.error).toBe(1);
    expect(tally.funded).toBe(1);
    expect(errors).toHaveLength(1);
    expect((await pollOpenPayments(breaking, 100)).error).toBe(1);
  });

  it("a callback whose handler throws is retried later, and after repeated failures is set aside for a person", async () => {
    const { payment } = await awaitingPayment();
    sim.customerPays(payment.paymentId);
    for (const callback of sim.takeDueCallbacks()) {
      const { receiveProviderCallback } = await import("./funding-flow.js");
      await receiveProviderCallback(context(), callback.rawBody, callback.headers);
    }
    const breaking = context({ provider: providerLike({ verifyCollection: () => Promise.reject(Object.assign(new Error("x"), { code: "ECONNRESET" })) }) });
    const seen: unknown[] = [];
    expect(await processInbox(breaking, { ...pass, onError: (error) => seen.push(error) })).toEqual({ handled: 0, deferred: 0, failed: 1 });
    expect(seen).toHaveLength(1);
    const row = await one("SELECT id, failures, last_error, dead_at FROM app.inbox WHERE reference = $1", [payment.paymentId]);
    expect(row).toMatchObject({ failures: 1, last_error: "ERROR_ECONNRESET", dead_at: null });

    await db.owner.query("UPDATE app.inbox SET failures = $2, available_at = now() WHERE id = $1", [row.id, MAX_FAILURES - 1]);
    expect(await processInbox(breaking, pass)).toEqual({ handled: 0, deferred: 0, failed: 1 });
    expect(await one("SELECT done_at IS NOT NULL AS done, dead_at IS NOT NULL AS dead FROM app.inbox WHERE id = $1", [row.id])).toEqual({
      done: true,
      dead: true,
    });
    expect(await messages("worker.set_aside", "rowId", row.id)).toBe(1);
  });

  it("an outbox message whose handler throws does not stop the next one", async () => {
    const first = await released();
    const second = await released();
    const breaking = context({
      provider: providerLike({
        createTransfer: (input) => (input.reference === first.payoutId ? Promise.reject(new Error("broken")) : sim.createTransfer(input)),
      }),
    });
    const outcome = await processOutbox(breaking, pass);
    expect(outcome).toEqual({ handled: 1, deferred: 0, failed: 1 });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [second.payoutId])).toEqual({ state: "SUBMITTED" });
  });

  it("gives every error a short code and never its message", () => {
    expect(errorCode(Object.assign(new Error("password=secret"), { code: "ECONNREFUSED" }))).toBe("ERROR_ECONNREFUSED");
    expect(errorCode(Object.assign(new Error("x"), { code: "not a code!" }))).toBe("ERROR_ERROR");
    expect(errorCode(new TypeError("customer Abebe"))).toBe("ERROR_TYPEERROR");
    expect(errorCode("a string")).toBe("ERROR_UNKNOWN");
    expect(errorCode(null)).toBe("ERROR_UNKNOWN");
  });

  it("a payout or a deal that throws does not stop the payout and release polls", async () => {
    const { payoutId } = await released();
    await sendPayout(context(), payoutId);
    const errors: unknown[] = [];
    const breaking = context({ provider: providerLike({ verifyTransfer: () => Promise.reject(new Error("broken")) }) });
    expect((await pollSubmittedPayouts(breaking, 100, (error) => errors.push(error))).error).toBe(1);
    expect((await pollSubmittedPayouts(breaking, 100)).error).toBe(1);

    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    clock.now = START + 25 * HOUR;
    await db.owner.query("UPDATE app.holdings SET seller_receives = seller_receives WHERE deal_id = $1", [deal.deal.id]);
    // A rule set that cannot be read makes the release check throw for every deal; each failure is counted.
    const throwing = context({ ruleSets: null as never });
    expect((await releaseElapsedInspections(throwing, 100, (error) => errors.push(error))).error).toBeGreaterThan(0);
    expect((await releaseElapsedInspections(throwing, 100)).error).toBeGreaterThan(0);
    expect(errors.length).toBeGreaterThan(1);
  });

  it("the worker names the step a failure came from", async () => {
    const { payoutId } = await released();
    await sendPayout(context(), payoutId);
    // A payment that has been paid, so the payment poll has something to ask the provider about.
    const paying = await awaitingPayment();
    sim.customerPays(paying.payment.paymentId);
    // A refund that was handed over, so the refund poll has something to ask about.
    await db.owner.query(
      `INSERT INTO app.refunds (deal_id, payment_id, source, state, provider, amount, currency, reason, created_at, updated_at)
       VALUES ($1, $2, 'unallocated', 'SUBMITTED', 'sim', 100, 'ETB', 'TEST', now(), now())`,
      [paying.deal.id, paying.payment.paymentId],
    );
    // And its callback, so the inbox has something to handle.
    const { receiveProviderCallback } = await import("./funding-flow.js");
    for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    clock.now = START + 25 * HOUR;
    await publish(db.app, "test", "payout.send", { payoutId });
    // A deal that has run out of time, so the expiry step has something to look at.
    const stale = await kit.proposed();
    await db.owner.query("UPDATE app.deals SET acceptance_deadline = to_timestamp(0) WHERE id = $1", [stale.deal.id]);
    const reject = () => Promise.reject(new Error("broken"));
    const breaking = context({
      ruleSets: null as never,
      provider: providerLike({ verifyTransfer: reject, verifyCollection: reject, createTransfer: reject, verifyRefund: reject }),
    });
    const steps: string[] = [];
    await round(breaking, { pass, onError: (step) => steps.push(step) }, true);
    expect(new Set(steps)).toEqual(new Set(["inbox", "outbox", "poll_payments", "poll_payouts", "poll_refunds", "expire_deals", "elapsed_inspections"]));
  });
});

describe("finding 2: acceptance is tied to the version the person saw", () => {
  it("a last-moment change of price cannot be accepted by someone who read the old price", async () => {
    const { deal, buyer, seller } = await kit.proposed({ price: { amount: "10000000", currency: "ETB" } });
    // The seller reads version 1 at 100,000.00. Meanwhile the buyer cuts the price to 1,000.00.
    value(
      await requestTermsChange(
        context(),
        { userId: buyer },
        { idempotencyKey: key(), dealId: deal.id, terms: terms({ price: { amount: "100000", currency: "ETB" } }), reason: "typo" },
      ),
    );

    const confirm = await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, point: "price", version: 1 });
    expect(failure(confirm)).toEqual({ code: "TERMS_CHANGED", version: 2 });
    const accept = await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 });
    expect(failure(accept)).toEqual({ code: "TERMS_CHANGED", version: 2 });
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).agreement.seller).toEqual({ confirmed: [], accepted: false });
  });

  it("a proposal whose time to accept has passed cannot be brought back by changing it", async () => {
    const { deal, buyer } = await kit.proposed();
    clock.now = START + 72 * HOUR + 1;
    const late = await requestTermsChange(
      context(),
      { userId: buyer },
      {
        idempotencyKey: key(),
        dealId: deal.id,
        terms: terms({ inspectionHours: 48, delivery: { method: "shipped", deadline: START + 30 * DAY } }),
        reason: "x",
      },
    );
    expect(failure(late)).toEqual({ code: "ACCEPTANCE_WINDOW_CLOSED" });
  });
});

describe("finding 3: test and live work never mix", () => {
  it("a live worker does not take, and so cannot lose, a test payout", async () => {
    const { payoutId } = await released();
    expect(await processOutbox(context({ mode: "live" }), pass)).toEqual({ handled: 0, deferred: 0, failed: 0 });
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
  });
});

describe("smaller findings", () => {
  it("every pause and resume is recorded with who did it", async () => {
    await setPayoutsPaused(context(), "finance_1", true);
    await setPayoutsPaused(context(), "finance_2", false);
    const events = await db.app.query("SELECT is_on, changed_by FROM app.switch_events WHERE changed_by LIKE 'finance_%' ORDER BY id");
    expect(events.rows).toEqual([
      { is_on: true, changed_by: "finance_1" },
      { is_on: false, changed_by: "finance_2" },
    ]);
  });

  it("a payout that is already being sent is not handed over again while payouts are paused", async () => {
    const { payoutId } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await setPayoutsPaused(context(), "finance_1", true);
    expect(await sendPayout(context(), payoutId)).toBe("paused");
    await setPayoutsPaused(context(), "finance_1", false);
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("a payout that someone else finished while it was being looked at is left alone", async () => {
    const { payoutId } = await released();
    // Between reading the payout and locking it, another worker or a person deals with it.
    const meddling = context({
      destinations: {
        payoutDestinationOf: async (userId) => {
          await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [payoutId]);
          return kit.destinations.get(userId) ?? null;
        },
      },
    });
    expect(await sendPayout(meddling, payoutId)).toBe("nothing_to_do");
    expect(await one("SELECT state, attempt FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "NEEDS_ATTENTION", attempt: 0 });
  });

  it("a refused resend is checked with the provider before the money is booked as unpaid", async () => {
    const { holdingId, payoutId } = await released();
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    // The provider has the transfer but answers a resend with a refusal, as some do for a repeated reference.
    const refusing = context({ provider: providerLike({ createTransfer: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })) }) });
    expect(await sendPayout(refusing, payoutId)).toBe("submitted");
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(97_700n);

    sim.faults.transfers = "succeed";
    sim.processOutgoing();
    expect(await sendPayout(refusing, payoutId)).toBe("submitted");
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
  });

  it("a refused resend that the provider cannot vouch for is asked about again, or goes to a person", async () => {
    const { payoutId } = await released();
    sim.faults.transfers = "stay_pending";
    await sendPayout(context(), payoutId);
    const silent = context({
      provider: providerLike({
        createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "x" })),
        verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" })),
      }),
    });
    expect(await sendPayout(silent, payoutId)).toBe("retry");

    const wrong: TransferStatus = { reference: payoutId, providerReference: "x", state: "pending", amount: ETB(1n), charge: ETB(0n), failureReason: null };
    const mismatched = context({
      provider: providerLike({
        createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "x" })),
        verifyTransfer: () => Promise.resolve(ok(wrong)),
      }),
    });
    expect(await sendPayout(mismatched, payoutId)).toBe("refused");
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
  });

  it("a payment closed on our side that the provider later reports as paid is recorded as owed back", async () => {
    const { payment, holdingId } = await awaitingPayment();
    sim.customerFails(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("failed");

    const paid: CollectionStatus = {
      reference: payment.paymentId,
      providerReference: "x",
      state: "succeeded",
      requested: ETB(100_000n),
      paid: ETB(100_000n),
      charge: ETB(1_500n),
    };
    const late = context({ provider: providerLike({ verifyCollection: () => Promise.resolve(ok(paid)) }) });
    expect(await settlePayment(late, payment.paymentId)).toBe("unmatched");
    expect(await one("SELECT state, result, reason FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({
      state: "SUCCEEDED",
      result: "unmatched",
      reason: "LATE_SUCCESS",
    });
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(100_000n);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect(await settlePayment(late, payment.paymentId)).toBe("already_settled");

    // An impossible late answer goes to a person and records nothing.
    const other = await awaitingPayment();
    sim.customerFails(other.payment.paymentId);
    await settlePayment(context(), other.payment.paymentId);
    const nothing = context({
      provider: providerLike({ verifyCollection: () => Promise.resolve(ok({ ...paid, reference: other.payment.paymentId, paid: ETB(0n), charge: ETB(0n) })) }),
    });
    expect(await settlePayment(nothing, other.payment.paymentId)).toBe("anomaly");
    expect(await one("SELECT state FROM app.payments WHERE id = $1", [other.payment.paymentId])).toEqual({ state: "FAILED" });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a closed payment that the provider still calls failed, pending or cannot answer for stays closed", async () => {
    const { payment } = await awaitingPayment();
    sim.customerFails(payment.paymentId);
    await settlePayment(context(), payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("already_settled");
    const pending = context({
      provider: providerLike({
        verifyCollection: () =>
          sim.verifyCollection("none").then(() =>
            ok({
              reference: payment.paymentId,
              providerReference: "x",
              state: "pending",
              requested: ETB(1n),
              paid: ETB(0n),
              charge: ETB(0n),
            } as CollectionStatus),
          ),
      }),
    });
    expect(await settlePayment(pending, payment.paymentId)).toBe("already_settled");
    const down = context({ provider: providerLike({ verifyCollection: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) });
    expect(await settlePayment(down, payment.paymentId)).toBe("already_settled");
  });

  it("limits count the money a deal holds, fee included, not only the price", async () => {
    const buyer = kit.person("L1");
    const seller = kit.person("L1");
    const { proposeDeal } = await import("./agreement-flow.js");
    // 100,000.00 is the largest deal for L1. With the buyer paying the fee, 100,000.00 holds 101,725.00.
    const send = (feePayer: "buyer" | "seller") =>
      proposeDeal(
        context(),
        { userId: buyer },
        { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms({ price: { amount: "10000000", currency: "ETB" }, feePayer }) },
      );
    expect(failure(await send("buyer"))).toEqual({
      code: "OVER_LIMITS",
      reasons: [expect.objectContaining({ code: "OVER_DEAL_LIMIT", side: "buyer" }), expect.objectContaining({ code: "OVER_DEAL_LIMIT", side: "seller" })],
    });
    expect(value(await send("seller")).response.terms.quote.buyerPays.amount).toBe("10000000");
  });
});

describe("reviews of #22 and #24: one worker at a time sends a payout, and a slow one is harmless", () => {
  /** As if this worker's claim had run out: the claim is timed by the database's clock. */
  const claimRunsOut = (payoutId: string) => db.owner.query("UPDATE app.payouts SET sender_until = now() - interval '1 second' WHERE id = $1", [payoutId]);

  it("a slow first send that was refused, overtaken by another worker's send, books nothing", async () => {
    const { holdingId, payoutId } = await released();
    let overtaken: string | null = null;
    const slow = context({
      provider: providerLike({
        // Not an outright refusal: a reused reference says the provider may have something (security audit M3).
        createTransfer: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })),
        verifyTransfer: async (reference) => {
          // The provider has nothing under this reference yet...
          const stale = await sim.verifyTransfer(reference);
          // ...then this worker's claim runs out, and another worker sends the payout.
          await claimRunsOut(payoutId);
          overtaken = await sendPayout(context(), payoutId);
          return stale;
        },
      }),
    });
    expect(await sendPayout(slow, payoutId)).toBe("nothing_to_do");
    expect(overtaken).toBe("submitted");
    // Before the fix the payout was booked as failed and owed to the seller again, though the transfer went out.
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", attention: null });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("an outright refusal of a slow send, overtaken by another worker's send, books nothing (security audit M3)", async () => {
    const { holdingId, payoutId } = await released();
    let overtaken: string | null = null;
    const slow = context({
      provider: providerLike({
        createTransfer: async () => {
          // While this request is at the provider, its claim runs out and another worker sends the payout...
          await claimRunsOut(payoutId);
          overtaken = await sendPayout(context(), payoutId);
          // ...and this one is refused outright, as the other's is accepted.
          return err({ code: "INSUFFICIENT_BALANCE" });
        },
      }),
    });
    expect(await sendPayout(slow, payoutId)).not.toBe("refused");
    expect(overtaken).toBe("submitted");
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", attention: null });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a refused resend, while a slow first send is still at the provider, books nothing and tells a person", async () => {
    const { holdingId, payoutId } = await released();
    let resend: string | null = null;
    const slow = context({
      provider: providerLike({
        createTransfer: async (input) => {
          // While this request is still being handled, the claim runs out and another worker sends again,
          // and the provider refuses that second request.
          await claimRunsOut(payoutId);
          resend = await sendPayout(
            context({ provider: providerLike({ createTransfer: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) }),
            payoutId,
          );
          return sim.createTransfer(input);
        },
      }),
    });
    expect(await sendPayout(slow, payoutId)).toBe("submitted");
    // The first request had no answer yet, so the refusal proves nothing: the send waits and is tried again.
    expect(resend).toBe("in_flight");
    expect(await one("SELECT state, attention, provider_reference IS NOT NULL AS known FROM app.payouts WHERE id = $1", [payoutId])).toEqual({
      state: "SUBMITTED",
      attention: null,
      known: true,
    });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a second worker waits while the first is sending; a claim left by a worker that died runs out", async () => {
    const { payoutId } = await released();
    let meanwhile: string | null = null;
    const first = context({
      provider: providerLike({
        createTransfer: async (input) => {
          meanwhile = await sendPayout(context(), payoutId);
          return sim.createTransfer(input);
        },
      }),
    });
    expect(await sendPayout(first, payoutId)).toBe("submitted");
    expect(meanwhile).toBe("busy");
    expect(await one("SELECT sender FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ sender: null });

    await db.owner.query("UPDATE app.payouts SET sender = uuidv7(), sender_until = now() + interval '1 hour' WHERE id = $1", [payoutId]);
    expect(await sendPayout(context(), payoutId)).toBe("busy");
    await claimRunsOut(payoutId);
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("a provider call that throws still gives up the claim", async () => {
    const { payoutId } = await released();
    const breaking = context({ provider: providerLike({ createTransfer: () => Promise.reject(new Error("socket hang up")) }) });
    await expect(sendPayout(breaking, payoutId)).rejects.toThrow("socket hang up");
    expect(await one("SELECT state, sender FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", sender: null });
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("a confirmation with a charge below zero is never booked; a person is told", async () => {
    const { payoutId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    const status = value(await sim.verifyTransfer(payoutId));
    const odd = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, charge: ETB(-5n) })) }) });
    expect(await settlePayout(odd, payoutId)).toBe("mismatch");
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", attention: "CHARGE_MISMATCH" });
  });
});

describe("review of #26: a refusal is never booked too early, and never left standing", () => {
  const unansweredLongAgo = (payoutId: string) =>
    db.owner.query("UPDATE app.payouts SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [payoutId]);
  const refusing = (error: ProviderError) => context({ provider: providerLike({ createTransfer: () => Promise.resolve(err(error)) }) });

  it("a first request that never arrived, then a refused resend: it waits, then the failure is booked and a person can requeue it", async () => {
    const { holdingId, payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await sim.verifyTransfer(payoutId)).toEqual({ ok: false, error: { code: "NOT_FOUND" } });

    // The outbox keeps the message, and waits long enough for an unanswered request to have been made or not.
    expect(await processOutbox(refusing({ code: "INSUFFICIENT_BALANCE" }), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    const message = await one(
      "SELECT last_error, available_at > now() + interval '100 seconds' AS later FROM app.outbox WHERE topic = 'payout.send' AND payload ->> 'payoutId' = $1 AND done_at IS NULL",
      [payoutId],
    );
    expect(message).toEqual({ last_error: "EARLIER_REQUEST_MAY_STILL_HAPPEN", later: true });
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED", attention: null });

    // Once that time has passed, the same refusal is real: the money is owed to the seller again and a person is told.
    await unansweredLongAgo(payoutId);
    expect(await sendPayout(refusing({ code: "INSUFFICIENT_BALANCE" }), payoutId)).toBe("refused");
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({
      state: "NEEDS_ATTENTION",
      attention: "PROVIDER_INSUFFICIENT_BALANCE",
    });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a first request that threw, then a refused resend: it waits, then the failure is booked", async () => {
    const { payoutId } = await released();
    const breaking = context({ provider: providerLike({ createTransfer: () => Promise.reject(new Error("socket hang up")) }) });
    await expect(sendPayout(breaking, payoutId)).rejects.toThrow("socket hang up");
    expect(await sendPayout(refusing({ code: "REJECTED", reason: "account closed" }), payoutId)).toBe("in_flight");
    await unansweredLongAgo(payoutId);
    expect(await sendPayout(refusing({ code: "REJECTED", reason: "account closed" }), payoutId)).toBe("refused");
    expect(await one("SELECT state, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({
      state: "NEEDS_ATTENTION",
      attention: "PROVIDER_REJECTED",
    });
  });

  it("a refusal whose status check had no answer is a definite answer: the resend's refusal is booked at once", async () => {
    const { payoutId } = await released();
    const unsure = context({
      provider: providerLike({
        // Not an outright refusal: a reused reference says the provider may have something (security audit M3).
        createTransfer: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })),
        verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" })),
      }),
    });
    expect(await sendPayout(unsure, payoutId)).toBe("retry");
    expect(await sendPayout(refusing({ code: "REJECTED", reason: "account closed" }), payoutId)).toBe("refused");
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "NEEDS_ATTENTION" });
  });
});
