import { err, ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { TransferStatus } from "@escrow/payments";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { takeOutbox } from "../platform/queue.js";
import { receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { liftRefundHold, requeueRefund, sendRefund, settleRefund } from "./refund-flow.js";
import { acceptDelivery, approvePayout, liftPayoutHold, markDelivered, requeuePayout, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";
import { processInbox, processOutbox } from "./worker.js";

/**
 * A person sends a payout or refund again after fixing what stopped it (R2 step 3c; docs/03, sections 3.4 and 4.3).
 * The rules that matter: only one waiting for a person can be requeued; after a failed attempt the provider must
 * first say the old reference will never be made, and the new attempt goes out under a new reference; approval
 * is needed again where it was before; and the same request twice is recorded once.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, agreed, key, destinations, providerLike } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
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
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const payoutOf = (payoutId: string) =>
  one("SELECT state, attempt, attention, retry_reference::text AS retry_reference, sender FROM app.payouts WHERE id = $1", [payoutId]);
const refundOf = (refundId: string) =>
  one("SELECT state, attempt, attention, retry_reference::text AS retry_reference, sender FROM app.refunds WHERE id = $1", [refundId]);
const waitingSends = async (topic: string, field: string, id: string) =>
  (await db.app.query(`SELECT 1 FROM app.outbox WHERE topic = $1 AND payload ->> '${field}' = $2 AND done_at IS NULL`, [topic, id])).rows.length;
const deliverCallbacks = async (): Promise<void> => {
  for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
};

/** A deal the buyer has accepted: the money is owed to the seller and a payout exists. */
async function released(change: Parameters<typeof active>[0] = {}) {
  const deal = await active(change);
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
  // Each test sends this payout itself; the message queued at release is not part of it.
  sim.takeDueCallbacks();
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  return { ...deal, payoutId: payout.id as string };
}

/** A payout that was sent and that the provider then reported as failed: it waits for a person. */
async function failedPayout() {
  const deal = await released();
  sim.faults.transfers = "fail";
  expect(await sendPayout(context(), deal.payoutId)).toBe("submitted");
  sim.processOutgoing();
  expect(await settlePayout(context(), deal.payoutId)).toBe("failed");
  sim.faults.transfers = "succeed";
  sim.takeDueCallbacks();
  return deal;
}

const requeue = (payoutId: string, idempotencyKey = key(), ctx = context()) =>
  requeuePayout(ctx, "finance_1", { idempotencyKey, payoutId, reason: "PROVIDER_ISSUE_RESOLVED" });

describe("requeueing a payout", () => {
  it("one that could not be sent for want of an account is parked, then sent once a person has fixed it", async () => {
    const deal = await released();
    const account = destinations.get(deal.seller);
    destinations.delete(deal.seller);
    expect(await sendPayout(context(), deal.payoutId)).toBe("no_destination");
    // Parked for a person, not left queued with nobody to act on it.
    expect(await payoutOf(deal.payoutId)).toEqual({ state: "NEEDS_ATTENTION", attempt: 0, attention: "NO_DESTINATION", retry_reference: null, sender: null });
    expect(await sendPayout(context(), deal.payoutId)).toBe("nothing_to_do");

    destinations.set(deal.seller, account as NonNullable<typeof account>);
    const done = await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId: deal.payoutId, reason: "DESTINATION_FIXED" });
    expect(value(done)).toEqual({ response: { payoutId: deal.payoutId, state: "QUEUED" }, replayed: false });
    // Never sent before, so the reference stays the payout's own id; nothing to ask the provider first.
    expect(await payoutOf(deal.payoutId)).toEqual({ state: "QUEUED", attempt: 0, attention: null, retry_reference: null, sender: null });
    const event = await one("SELECT event, from_state, to_state, actor, actor_id, reason FROM app.payout_events WHERE payout_id = $1 AND event = 'requeue'", [
      deal.payoutId,
    ]);
    expect(event).toEqual({
      event: "requeue",
      from_state: "NEEDS_ATTENTION",
      to_state: "QUEUED",
      actor: "operator",
      actor_id: "finance_1",
      reason: "DESTINATION_FIXED",
    });

    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    sim.processOutgoing();
    expect(await settlePayout(context(), deal.payoutId)).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("one that failed is checked with the provider, sent under a new reference, and paid once", async () => {
    const { deal, holdingId, payoutId } = await failedPayout();
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attempt: 1, attention: "TRANSFER_FAILED" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);

    expect(value(await requeue(payoutId)).response).toEqual({ payoutId, state: "QUEUED" });
    const row = await payoutOf(payoutId);
    expect(row).toMatchObject({ state: "QUEUED", attempt: 1, attention: null });
    expect(row.retry_reference).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.retry_reference).not.toBe(payoutId);
    expect(await waitingSends("payout.send", "payoutId", payoutId)).toBe(1);

    // The worker sends it under the new reference. The provider answers by callback, naming that reference.
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 2 });
    expect(value(await sim.verifyTransfer(row.retry_reference)).state).toBe("pending");
    sim.processOutgoing();
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "CONFIRMED" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("COMPLETED");
    // The old reference stays failed at the provider: the money went out once.
    expect(value(await sim.verifyTransfer(payoutId)).state).toBe("failed");
    // A late callback naming the old reference only makes us look again, at the current attempt.
    const late = sim.forgeCallback("transfer", payoutId, "kit-secret");
    await receiveProviderCallback(context(), late.rawBody, late.headers);
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is refused while the provider may still make the old transfer, cannot be asked, or answers oddly", async () => {
    const { payoutId } = await failedPayout();
    const status = value(await sim.verifyTransfer(payoutId));
    const answering = (answer: Awaited<ReturnType<typeof sim.verifyTransfer>>) =>
      context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(answer) }) });
    for (const state of ["pending", "succeeded"] as const) {
      expect(failure(await requeue(payoutId, key(), answering(ok({ ...status, state }))))).toEqual({ code: "PROVIDER_STILL_HAS_IT" });
    }
    expect(failure(await requeue(payoutId, key(), answering(err({ code: "UNAVAILABLE" }))))).toEqual({ code: "PROVIDER_UNAVAILABLE" });
    expect(failure(await requeue(payoutId, key(), answering(ok({ ...status, amount: ETB(1n) }))))).toEqual({ code: "PROVIDER_ANSWER_MISMATCH" });
    // This provider once said it held the old transfer, so "never heard of it" now cannot be true: a person looks (review of #123).
    expect(failure(await requeue(payoutId, key(), answering(err({ code: "NOT_FOUND" }))))).toEqual({ code: "PROVIDER_HAS_NO_RECORD" });
    // One that never said it held it, and has never heard of it, never made it.
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = NULL WHERE reference::text = $1", [payoutId]);
    expect(value(await requeue(payoutId, key(), answering(err({ code: "NOT_FOUND" })))).response.state).toBe("QUEUED");
  });

  it("one that needed a person's approval needs it again", async () => {
    const big = await released({ price: { amount: "15000000", currency: "ETB" } });
    expect(await payoutOf(big.payoutId)).toMatchObject({ state: "AWAITING_APPROVAL" });
    value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId }));
    clock.now = START + 48 * HOUR;
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), big.payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), big.payoutId)).toBe("failed");
    sim.faults.transfers = "succeed";
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");

    expect(value(await requeue(big.payoutId)).response).toEqual({ payoutId: big.payoutId, state: "AWAITING_APPROVAL" });
    expect(await waitingSends("payout.send", "payoutId", big.payoutId)).toBe(0);
    expect(await sendPayout(context(), big.payoutId)).toBe("not_ready");
    value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId }));
    expect(await sendPayout(context(), big.payoutId)).toBe("submitted");
    expect(await payoutOf(big.payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 2 });
  });

  it("the same request twice is recorded once; two people at once requeue it once", async () => {
    const { payoutId } = await failedPayout();
    const request = key();
    const first = value(await requeue(payoutId, request));
    expect(value(await requeue(payoutId, request))).toEqual({ response: first.response, replayed: true });
    expect(failure(await requeue(payoutId))).toEqual({ code: "WRONG_PAYOUT_STATE", state: "QUEUED" });
    expect((await db.app.query("SELECT 1 FROM app.payout_events WHERE payout_id = $1 AND event = 'requeue'", [payoutId])).rows).toHaveLength(1);
    expect(await waitingSends("payout.send", "payoutId", payoutId)).toBe(1);

    const other = await failedPayout();
    const both = await Promise.all([requeue(other.payoutId), requeue(other.payoutId)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok).map((r) => failure(r))).toEqual([{ code: "WRONG_PAYOUT_STATE", state: "QUEUED" }]);
  });

  it("is refused if the payout changed while the request was being handled", async () => {
    // Sent again and failed again while the provider was being asked about the old attempt.
    const { payoutId } = await failedPayout();
    const shifting = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          await db.owner.query("UPDATE app.payouts SET attempt = attempt + 1 WHERE id = $1", [payoutId]);
          return sim.verifyTransfer(reference);
        },
      }),
    });
    expect(failure(await requeue(payoutId, key(), shifting))).toEqual({ code: "CHANGED_MEANWHILE" });

    // Read while still sent, then failed before the lock: the provider was never asked, so it is refused.
    const second = await released();
    sim.faults.transfers = "stay_pending";
    await sendPayout(context(), second.payoutId);
    const pool = new pg.Pool({ connectionString: db.appUri, max: 3 });
    let flipped = false;
    const flipping = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!flipped && sql.includes("FROM app.payouts p JOIN app.deals d")) {
            flipped = true;
            await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [second.payoutId]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    expect(failure(await requeue(second.payoutId, key(), context({ pool: flipping })))).toEqual({ code: "CHANGED_MEANWHILE" });
    expect(await payoutOf(second.payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", retry_reference: null });
    await pool.end();
  });

  it("nothing else is touched: unknown payouts, the other mode, and a payout dealt with while it was being parked", async () => {
    expect(failure(await requeue("not-a-payout"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await requeue(crypto.randomUUID()))).toEqual({ code: "NOT_FOUND" });
    const { payoutId, seller } = await released();
    expect(failure(await requeue(payoutId, key(), context({ mode: "live" })))).toEqual({ code: "NOT_FOUND" });

    // Someone else parks it between the read and the lock: parking it again changes nothing.
    const meddling = context({
      destinations: {
        payoutDestinationOf: async () => {
          await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION', attention = 'OTHER' WHERE id = $1", [payoutId]);
          return null;
        },
      },
    });
    expect(await sendPayout(meddling, payoutId)).toBe("nothing_to_do");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "OTHER" });
    expect(seller).toBeDefined();
  });

  it("an answer about an attempt that a person has replaced since is not booked", async () => {
    const { payoutId } = await released();
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const status: TransferStatus = { ...value(await sim.verifyTransfer(payoutId)), state: "succeeded" };
    const replaced = context({
      provider: providerLike({
        verifyTransfer: async () => {
          await db.owner.query("UPDATE app.payouts SET retry_reference = uuidv7() WHERE id = $1", [payoutId]);
          return ok(status);
        },
      }),
    });
    // Nothing is booked, and a person is told: the provider says an attempt was made that it had said never would be.
    expect(await settlePayout(replaced, payoutId)).toBe("mismatch");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
  });
});

describe("requeueing a refund", () => {
  /** Money that could not fund its deal, whose return the provider then reported as failed. */
  async function failedRefund() {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    sim.faults.transfers = "fail";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("failed");
    sim.faults.transfers = "succeed";
    sim.takeDueCallbacks();
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
    return { ...deal, paymentId: payment.paymentId, refundId };
  }
  const requeueIt = (refundId: string, idempotencyKey = key(), ctx = context()) =>
    requeueRefund(ctx, "finance_1", { idempotencyKey, refundId, reason: "BALANCE_TOPPED_UP" });

  it("one that failed is checked with the provider, sent under a new reference, and returned once", async () => {
    const { paymentId, refundId } = await failedRefund();
    expect(await refundOf(refundId)).toMatchObject({ state: "NEEDS_ATTENTION", attempt: 1, attention: "REFUND_FAILED" });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(99_900n);

    const request = key();
    expect(value(await requeueIt(refundId, request))).toEqual({ response: { refundId, state: "QUEUED" }, replayed: false });
    expect(value(await requeueIt(refundId, request)).replayed).toBe(true);
    const row = await refundOf(refundId);
    expect(row).toMatchObject({ state: "QUEUED", attention: null });
    expect(row.retry_reference).not.toBeNull();
    const event = await one("SELECT actor, actor_id, reason FROM app.refund_events WHERE refund_id = $1 AND event = 'requeue'", [refundId]);
    expect(event).toEqual({ actor: "operator", actor_id: "finance_1", reason: "BALANCE_TOPPED_UP" });

    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(refundId)).toMatchObject({ state: "SUBMITTED", attempt: 2 });
    sim.processOutgoing();
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await refundOf(refundId)).toMatchObject({ state: "CONFIRMED" });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect(value(await sim.verifyRefund(row.retry_reference)).amount).toEqual(ETB(99_900n));
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is refused while the provider may still make the old refund, for anything not waiting for a person, or if it changed meanwhile", async () => {
    const { refundId } = await failedRefund();
    const status = value(await sim.verifyRefund(refundId));
    const pending = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state: "pending" })) }) });
    expect(failure(await requeueIt(refundId, key(), pending))).toEqual({ code: "PROVIDER_STILL_HAS_IT" });
    const shifting = context({
      provider: providerLike({
        verifyRefund: async (reference) => {
          await db.owner.query("UPDATE app.refunds SET attempt = attempt + 1 WHERE id = $1", [refundId]);
          return sim.verifyRefund(reference);
        },
      }),
    });
    expect(failure(await requeueIt(refundId, key(), shifting))).toEqual({ code: "CHANGED_MEANWHILE" });
    expect(failure(await requeueIt("nope"))).toEqual({ code: "NOT_FOUND" });

    // The provider once said it holds this attempt; "never heard of it" now cannot be true, so it is not requeued (review of #123).
    const current = (await one("SELECT coalesce(retry_reference, id)::text AS reference FROM app.refunds WHERE id = $1", [refundId])).reference as string;
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = now() WHERE reference::text = $1", [current]);
    const forgetting = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "NOT_FOUND" })) }) });
    expect(failure(await requeueIt(refundId, key(), forgetting))).toEqual({ code: "PROVIDER_HAS_NO_RECORD" });
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = NULL WHERE reference::text = $1", [current]);

    // Never sent: requeued without asking the provider, under its own id.
    await db.owner.query("UPDATE app.refunds SET state = 'NEEDS_ATTENTION', attempt = 0, retry_reference = NULL WHERE id = $1", [refundId]);
    expect(value(await requeueIt(refundId)).response).toEqual({ refundId, state: "QUEUED" });
    expect(await refundOf(refundId)).toMatchObject({ retry_reference: null });
    expect(failure(await requeueIt(refundId))).toEqual({ code: "WRONG_REFUND_STATE", state: "QUEUED" });

    // Read while sent, then failed before the lock: the provider was never asked, so it is refused.
    const other = await failedRefund();
    await db.owner.query("UPDATE app.refunds SET state = 'SUBMITTED' WHERE id = $1", [other.refundId]);
    const pool = new pg.Pool({ connectionString: db.appUri, max: 3 });
    let flipped = false;
    const flipping = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!flipped && sql.includes("FROM app.refunds r JOIN app.deals d")) {
            flipped = true;
            await db.owner.query("UPDATE app.refunds SET state = 'NEEDS_ATTENTION' WHERE id = $1", [other.refundId]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    expect(failure(await requeueIt(other.refundId, key(), context({ pool: flipping })))).toEqual({ code: "CHANGED_MEANWHILE" });
    await pool.end();
  });

  it("an answer about an attempt that a person has replaced since is not booked", async () => {
    const { refundId } = await failedRefund();
    value(await requeueIt(refundId));
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    const current = (await refundOf(refundId)).retry_reference as string;
    const status: TransferStatus = { ...value(await sim.verifyRefund(current)), state: "succeeded" };
    const replaced = context({
      provider: providerLike({
        verifyRefund: async () => {
          await db.owner.query("UPDATE app.refunds SET retry_reference = uuidv7() WHERE id = $1", [refundId]);
          return ok(status);
        },
      }),
    });
    expect(await settleRefund(replaced, refundId)).toBe("mismatch");
    expect(await refundOf(refundId)).toMatchObject({ state: "SUBMITTED", attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
  });
});

describe("review of #27: a stale answer, or a request still on its way, can never lead to paying twice", () => {
  /** As if an unanswered request had gone out long enough ago that the provider can no longer make it. */
  const unansweredLongAgo = (table: "payouts" | "refunds", id: string) =>
    db.owner.query(`UPDATE app.${table} SET unanswered_at = now() - interval '3 minutes' WHERE id = $1`, [id]);

  it("a slow 'failed' answer about the old attempt cannot fail the new one, and no second requeue can follow", async () => {
    const { holdingId, payoutId } = await released();
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    sim.faults.transfers = "succeed";
    sim.takeDueCallbacks();

    // While this settle waits for its answer about the first attempt, everything else happens:
    let arrives: (() => Promise<unknown>) | null = null;
    const slow = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          const stale = await sim.verifyTransfer(reference);
          if (arrives === null) {
            // the poll books the failure, a person requeues it, and the new attempt goes out but its answer is lost.
            expect(await settlePayout(context(), payoutId)).toBe("failed");
            value(await requeue(payoutId));
            const losing = context({
              provider: providerLike({
                createTransfer: (input) => {
                  arrives = () => sim.createTransfer(input);
                  return Promise.resolve(err({ code: "UNAVAILABLE" }));
                },
              }),
            });
            expect(await sendPayout(losing, payoutId)).toBe("retry");
          }
          return stale;
        },
      }),
    });
    // Before the fix this booked the new attempt as failed, and a second requeue then paid the seller twice.
    expect(await settlePayout(slow, payoutId)).toBe("already_settled");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 2, attention: null });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect(failure(await requeue(payoutId))).toEqual({ code: "WRONG_PAYOUT_STATE", state: "SUBMITTED" });

    // The lost request reaches the provider after all, and is the one that pays the seller.
    await (arrives as unknown as () => Promise<unknown>)();
    sim.processOutgoing();
    // Its answer names the current reference; the payout id itself is now a reference given up, asked about as itself.
    expect(await settlePayout(context(), (await payoutOf(payoutId)).retry_reference)).toBe("confirmed");
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a requeue is refused while a request under the old reference may still arrive", async () => {
    const { payoutId } = await released();
    // The first request gets no answer; then the provider reports that reference as failed.
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    const failedStatus: TransferStatus = {
      reference: payoutId,
      providerReference: "x",
      state: "failed",
      amount: ETB(97_700n),
      charge: ETB(0n),
      failureReason: "refused",
    };
    const reporting = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok(failedStatus)) }) });
    expect(await settlePayout(reporting, payoutId)).toBe("failed");
    expect(failure(await requeue(payoutId, key(), reporting))).toEqual({ code: "REQUEST_MAY_STILL_ARRIVE" });
    // Once that time has passed, it can go out again.
    await unansweredLongAgo("payouts", payoutId);
    expect(value(await requeue(payoutId, key(), reporting)).response.state).toBe("QUEUED");
  });

  it("an odd answer about an old attempt holds the new one rather than marking it", async () => {
    const { payoutId } = await failedPayout();
    const status = value(await sim.verifyTransfer(payoutId));
    let done = false;
    const slow = context({
      provider: providerLike({
        verifyTransfer: async () => {
          if (!done) {
            done = true;
            // Meanwhile the attempt fails, is requeued under a new reference, and is sent.
            await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [payoutId]);
            value(await requeue(payoutId));
            await db.owner.query("UPDATE app.payouts SET state = 'SUBMITTED' WHERE id = $1", [payoutId]);
          }
          return ok({ ...status, amount: ETB(1n) });
        },
      }),
    });
    await db.owner.query("UPDATE app.payouts SET state = 'SUBMITTED' WHERE id = $1", [payoutId]);
    // An odd answer about an attempt replaced since may mean it was made: the payout is held, not merely noted.
    expect(await settlePayout(slow, payoutId)).toBe("mismatch");
    expect(await one("SELECT hold, attention FROM app.payouts WHERE id = $1", [payoutId])).toEqual({
      hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE",
      attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE",
    });
  });

  it("a payout already sent whose seller has no account now is held for a person, not dropped", async () => {
    const { seller, payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    const account = destinations.get(seller);
    destinations.delete(seller);
    await db.owner.query(
      "UPDATE app.outbox SET done_at = NULL, claimed_until = NULL, available_at = now() WHERE topic = 'payout.send' AND payload ->> 'payoutId' = $1",
      [payoutId],
    );
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "NO_DESTINATION" });
    const message = await one(
      "SELECT last_error, available_at > now() + interval '250 seconds' AS later FROM app.outbox WHERE topic = 'payout.send' AND payload ->> 'payoutId' = $1 AND done_at IS NULL",
      [payoutId],
    );
    expect(message).toEqual({ last_error: "HELD_FOR_A_PERSON", later: true });
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'payout.attention' AND payload ->> 'payoutId' = $1", [payoutId])).rows).toHaveLength(1);
    // Once the account is back, the send goes on.
    destinations.set(seller, account as NonNullable<typeof account>);
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  });

  it("a payout requeued while it was being read is not sent on what was read, and is tried again at once", async () => {
    const { seller, payoutId } = await failedPayout();
    value(await requeue(payoutId));
    const account = destinations.get(seller) as NonNullable<ReturnType<typeof destinations.get>>;
    let lookups = 0;
    // While this worker looks up the account, the payout is requeued again (a new reference).
    const meanwhile = context({
      destinations: {
        payoutDestinationOf: async () => {
          lookups += 1;
          await db.owner.query("UPDATE app.payouts SET retry_reference = uuidv7() WHERE id = $1", [payoutId]);
          return account;
        },
      },
    });
    expect(await sendPayout(meanwhile, payoutId)).toBe("changed");
    expect(lookups).toBe(1);
    // Nothing was recorded as sent, nothing went to the provider, and the claim is free.
    expect(await one("SELECT state, attempt, sender, unanswered_at FROM app.payouts WHERE id = $1", [payoutId])).toEqual({
      state: "QUEUED",
      attempt: 1,
      sender: null,
      unanswered_at: null,
    });
    // The next try reads it afresh and sends it.
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("a payout already sent with no account, which the provider never made, goes to a person who can requeue it", async () => {
    const { seller, holdingId, payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    const account = destinations.get(seller) as NonNullable<ReturnType<typeof destinations.get>>;
    destinations.delete(seller);
    // While the unanswered request may still arrive, it stays sent.
    expect(await sendPayout(context(), payoutId)).toBe("held");
    await unansweredLongAgo("payouts", payoutId);
    // Another worker takes it up while the provider is being asked: nothing is booked under it.
    const claiming = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          await db.owner.query("UPDATE app.payouts SET sender = uuidv7(), sender_until = now() + interval '1 minute' WHERE id = $1", [payoutId]);
          return sim.verifyTransfer(reference);
        },
      }),
    });
    expect(await sendPayout(claiming, payoutId)).toBe("held");
    await db.owner.query("UPDATE app.payouts SET sender = NULL, sender_until = NULL WHERE id = $1", [payoutId]);
    // Once it cannot, and the provider has never heard of it, the failure is booked and the money is owed again.
    expect(await sendPayout(context(), payoutId)).toBe("no_destination");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "NO_DESTINATION" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    destinations.set(seller, account);
    expect(value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "DESTINATION_FIXED" })).response.state).toBe("QUEUED");
    expect(await sendPayout(context(), payoutId)).toBe("submitted");

    // One the provider still shows as in progress stays sent.
    const other = await released();
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), other.payoutId)).toBe("submitted");
    const otherAccount = destinations.get(other.seller) as NonNullable<ReturnType<typeof destinations.get>>;
    destinations.delete(other.seller);
    await unansweredLongAgo("payouts", other.payoutId);
    expect(await sendPayout(context(), other.payoutId)).toBe("held");
    expect(await payoutOf(other.payoutId)).toMatchObject({ state: "SUBMITTED", attention: "NO_DESTINATION" });
    destinations.set(other.seller, otherAccount);
  });

  it("a 'made' answer about a replaced attempt holds the new one, and is never silent even if the new one was made too", async () => {
    // The new attempt is queued but not sent: it is parked, and nothing goes out.
    const first = await failedPayout();
    const status = value(await sim.verifyTransfer(first.payoutId));
    let once = false;
    const slow = (payoutId: string, after: () => Promise<unknown>) =>
      context({
        provider: providerLike({
          verifyTransfer: async () => {
            if (!once) {
              once = true;
              await after();
            }
            return ok({ ...status, reference: payoutId, state: "succeeded" });
          },
        }),
      });
    await db.owner.query("UPDATE app.payouts SET state = 'SUBMITTED' WHERE id = $1", [first.payoutId]);
    const queued = slow(first.payoutId, async () => {
      await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [first.payoutId]);
      value(await requeue(first.payoutId));
    });
    expect(await settlePayout(queued, first.payoutId)).toBe("mismatch");
    expect(await payoutOf(first.payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
    expect(await sendPayout(context(), first.payoutId)).toBe("nothing_to_do");

    // The new attempt was already made: both were, and a person is told.
    const second = await released();
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), second.payoutId)).toBe("submitted");
    once = false;
    const confirmed = slow(second.payoutId, () =>
      db.owner.query("UPDATE app.payouts SET retry_reference = uuidv7(), state = 'CONFIRMED' WHERE id = $1", [second.payoutId]),
    );
    expect(await settlePayout(confirmed, second.payoutId)).toBe("mismatch");
    expect(await payoutOf(second.payoutId)).toMatchObject({ state: "CONFIRMED", attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });

    // A held attempt already sent is never sent again.
    const third = await released();
    expect(await sendPayout(context(), third.payoutId)).toBe("submitted");
    await db.owner.query("UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now() WHERE id = $1", [
      third.payoutId,
    ]);
    expect(await sendPayout(context(), third.payoutId)).toBe("held");
    sim.faults.transfers = "succeed";
  });

  it("refunds: a held refund is never sent, a 'made' answer about a replaced attempt holds the new one, and a changed one is retried", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    const status = value(await sim.verifyRefund(refundId));
    let once = false;
    const slow = context({
      provider: providerLike({
        verifyRefund: async () => {
          if (!once) {
            once = true;
            await db.owner.query("UPDATE app.refunds SET state = 'QUEUED', retry_reference = uuidv7() WHERE id = $1", [refundId]);
          }
          return ok({ ...status, state: "succeeded" });
        },
      }),
    });
    expect(await settleRefund(slow, refundId)).toBe("mismatch");
    expect(await refundOf(refundId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
    await db.owner.query("UPDATE app.refunds SET state = 'SUBMITTED' WHERE id = $1", [refundId]);
    expect(await sendRefund(context(), refundId)).toBe("held");

    // Changed between the read and the lock: tried again at once, nothing sent.
    await db.owner.query("UPDATE app.refunds SET attention = NULL, hold = NULL, hold_reference = NULL, held_at = NULL, state = 'QUEUED' WHERE id = $1", [
      refundId,
    ]);
    const pool = new pg.Pool({ connectionString: db.appUri, max: 3 });
    let flipped = false;
    const flipping = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!flipped && sql.includes("FROM app.refunds r JOIN app.deals d")) {
            flipped = true;
            await db.owner.query("UPDATE app.refunds SET retry_reference = uuidv7() WHERE id = $1", [refundId]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    expect(await sendRefund(context({ pool: flipping }), refundId)).toBe("changed");
    await pool.end();
    sim.faults.transfers = "succeed";
  });

  it("the person who requeued a payout cannot also approve it, and approvers are told it waits for them", async () => {
    const big = await released({ price: { amount: "15000000", currency: "ETB" } });
    value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId }));
    clock.now = START + 48 * HOUR;
    sim.faults.transfers = "fail";
    await sendPayout(context(), big.payoutId);
    sim.processOutgoing();
    expect(await settlePayout(context(), big.payoutId)).toBe("failed");
    sim.faults.transfers = "succeed";
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");

    expect(value(await requeue(big.payoutId)).response.state).toBe("AWAITING_APPROVAL");
    expect((await takeOutbox(db.app, "test", 10, 0)).map((m) => m.topic)).toContain("payout.approval_needed");
    expect(failure(await approvePayout(context(), "finance_1", { idempotencyKey: key(), payoutId: big.payoutId }))).toEqual({ code: "SAME_PERSON" });
    expect(value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId })).response.state).toBe("APPROVED");
  });

  it("a bad idempotency key is refused before the provider is asked anything", async () => {
    const { payoutId } = await failedPayout();
    let asked = 0;
    const counting = context({
      provider: providerLike({
        verifyTransfer: (reference) => {
          asked += 1;
          return sim.verifyTransfer(reference);
        },
        verifyRefund: (reference) => {
          asked += 1;
          return sim.verifyRefund(reference);
        },
      }),
    });
    expect(failure(await requeue(payoutId, "", counting))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await requeueRefund(counting, "finance_1", { idempotencyKey: "x".repeat(201), refundId: payoutId, reason: "BALANCE_TOPPED_UP" }))).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
    expect(asked).toBe(0);
  });

  it("refunds: a slow 'failed' answer cannot fail the new attempt, and a requeue waits for a request that may still arrive", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    sim.faults.transfers = "fail";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    sim.faults.transfers = "succeed";

    let sentAgain = false;
    const slow = context({
      provider: providerLike({
        verifyRefund: async (reference) => {
          const stale = await sim.verifyRefund(reference);
          if (!sentAgain) {
            sentAgain = true;
            expect(await settleRefund(context(), refundId)).toBe("failed");
            value(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
            const losing = context({ provider: providerLike({ createRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) });
            expect(await sendRefund(losing, refundId)).toBe("retry");
          }
          return stale;
        },
      }),
    });
    expect(await settleRefund(slow, refundId)).toBe("already_settled");
    expect(await refundOf(refundId)).toMatchObject({ state: "SUBMITTED", attempt: 2 });
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(0n);

    // Booked as failed by the provider's own answer while that request may still arrive: requeue waits.
    const failedStatus: TransferStatus = { ...value(await sim.verifyRefund(refundId)), state: "failed" };
    const current = (await refundOf(refundId)).retry_reference as string;
    const reporting = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...failedStatus, reference: current })) }) });
    expect(await settleRefund(reporting, current)).toBe("failed");
    expect(failure(await requeueRefund(reporting, "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }))).toEqual({
      code: "REQUEST_MAY_STILL_ARRIVE",
    });
    await unansweredLongAgo("refunds", refundId);
    expect(value(await requeueRefund(reporting, "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" })).response.state).toBe("QUEUED");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("review of #30: a hold is a hold", () => {
  const unansweredLongAgo = (table: "payouts" | "refunds", id: string) =>
    db.owner.query(`UPDATE app.${table} SET unanswered_at = now() - interval '3 minutes' WHERE id = $1`, [id]);
  const holdOf = (payoutId: string) => one("SELECT hold, hold_reference::text AS hold_reference, attention FROM app.payouts WHERE id = $1", [payoutId]);

  /** A payout that failed and was requeued (R2), while a slow answer says the first attempt (R1) was made after all. */
  async function heldAfterRequeue(change: Parameters<typeof released>[0] = {}) {
    const deal = await released(change);
    const r1 = deal.payoutId;
    sim.faults.transfers = "stay_pending";
    // Past any payout delay.
    clock.now += 48 * HOUR;
    if ((await payoutOf(deal.payoutId)).state === "AWAITING_APPROVAL")
      value(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: deal.payoutId }));
    expect(await sendPayout(context(), deal.payoutId)).toBe("submitted");
    const status = value(await sim.verifyTransfer(r1));
    let once = false;
    const slow = context({
      provider: providerLike({
        verifyTransfer: async () => {
          if (!once) {
            once = true;
            // Meanwhile its failure is booked and a person requeues it, the provider saying then that it was not made.
            await db.owner.query("UPDATE app.payouts SET state = 'NEEDS_ATTENTION' WHERE id = $1", [deal.payoutId]);
            const saysFailed = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, state: "failed" })) }) });
            value(await requeue(deal.payoutId, key(), saysFailed));
          }
          return ok({ ...status, state: "succeeded" });
        },
      }),
    });
    expect(await settlePayout(slow, deal.payoutId)).toBe("mismatch");
    sim.faults.transfers = "succeed";
    return { ...deal, r1 };
  }

  it("a hold records which attempt the provider said was made, stops every send, and is never overwritten by a later mark", async () => {
    const { payoutId, r1, seller } = await heldAfterRequeue();
    expect(await holdOf(payoutId)).toEqual({
      hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE",
      hold_reference: r1,
      attention: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE",
    });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION" });
    // A later mark (here: no account) changes the attention note, never the hold, and nothing is sent.
    await db.owner.query("UPDATE app.payouts SET state = 'SUBMITTED' WHERE id = $1", [payoutId]);
    const account = destinations.get(seller) as NonNullable<ReturnType<typeof destinations.get>>;
    destinations.delete(seller);
    expect(await sendPayout(context(), payoutId)).toBe("held");
    destinations.set(seller, account);
    await db.owner.query("UPDATE app.payouts SET attention = 'SOMETHING_ELSE' WHERE id = $1", [payoutId]);
    expect(await sendPayout(context(), payoutId)).toBe("held");
    expect((await holdOf(payoutId)).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");
  });

  it("a held payout can be neither requeued nor approved; a hold landing while it awaits approval parks it", async () => {
    const plain = await heldAfterRequeue();
    expect(failure(await requeue(plain.payoutId))).toEqual({ code: "HELD" });

    const big = await heldAfterRequeue({ price: { amount: "15000000", currency: "ETB" } });
    // It was waiting for approval when the hold landed: it is parked for a person, not left to be approved.
    expect(await payoutOf(big.payoutId)).toMatchObject({ state: "NEEDS_ATTENTION" });
    expect(failure(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId }))).toEqual({
      code: "WRONG_PAYOUT_STATE",
      state: "NEEDS_ATTENTION",
    });
    // Approval of a held payout is refused even in the state that allows approval.
    await db.owner.query("UPDATE app.payouts SET state = 'AWAITING_APPROVAL' WHERE id = $1", [big.payoutId]);
    expect(failure(await approvePayout(context(), "finance_2", { idempotencyKey: key(), payoutId: big.payoutId }))).toEqual({ code: "HELD" });
  });

  it("a hold is lifted only once the provider no longer says the earlier attempt was made; then the payout can be requeued", async () => {
    const { payoutId, r1 } = await heldAfterRequeue();
    const lift = (ctx = context(), idempotencyKey = key()) => liftPayoutHold(ctx, "finance_1", { idempotencyKey, payoutId });
    const status = value(await sim.verifyTransfer(r1));
    const saying = (state: TransferStatus["state"]) => context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, state })) }) });
    // The provider still says it was made: the money went out under it, and the payout stays held.
    expect(failure(await lift(saying("succeeded")))).toEqual({ code: "PROVIDER_STILL_HAS_IT" });
    expect(failure(await lift(context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) })))).toEqual({
      code: "PROVIDER_UNAVAILABLE",
    });
    expect(failure(await lift("x" as never, ""))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    // Reconciled: the provider now says it was not made.
    const request = key();
    expect(value(await lift(saying("failed"), request)).response).toEqual({ payoutId, state: "NEEDS_ATTENTION" });
    expect(value(await lift(saying("failed"), request)).replayed).toBe(true);
    expect(await holdOf(payoutId)).toEqual({ hold: null, hold_reference: null, attention: null });
    expect(await one("SELECT actor, actor_id, reason FROM app.payout_events WHERE payout_id = $1 AND event = 'lift_hold'", [payoutId])).toEqual({
      actor: "operator",
      actor_id: "finance_1",
      reason: "PROVIDER_CONFIRMED_NOT_MADE",
    });
    expect(failure(await lift(saying("failed")))).toEqual({ code: "NOT_HELD" });
    expect(failure(await liftPayoutHold(context(), "finance_1", { idempotencyKey: key(), payoutId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    expect(value(await requeue(payoutId)).response.state).toBe("QUEUED");
  });

  it("a hold changed while it was being lifted is not lifted on the old check", async () => {
    const { payoutId } = await heldAfterRequeue();
    const shifting = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          await db.owner.query("UPDATE app.payouts SET hold_reference = uuidv7() WHERE id = $1", [payoutId]);
          return sim.verifyTransfer(reference);
        },
      }),
    });
    expect(failure(await liftPayoutHold(shifting, "finance_1", { idempotencyKey: key(), payoutId }))).toEqual({ code: "CHANGED_MEANWHILE" });
  });

  it("a claim left by a worker that died does not stop a payout the provider never made from going to a person", async () => {
    const { seller, payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await db.owner.query("UPDATE app.payouts SET sender = uuidv7(), sender_until = now() - interval '10 minutes' WHERE id = $1", [payoutId]);
    await unansweredLongAgo("payouts", payoutId);
    const account = destinations.get(seller) as NonNullable<ReturnType<typeof destinations.get>>;
    destinations.delete(seller);
    expect(await sendPayout(context(), payoutId)).toBe("no_destination");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION" });
    destinations.set(seller, account);
  });

  it("a payout sent by another worker while this one asked the provider is not booked as never made", async () => {
    const { seller, payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await unansweredLongAgo("payouts", payoutId);
    const account = destinations.get(seller) as NonNullable<ReturnType<typeof destinations.get>>;
    destinations.delete(seller);
    sim.faults.transfers = "stay_pending";
    const racing = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          const answer = await sim.verifyTransfer(reference);
          // The account is back for another worker, which sends it before this one locks.
          destinations.set(seller, account);
          expect(await sendPayout(context(), payoutId)).toBe("submitted");
          destinations.delete(seller);
          return answer;
        },
      }),
    });
    expect(await sendPayout(racing, payoutId)).toBe("held");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "SUBMITTED" });
    destinations.set(seller, account);
    sim.faults.transfers = "succeed";
  });

  it("refunds: a hold stops sends and requeues, and is lifted only once the provider no longer says the earlier attempt was made", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    const status = value(await sim.verifyRefund(refundId));
    let once = false;
    const slow = context({
      provider: providerLike({
        verifyRefund: async () => {
          if (!once) {
            once = true;
            await db.owner.query("UPDATE app.refunds SET state = 'NEEDS_ATTENTION' WHERE id = $1", [refundId]);
            const saysFailed = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state: "failed" })) }) });
            value(await requeueRefund(saysFailed, "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
          }
          return ok({ ...status, state: "succeeded" });
        },
      }),
    });
    expect(await settleRefund(slow, refundId)).toBe("mismatch");
    expect(await one("SELECT state, hold, hold_reference::text AS made FROM app.refunds WHERE id = $1", [refundId])).toEqual({
      state: "NEEDS_ATTENTION",
      hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE",
      made: refundId,
    });
    expect(failure(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }))).toEqual({ code: "HELD" });
    await db.owner.query("UPDATE app.refunds SET state = 'QUEUED' WHERE id = $1", [refundId]);
    expect(await sendRefund(context(), refundId)).toBe("held");
    await db.owner.query("UPDATE app.refunds SET state = 'NEEDS_ATTENTION' WHERE id = $1", [refundId]);

    const lift = (state: TransferStatus["state"], idempotencyKey = key()) =>
      liftRefundHold(context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state })) }) }), "finance_1", {
        idempotencyKey,
        refundId,
      });
    expect(failure(await lift("pending"))).toEqual({ code: "PROVIDER_STILL_HAS_IT" });
    expect(failure(await liftRefundHold(context(), "finance_1", { idempotencyKey: "", refundId }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await liftRefundHold(context(), "finance_1", { idempotencyKey: key(), refundId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    const shifting = context({
      provider: providerLike({
        verifyRefund: async () => {
          await db.owner.query("UPDATE app.refunds SET hold_reference = uuidv7() WHERE id = $1", [refundId]);
          return ok({ ...status, state: "failed" });
        },
      }),
    });
    expect(failure(await liftRefundHold(shifting, "finance_1", { idempotencyKey: key(), refundId }))).toEqual({ code: "CHANGED_MEANWHILE" });
    await db.owner.query("UPDATE app.refunds SET hold_reference = id WHERE id = $1", [refundId]);
    expect(value(await lift("failed")).response).toEqual({ refundId, state: "NEEDS_ATTENTION" });
    expect(failure(await lift("failed"))).toEqual({ code: "NOT_HELD" });
    sim.faults.transfers = "succeed";
  });
});

describe("review of #30: a hold landing between a read and a lock", () => {
  /** A pool on which a hold lands on the row just after the worker has read it. */
  function holdingAfterRead(table: "payouts" | "refunds", id: string) {
    const pool = new pg.Pool({ connectionString: db.appUri, max: 3 });
    let landed = false;
    const proxy = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!landed && sql.includes(table === "payouts" ? "FROM app.payouts p JOIN app.deals d" : "FROM app.refunds r JOIN app.deals d")) {
            landed = true;
            await db.owner.query(`UPDATE app.${table} SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now() WHERE id = $1`, [
              id,
            ]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    return { ctx: context({ pool: proxy }), end: () => pool.end() };
  }

  it("is seen under the lock, and nothing is sent", async () => {
    const { payoutId } = await released();
    const racing = holdingAfterRead("payouts", payoutId);
    expect(await sendPayout(racing.ctx, payoutId)).toBe("held");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "QUEUED", attempt: 0 });
    await racing.end();

    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    const refundRace = holdingAfterRead("refunds", refundId);
    expect(await sendRefund(refundRace.ctx, refundId)).toBe("held");
    expect(await refundOf(refundId)).toMatchObject({ state: "QUEUED", attempt: 0 });
    await refundRace.end();
  });
});
