import { err, ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { TransferStatus } from "@escrow/payments";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { pollSubmittedRefunds, queueReturn, sendRefund, settleRefund } from "./refund-flow.js";
import { setPayoutsPaused } from "./release-flow.js";
import { processInbox, processOutbox } from "./worker.js";

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, providerLike } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
/** The deal's price is 1,000.00; the buyer pays 999.00, which cannot fund it. */
const PAID = 99_900n;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  // Our own money at the provider. A full return costs more than arrived, because the provider keeps its charge.
  sim.topUp(ETB(100_000_000n));
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
  await setPayoutsPaused(context(), "test", false);
  // Start every test with nothing waiting from the test before.
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.refunds SET state = 'CONFIRMED' WHERE state = 'SUBMITTED'");
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const refundOf = (paymentId: string) =>
  one("SELECT id, state, amount::text AS amount, attempt, reason, attention FROM app.refunds WHERE payment_id = $1", [paymentId]);
const inTransit = (refundId: string) => balanceOf(db.app, accounts.refundInTransit(refundId));
/** What is owed back for one payment, in its own account. */
const owedBack = (paymentId: string) => balanceOf(db.app, accounts.owedBack(paymentId));

/** A payment of the wrong amount, collected and recorded as owed back. Its return is queued. */
async function unmatched() {
  const deal = await agreed();
  const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
  sim.customerPays(payment.paymentId, ETB(PAID));
  expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
  // The payment's own callback is not part of these tests.
  sim.takeDueCallbacks();
  const refund = await refundOf(payment.paymentId);
  return { ...deal, paymentId: payment.paymentId, refundId: refund.id as string };
}

/** Delivers every callback the simulator has ready, as the HTTP endpoint will. */
const deliverCallbacks = async (): Promise<void> => {
  for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
};

/**
 * Runs `work` while another transaction holds the deal's lock, and does `meanwhile` in that transaction
 * once `work` is waiting for the lock. This is how a second worker or a person can change a refund
 * between the moment it is read and the moment it is locked.
 */
async function whileDealLocked<T>(dealId: string, work: () => Promise<T>, meanwhile: string, params: unknown[]): Promise<T> {
  const holder = new pg.Client({ connectionString: db.ownerUri });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.deals WHERE id = $1 FOR UPDATE", [dealId]);
    const running = work();
    for (let n = 0; n < 200; n += 1) {
      const waiting = await db.owner.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()");
      if (waiting.rows[0].n > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await holder.query(meanwhile, params);
    await holder.query("COMMIT");
    return await running;
  } finally {
    await holder.end();
  }
}

describe("money that could not fund its deal goes back", () => {
  it("is queued for return in the same transaction that records it as owed back, then returned in full", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await refundOf(paymentId)).toEqual({ id: refundId, state: "QUEUED", amount: "99900", attempt: 0, reason: "AMOUNT_MISMATCH", attention: null });
    expect(await owedBack(paymentId)).toBe(PAID);
    // Why it goes back and how much is a decision record, kept with the deal.
    const decided = await db.app.query(
      "SELECT outcome, record -> 'toPayer' AS to_payer, record -> 'inputs' ->> 'reason' AS reason FROM app.decisions WHERE kind = 'unmatched_return' AND record -> 'inputs' -> 'paid' ->> 'amount' = '99900' ORDER BY id DESC LIMIT 1",
    );
    expect(decided.rows).toEqual([{ outcome: "allow", to_payer: { amount: "99900", currency: "ETB" }, reason: "AMOUNT_MISMATCH" }]);
    const queued = await db.app.query("SELECT payload FROM app.outbox WHERE topic = 'refund.send' AND done_at IS NULL");
    expect(queued.rows).toEqual([{ payload: { refundId } }]);
    // A person is still told that money could not be used.
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'payment.unmatched' AND payload ->> 'paymentId' = $1", [paymentId])).rows).toHaveLength(
      1,
    );

    // The worker hands it to the provider: it leaves what is owed back and is in transit.
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
    expect(await owedBack(paymentId)).toBe(0n);
    expect(await inTransit(refundId)).toBe(PAID);
    // The provider's own id is kept with the attempt it was given for, so a later attempt is never asked about by it (review of #121).
    const kept = await db.app.query(
      "SELECT t.provider_reference AS attempt, r.provider_reference AS refund FROM app.transfer_attempts t JOIN app.refunds r ON r.id = t.owner_id WHERE t.kind = 'refund' AND t.reference = $1",
      [refundId],
    );
    expect(kept.rows).toHaveLength(1);
    expect(kept.rows[0]?.attempt).toBeTruthy();
    expect(kept.rows[0]?.attempt).toBe(kept.rows[0]?.refund);

    // The provider makes it and says so; the callback only makes us ask.
    sim.processOutgoing();
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(paymentId)).toMatchObject({ state: "CONFIRMED" });
    expect(await inTransit(refundId)).toBe(0n);
    expect(unwrapStatus(await sim.verifyRefund(refundId))).toMatchObject({ state: "succeeded", amount: ETB(PAID) });

    const steps = await db.app.query("SELECT event, from_state, to_state FROM app.refund_events WHERE refund_id = $1 ORDER BY id", [refundId]);
    expect(steps.rows).toEqual([
      { event: "queue", from_state: "QUEUED", to_state: "QUEUED" },
      { event: "submit", from_state: "QUEUED", to_state: "SUBMITTED" },
      { event: "confirm", from_state: "SUBMITTED", to_state: "CONFIRMED" },
    ]);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a payment is returned once, however often it is settled or queued", async () => {
    const { deal, paymentId, refundId } = await unmatched();
    expect(await settlePayment(context(), paymentId)).toBe("already_settled");
    await queueReturn(db.app, context(), {
      dealId: deal.id,
      ruleSetVersion: 1,
      paymentId,
      paid: ETB(PAID),
      providerCharge: ETB(0n),
      reason: "AMOUNT_MISMATCH",
    });
    expect((await db.app.query("SELECT id FROM app.refunds WHERE payment_id = $1", [paymentId])).rows).toEqual([{ id: refundId }]);
    // One decision record for the one return.
    expect((await db.app.query("SELECT 1 FROM app.decisions WHERE deal_id = $1 AND kind = 'unmatched_return'", [deal.id])).rows).toHaveLength(1);
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'refund.send' AND payload ->> 'refundId' = $1", [refundId])).rows).toHaveLength(1);
  });

  it("ten workers sending and then settling one refund at the same moment move the money once", async () => {
    const { paymentId, refundId } = await unmatched();
    const sent = await Promise.all(Array.from({ length: 10 }, () => sendRefund(context(), refundId)));
    // One sends at a time; the others find it being sent and wait, or send again under the same reference.
    expect(sent).toContain("submitted");
    expect(sent.every((s) => s === "submitted" || s === "busy" || s === "changed")).toBe(true);
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
    expect(await inTransit(refundId)).toBe(PAID);

    sim.processOutgoing();
    const settled = await Promise.all(Array.from({ length: 10 }, () => settleRefund(context(), refundId)));
    expect(settled.filter((s) => s === "confirmed")).toHaveLength(1);
    expect(settled.filter((s) => s === "already_settled")).toHaveLength(9);
    expect(await inTransit(refundId)).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a payment that succeeded after it was closed is returned too", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    await db.owner.query("UPDATE app.deals SET state = 'EXPIRED' WHERE id = $1", [deal.deal.id]);
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    expect(await refundOf(payment.paymentId)).toMatchObject({ state: "QUEUED", amount: "100000", reason: "DEAL_NOT_WAITING_FOR_MONEY" });
  });
});

describe("when sending a refund does not go smoothly", () => {
  it("nothing leaves while payouts are paused; it goes once they are resumed", async () => {
    const { paymentId, refundId } = await unmatched();
    await setPayoutsPaused(context(), "finance_1", true);
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await sendRefund(context(), refundId)).toBe("paused");
    expect(await refundOf(paymentId)).toMatchObject({ state: "QUEUED", attempt: 0 });
    await setPayoutsPaused(context(), "finance_1", false);
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED" });
  });

  it("an outage is tried again under the same reference, and the provider refunds once", async () => {
    const { paymentId, refundId } = await unmatched();
    // The request reaches the provider, but its answer is lost.
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
    expect(unwrapStatus(await sim.verifyRefund(refundId)).amount).toEqual(ETB(PAID));
    expect(await inTransit(refundId)).toBe(0n);
  });

  it("a refusal the provider confirms goes to a person, and the money is owed back again", async () => {
    const { paymentId, refundId } = await unmatched();
    const refusing = context({ provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) });
    expect(await sendRefund(refusing, refundId)).toBe("refused");
    expect(await refundOf(paymentId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "PROVIDER_INSUFFICIENT_BALANCE" });
    expect(await owedBack(paymentId)).toBe(PAID);
    expect(await inTransit(refundId)).toBe(0n);
    const told = await db.app.query("SELECT payload FROM app.outbox WHERE topic = 'refund.attention' AND payload ->> 'refundId' = $1", [refundId]);
    expect(told.rows).toHaveLength(1);
    // Once a person has it, sending again does nothing.
    expect(await sendRefund(context(), refundId)).toBe("nothing_to_do");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a refused resend is checked with the provider before the money is booked as not returned", async () => {
    const { paymentId, refundId } = await unmatched();
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    const refusing = context({ provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })) }) });
    expect(await sendRefund(refusing, refundId)).toBe("submitted");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED" });
    expect(await inTransit(refundId)).toBe(PAID);

    const silent = context({
      provider: providerLike({
        createRefund: () => Promise.resolve(err({ code: "REJECTED", reason: "x" })),
        verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" })),
      }),
    });
    expect(await sendRefund(silent, refundId)).toBe("retry");

    const wrong: TransferStatus = { reference: refundId, providerReference: "x", state: "pending", amount: ETB(1n), charge: ETB(0n), failureReason: null };
    const mismatched = context({
      provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "REJECTED", reason: "x" })), verifyRefund: () => Promise.resolve(ok(wrong)) }),
    });
    expect(await sendRefund(mismatched, refundId)).toBe("refused");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
    // Told once, however often it is seen.
    expect(await sendRefund(mismatched, refundId)).toBe("refused");
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'refund.attention' AND payload ->> 'refundId' = $1", [refundId])).rows).toHaveLength(1);
  });

  it("a refund the provider could not make goes to a person, and the money is owed back again", async () => {
    const { paymentId, refundId } = await unmatched();
    sim.faults.transfers = "fail";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("failed");
    expect(await refundOf(paymentId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "REFUND_FAILED" });
    expect(await owedBack(paymentId)).toBe(PAID);
    expect(await inTransit(refundId)).toBe(0n);
    expect(await settleRefund(context(), refundId)).toBe("already_settled");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("finding out what happened to a refund", () => {
  it("a refund whose callback was lost is found by the poll", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    sim.takeDueCallbacks();
    const polled = await pollSubmittedRefunds(context(), 100);
    expect(polled.confirmed).toBe(1);
    expect(await refundOf(paymentId)).toMatchObject({ state: "CONFIRMED" });
  });

  it("not finished, not heard of, or no answer: asked again later", async () => {
    const { refundId } = await unmatched();
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    expect(await settleRefund(context(), refundId)).toBe("not_yet");
    const unheard = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "NOT_FOUND" })) }) });
    expect(await settleRefund(unheard, refundId)).toBe("not_yet");
    sim.faults.outages = 1;
    expect(await settleRefund(context(), refundId)).toBe("retry");
  });

  it("unknown for a day, and never said to be held by the provider: a person is told once; nothing is booked (review of #123)", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    // Its answer was lost: the provider never said it holds it.
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = NULL WHERE reference = $1", [refundId]);
    const silent = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) });
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: null });

    await db.owner.query("UPDATE app.transfer_attempts SET created_at = created_at - interval '25 hours' WHERE reference = $1", [refundId]);
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "PROVIDER_SILENT" });
    const told = await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'refund.attention' AND payload ->> 'refundId' = $1", [refundId]);
    expect(told.rows).toHaveLength(1);
    // The money is still in transit: nothing was booked.
    expect(await inTransit(refundId)).toBe(PAID);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("held by the provider, then unknown for a day: a person is told once, without writing over another mark (review of #127)", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    // The provider said it holds it; now it answers nothing about it (a 404 about its own id reads as unknown).
    const silent = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) });
    await db.owner.query("UPDATE app.transfer_attempts SET created_at = created_at - interval '25 hours' WHERE reference = $1", [refundId]);
    await db.app.query("UPDATE app.refunds SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [refundId]);
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
    await db.app.query("UPDATE app.refunds SET attention = NULL WHERE id = $1", [refundId]);
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await settleRefund(silent, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "PROVIDER_SILENT" });
    const told = await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'refund.attention' AND payload ->> 'refundId' = $1", [refundId]);
    expect(told.rows).toHaveLength(1);
    expect(await inTransit(refundId)).toBe(PAID);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("refused, and the provider cannot say whether it has it, for a day: a person is told; nothing is booked (review of #127)", async () => {
    const { paymentId, refundId } = await unmatched();
    const unsure = context({
      provider: providerLike({
        // Not an outright refusal: a reused reference says the provider may have something (security audit M3).
        createRefund: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })),
        verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" })),
      }),
    });
    expect(await sendRefund(unsure, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ attention: null });
    await db.owner.query("UPDATE app.transfer_attempts SET created_at = created_at - interval '25 hours' WHERE reference::text = $1", [refundId]);
    expect(await sendRefund(unsure, refundId)).toBe("retry");
    expect(await refundOf(paymentId)).toMatchObject({ attention: "PROVIDER_SILENT" });
    expect((await refundOf(paymentId)).state).not.toBe("NEEDS_ATTENTION");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("an answer for a different amount is not believed; a person is told", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    const wrong: TransferStatus = { reference: refundId, providerReference: "x", state: "succeeded", amount: ETB(1n), charge: ETB(0n), failureReason: null };
    const odd = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok(wrong)) }) });
    expect(await settleRefund(odd, refundId)).toBe("mismatch");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
    expect(await inTransit(refundId)).toBe(PAID);
  });

  it("one refund that cannot be settled does not stop the poll from checking the others", async () => {
    const first = await unmatched();
    const second = await unmatched();
    await sendRefund(context(), first.refundId);
    await sendRefund(context(), second.refundId);
    sim.processOutgoing();
    const errors: unknown[] = [];
    const breaking = context({
      provider: providerLike({
        verifyRefund: (reference) => (reference === first.refundId ? Promise.reject(new Error("broken")) : sim.verifyRefund(reference)),
      }),
    });
    const polled = await pollSubmittedRefunds(breaking, 100, (error) => errors.push(error));
    expect(polled).toMatchObject({ confirmed: 1, error: 1 });
    expect(errors).toHaveLength(1);
    expect((await pollSubmittedRefunds(breaking, 100)).error).toBe(1);
  });

  it("someone else dealing with the refund while this worker waits for its lock is respected", async () => {
    const queued = await unmatched();
    const sending = await whileDealLocked(
      queued.deal.id,
      () => sendRefund(context(), queued.refundId),
      "UPDATE app.refunds SET state = 'NEEDS_ATTENTION' WHERE id = $1",
      [queued.refundId],
    );
    expect(sending).toBe("nothing_to_do");
    expect(await refundOf(queued.paymentId)).toMatchObject({ state: "NEEDS_ATTENTION", attempt: 0 });

    const confirming = await unmatched();
    await sendRefund(context(), confirming.refundId);
    sim.processOutgoing();
    const settled = await whileDealLocked(
      confirming.deal.id,
      () => settleRefund(context(), confirming.refundId),
      "UPDATE app.refunds SET state = 'CONFIRMED' WHERE id = $1",
      [confirming.refundId],
    );
    expect(settled).toBe("already_settled");

    const failing = await unmatched();
    sim.faults.transfers = "fail";
    await sendRefund(context(), failing.refundId);
    sim.processOutgoing();
    const failed = await whileDealLocked(
      failing.deal.id,
      () => settleRefund(context(), failing.refundId),
      "UPDATE app.refunds SET state = 'CONFIRMED' WHERE id = $1",
      [failing.refundId],
    );
    // Someone else had finished it: nothing is booked here.
    expect(failed).toBe("already_settled");
    expect(await refundOf(failing.paymentId)).toMatchObject({ state: "CONFIRMED", attention: null });
  });

  it("a test refund is invisible to live mode, and nonsense is ignored", async () => {
    const { paymentId, refundId } = await unmatched();
    const live = context({ mode: "live" });
    expect(await sendRefund(live, refundId)).toBe("unknown");
    expect(await settleRefund(live, refundId)).toBe("unknown");
    expect((await pollSubmittedRefunds(live, 100)).confirmed).toBe(0);
    expect(await refundOf(paymentId)).toMatchObject({ state: "QUEUED" });
    expect(await sendRefund(context(), "not-a-refund")).toBe("unknown");
    expect(await settleRefund(context(), "019ad000-0000-7000-8000-000000000000")).toBe("unknown");
    expect(await settleRefund(context(), refundId)).toBe("already_settled");
  });
});

function unwrapStatus(result: Awaited<ReturnType<typeof sim.verifyRefund>>): TransferStatus {
  if (!result.ok) throw new Error(`no refund: ${result.error.code}`);
  return result.value;
}

describe("reviews of #22 and #24: one worker at a time sends a refund, a slow one is harmless, and odd answers are refused", () => {
  /** As if this worker's claim had run out: the claim is timed by the database's clock. */
  const claimRunsOut = (refundId: string) => db.owner.query("UPDATE app.refunds SET sender_until = now() - interval '1 second' WHERE id = $1", [refundId]);

  it("a slow first send that was refused, overtaken by another worker's send, books nothing", async () => {
    const { paymentId, refundId } = await unmatched();
    let overtaken: string | null = null;
    const slow = context({
      provider: providerLike({
        // Not an outright refusal: a reused reference says the provider may have something (security audit M3).
        createRefund: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })),
        verifyRefund: async (reference) => {
          const stale = await sim.verifyRefund(reference);
          await claimRunsOut(refundId);
          overtaken = await sendRefund(context(), refundId);
          return stale;
        },
      }),
    });
    expect(await sendRefund(slow, refundId)).toBe("nothing_to_do");
    expect(overtaken).toBe("submitted");
    // Before the fix the money was booked as owed back again, though it had been returned.
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: null });
    expect(await owedBack(paymentId)).toBe(0n);
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a refused resend, while a slow first send is still at the provider, books nothing and tells a person", async () => {
    const { paymentId, refundId } = await unmatched();
    let resend: string | null = null;
    const slow = context({
      provider: providerLike({
        createRefund: async (input) => {
          await claimRunsOut(refundId);
          resend = await sendRefund(
            context({ provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) }),
            refundId,
          );
          return sim.createRefund(input);
        },
      }),
    });
    expect(await sendRefund(slow, refundId)).toBe("submitted");
    // The first request had no answer yet, so the refusal proves nothing: the send waits and is tried again.
    expect(resend).toBe("in_flight");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: null });
    expect(await owedBack(paymentId)).toBe(0n);
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a second worker waits while the first is sending; a claim left by a worker that died runs out", async () => {
    const { refundId } = await unmatched();
    let meanwhile: string | null = null;
    const first = context({
      provider: providerLike({
        createRefund: async (input) => {
          meanwhile = await sendRefund(context(), refundId);
          return sim.createRefund(input);
        },
      }),
    });
    expect(await sendRefund(first, refundId)).toBe("submitted");
    expect(meanwhile).toBe("busy");

    await db.owner.query("UPDATE app.refunds SET sender = uuidv7(), sender_until = now() + interval '1 hour' WHERE id = $1", [refundId]);
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    await claimRunsOut(refundId);
    expect(await sendRefund(context(), refundId)).toBe("submitted");
  });

  it("a provider call that throws still gives up the claim", async () => {
    const { paymentId, refundId } = await unmatched();
    const breaking = context({ provider: providerLike({ createRefund: () => Promise.reject(new Error("socket hang up")) }) });
    await expect(sendRefund(breaking, refundId)).rejects.toThrow("socket hang up");
    expect((await db.app.query("SELECT sender FROM app.refunds WHERE id = $1", [refundId])).rows).toEqual([{ sender: null }]);
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED" });
    expect(await sendRefund(context(), refundId)).toBe("submitted");
  });

  it("a confirmation with a charge below zero is never booked; a person is told", async () => {
    const { paymentId, refundId } = await unmatched();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    const status = unwrapStatus(await sim.verifyRefund(refundId));
    const odd = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, charge: ETB(-5n) })) }) });
    expect(await settleRefund(odd, refundId)).toBe("mismatch");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: "CHARGE_MISMATCH" });
    expect(await inTransit(refundId)).toBe(PAID);
  });

  it("a request that never arrived at the provider is sent again", async () => {
    const { refundId } = await unmatched();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    expect(await sim.verifyRefund(refundId)).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
  });

  it("a refund for more than its payment brought in is refused by the ledger before anything reaches the provider", async () => {
    const { paymentId, refundId } = await unmatched();
    // As if the row had been changed by mistake or on purpose.
    await db.owner.query("UPDATE app.refunds SET amount = $2 WHERE id = $1", [refundId, (PAID + 1n).toString()]);
    await expect(sendRefund(context(), refundId)).rejects.toThrow();
    expect(await refundOf(paymentId)).toMatchObject({ state: "QUEUED", attempt: 0 });
    expect(await sim.verifyRefund(refundId)).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await owedBack(paymentId)).toBe(PAID);
  });

  it("ten workers settling one payment of the wrong amount at once queue one return", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(PAID));
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => settlePayment(context(), payment.paymentId)));
    expect(outcomes.filter((o) => o === "unmatched")).toHaveLength(1);
    expect((await db.app.query("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).rows).toHaveLength(1);
    expect(
      (
        await db.app.query("SELECT 1 FROM app.outbox o JOIN app.refunds r ON r.id::text = o.payload ->> 'refundId' WHERE r.payment_id = $1", [
          payment.paymentId,
        ])
      ).rows,
    ).toHaveLength(1);
  });
});

describe("review of #26: a refused refund is never booked too early, and never left standing", () => {
  it("a first request that never arrived, then a refused resend: it waits, then the failure is booked", async () => {
    const { paymentId, refundId } = await unmatched();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    const refusing = context({ provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) });
    expect(await sendRefund(refusing, refundId)).toBe("in_flight");
    expect(await refundOf(paymentId)).toMatchObject({ state: "SUBMITTED", attention: null });
    await db.owner.query("UPDATE app.refunds SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [refundId]);
    expect(await sendRefund(refusing, refundId)).toBe("refused");
    expect(await refundOf(paymentId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "PROVIDER_INSUFFICIENT_BALANCE" });
    expect(await owedBack(paymentId)).toBe(PAID);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});
