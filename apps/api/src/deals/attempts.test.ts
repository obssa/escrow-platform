import { err, ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { TransferStatus } from "@escrow/payments";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { liftRefundHold, requeueRefund, resolveRefundHoldAsMade, sendRefund, settleRefund } from "./refund-flow.js";
import {
  acceptDelivery,
  liftPayoutHold,
  markDelivered,
  pollSubmittedPayouts,
  requeuePayout,
  resolvePayoutHoldAsMade,
  sendPayout,
  setPayoutsPaused,
  settlePayout,
} from "./release-flow.js";
import { processInbox } from "./worker.js";

/**
 * Every reference a payout or refund was sent under is remembered, and a given-up one is watched: a "made" answer
 * about it, whenever it comes, holds the payout or refund; and a person can resolve a hold either way (review of #31).
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, agreed, key, providerLike } = kit;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };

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
  // Earlier tests' stuck payouts and watched references stay out of these tests' polls.
  await db.owner.query("UPDATE app.payouts SET asked_at = now() + interval '1 year' WHERE state = 'SUBMITTED'");
  await db.owner.query("UPDATE app.refunds SET asked_at = now() + interval '1 year' WHERE state = 'SUBMITTED'");
  await db.owner.query("UPDATE app.transfer_attempts SET watch_until = NULL");
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const payoutOf = (payoutId: string) =>
  one(
    "SELECT state, attempt, hold, hold_reference::text AS hold_reference, attention, coalesce(retry_reference, id)::text AS reference FROM app.payouts WHERE id = $1",
    [payoutId],
  );
const unansweredLongAgo = (table: "payouts" | "refunds", id: string) =>
  db.owner.query(`UPDATE app.${table} SET unanswered_at = now() - interval '3 minutes' WHERE id = $1`, [id]);

/** A payout whose first attempt (R1) failed and was requeued; the second (R2) was sent and is in progress. */
async function requeuedPayout(r2: "pending" | "never_arrived" = "pending") {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
  sim.faults.transfers = "stay_pending";
  expect(await sendPayout(context(), payoutId)).toBe("submitted");
  const r1Status = value(await sim.verifyTransfer(payoutId));
  // The provider reports this payout's first attempt as failed (and only this one: other payouts are left alone).
  const saysFailed = context({
    provider: providerLike({
      verifyTransfer: (reference) => (reference === payoutId ? Promise.resolve(ok({ ...r1Status, state: "failed" as const })) : sim.verifyTransfer(reference)),
    }),
  });
  expect(await settlePayout(saysFailed, payoutId)).toBe("failed");
  value(await requeuePayout(saysFailed, "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" }));
  if (r2 === "never_arrived") Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
  expect(await sendPayout(context(), payoutId)).toBe(r2 === "never_arrived" ? "retry" : "submitted");
  sim.faults.transfers = "succeed";
  sim.takeDueCallbacks();
  return { ...deal, payoutId, r1: payoutId, r2: (await payoutOf(payoutId)).reference as string, r1Status, saysFailed };
}

/** A provider that now says R1 was made, and answers everything else as the simulator does. */
const sayingMade = (r1: string, status: TransferStatus, r2Answer?: "not_found") =>
  context({
    provider: providerLike({
      verifyTransfer: (reference) => {
        if (reference === r1) return Promise.resolve(ok({ ...status, state: "succeeded" as const }));
        if (r2Answer === "not_found") return Promise.resolve(err({ code: "NOT_FOUND" as const }));
        return sim.verifyTransfer(reference);
      },
    }),
  });

describe("a given-up reference is still watched", () => {
  it("a late callback saying the first attempt was made after all holds the payout, and nothing more is sent", async () => {
    const { payoutId, r1, r1Status } = await requeuedPayout();
    const late = sim.forgeCallback("transfer", r1, "kit-secret");
    await receiveProviderCallback(context(), late.rawBody, late.headers);
    expect(await processInbox(sayingMade(r1, r1Status), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE", hold_reference: r1 });
    expect(await sendPayout(context(), payoutId)).toBe("held");
  });

  it("the poll asks about given-up references too, each in turn, and a definite 'failed' ends the watch", async () => {
    const { payoutId, r1, saysFailed } = await requeuedPayout();
    expect((await one("SELECT watch_until IS NOT NULL AS watched FROM app.transfer_attempts WHERE reference = $1", [r1])).watched).toBe(true);
    // The provider says it failed: the watch ends, and nothing is held.
    await pollSubmittedPayouts(saysFailed, 4);
    expect((await one("SELECT watch_until FROM app.transfer_attempts WHERE reference = $1", [r1])).watch_until).toBeNull();
    expect((await payoutOf(payoutId)).hold).toBeNull();

    // Another one, whose first attempt the provider later says was made: the poll finds it.
    const second = await requeuedPayout();
    await db.owner.query("UPDATE app.payouts SET asked_at = now() + interval '1 year' WHERE state = 'SUBMITTED'");
    const polled = await pollSubmittedPayouts(sayingMade(second.r1, second.r1Status), 4);
    expect(polled.mismatch).toBe(1);
    expect((await payoutOf(second.payoutId)).hold_reference).toBe(second.r1);
  });

  it("payouts still sent and unconfirmed are asked about in turn, so stuck ones cannot fill every poll", async () => {
    const a = await requeuedPayout();
    const b = await requeuedPayout();
    await db.owner.query("UPDATE app.payouts SET asked_at = NULL WHERE id = ANY($1)", [[a.payoutId, b.payoutId]]);
    const asked: string[] = [];
    const counting = context({
      provider: providerLike({
        verifyTransfer: (reference) => {
          asked.push(reference);
          return sim.verifyTransfer(reference);
        },
      }),
    });
    await pollSubmittedPayouts(counting, 1);
    await pollSubmittedPayouts(counting, 1);
    expect(asked.filter((r) => r === a.r2 || r === b.r2).sort()).toEqual([a.r2, b.r2].sort());
  });
});

describe("resolving a hold as made", () => {
  it("the first attempt paid the seller and the second was never made: the payout is booked as paid, once", async () => {
    const { payoutId, r1, r1Status, holdingId, deal } = await requeuedPayout("never_arrived");
    await unansweredLongAgo("payouts", payoutId);
    const provider = sayingMade(r1, r1Status, "not_found");
    expect(await settlePayout(provider, r1)).toBe("mismatch");
    expect((await payoutOf(payoutId)).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");

    const request = key();
    const resolved = value(await resolvePayoutHoldAsMade(provider, "finance_1", { idempotencyKey: request, payoutId }));
    expect(resolved.response).toEqual({ payoutId, state: "CONFIRMED" });
    expect(value(await resolvePayoutHoldAsMade(provider, "finance_1", { idempotencyKey: request, payoutId })).replayed).toBe(true);
    expect(await payoutOf(payoutId)).toMatchObject({ state: "CONFIRMED", hold: null, attention: null });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("COMPLETED");
    // The second attempt is given up and watched, in case it is ever made too.
    expect(
      (
        await one(
          "SELECT given_up_at IS NOT NULL AS given_up FROM app.transfer_attempts WHERE reference = (SELECT retry_reference FROM app.payouts WHERE id = $1)",
          [payoutId],
        )
      ).given_up,
    ).toBe(true);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a held payout parked before it was sent again is booked as paid too", async () => {
    // The first attempt failed and was requeued, but the second has not been sent yet.
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("failed");
    sim.faults.transfers = "succeed";
    value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" }));
    const r1Status = value(await sim.verifyTransfer(payoutId));
    // Then the provider says the first attempt was made after all: the queued second attempt is parked and held.
    const provider = sayingMade(payoutId, r1Status);
    expect(await settlePayout(provider, payoutId)).toBe("mismatch");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
    expect(await balanceOf(db.app, accounts.sellerPayable(deal.holdingId))).toBe(97_700n);

    expect(value(await resolvePayoutHoldAsMade(provider, "finance_1", { idempotencyKey: key(), payoutId })).response.state).toBe("CONFIRMED");
    expect(await balanceOf(db.app, accounts.sellerPayable(deal.holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.deal.id])).state).toBe("COMPLETED");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is refused unless the provider confirms the first attempt, the later one cannot be made, and nothing changed", async () => {
    const { payoutId, r1, r1Status } = await requeuedPayout("never_arrived");
    const resolve = (ctx = context(), idempotencyKey = key()) => resolvePayoutHoldAsMade(ctx, "finance_1", { idempotencyKey, payoutId });
    expect(failure(await resolve(sayingMade(r1, r1Status)))).toEqual({ code: "NOT_HELD" });
    await db.owner.query("UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = $2, held_at = now() WHERE id = $1", [
      payoutId,
      r1,
    ]);
    // The provider does not confirm it: lift the hold instead.
    expect(failure(await resolve(context()))).toEqual({ code: "PROVIDER_DOES_NOT_CONFIRM" });
    // The later attempt may still be made (a request without an answer went out just now).
    expect(failure(await resolve(sayingMade(r1, r1Status, "not_found")))).toEqual({ code: "LATER_ATTEMPT_MAY_BE_MADE" });
    expect(failure(await resolve(context(), ""))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await resolvePayoutHoldAsMade(context(), "finance_1", { idempotencyKey: key(), payoutId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    const shifting = context({
      provider: providerLike({
        verifyTransfer: async (reference) => {
          await db.owner.query("UPDATE app.payouts SET requests = requests + 1 WHERE id = $1", [payoutId]);
          return reference === r1 ? ok({ ...r1Status, state: "succeeded" as const }) : err({ code: "NOT_FOUND" as const });
        },
      }),
    });
    expect(failure(await resolve(shifting))).toEqual({ code: "CHANGED_MEANWHILE" });
    // Both were made: the money went out twice; not something this can resolve.
    await db.owner.query("UPDATE app.payouts SET state = 'CONFIRMED' WHERE id = $1", [payoutId]);
    expect(failure(await resolve(sayingMade(r1, r1Status, "not_found")))).toEqual({ code: "WRONG_PAYOUT_STATE", state: "CONFIRMED" });
  });

  it("never lifts a hold on a provider that now has no record of an attempt it said was made", async () => {
    const { payoutId, r1, saysFailed } = await requeuedPayout();
    await db.owner.query("UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = $2, held_at = now() WHERE id = $1", [
      payoutId,
      r1,
    ]);
    const noRecord = context({
      provider: providerLike({
        verifyTransfer: (reference) => (reference === r1 ? Promise.resolve(err({ code: "NOT_FOUND" as const })) : sim.verifyTransfer(reference)),
      }),
    });
    expect(failure(await liftPayoutHold(noRecord, "finance_1", { idempotencyKey: key(), payoutId }))).toEqual({ code: "PROVIDER_HAS_NO_RECORD" });
    expect(await payoutOf(payoutId)).toMatchObject({ hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" });
    // Only a reported failure lifts it.
    value(await liftPayoutHold(saysFailed, "finance_1", { idempotencyKey: key(), payoutId }));
    expect(await payoutOf(payoutId)).toMatchObject({ hold: null });
  });

  it("lifting a hold leaves any other note in place", async () => {
    const { payoutId, r1, saysFailed } = await requeuedPayout();
    await db.owner.query(
      "UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = $2, held_at = now(), attention = 'NO_DESTINATION' WHERE id = $1",
      [payoutId, r1],
    );
    value(await liftPayoutHold(saysFailed, "finance_1", { idempotencyKey: key(), payoutId }));
    expect(await payoutOf(payoutId)).toMatchObject({ hold: null, attention: "NO_DESTINATION" });
  });
});

describe("refunds", () => {
  async function requeuedRefund(r2: "pending" | "never_arrived" = "pending") {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId, ETB(99_900n));
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
    sim.faults.transfers = "fail";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("failed");
    sim.faults.transfers = "stay_pending";
    value(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
    if (r2 === "never_arrived") Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendRefund(context(), refundId)).toBe(r2 === "never_arrived" ? "retry" : "submitted");
    sim.faults.transfers = "succeed";
    sim.takeDueCallbacks();
    const status = value(await sim.verifyRefund(refundId));
    const made = (r2Answer?: "not_found") =>
      context({
        provider: providerLike({
          verifyRefund: (reference) => {
            if (reference === refundId) return Promise.resolve(ok({ ...status, state: "succeeded" as const }));
            if (r2Answer === "not_found") return Promise.resolve(err({ code: "NOT_FOUND" as const }));
            return sim.verifyRefund(reference);
          },
        }),
      });
    return { refundId, paymentId: payment.paymentId, made };
  }
  const refundOf = (refundId: string) =>
    one("SELECT state, hold, hold_reference::text AS hold_reference, attention FROM app.refunds WHERE id = $1", [refundId]);

  it("a late 'made' answer about a given-up reference holds the refund; the watch also ends on 'failed'", async () => {
    const { refundId, made } = await requeuedRefund();
    expect(await settleRefund(made(), refundId)).toBe("mismatch");
    expect(await refundOf(refundId)).toMatchObject({ hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE", hold_reference: refundId });
    expect(await sendRefund(context(), refundId)).toBe("held");

    const other = await requeuedRefund();
    expect(await settleRefund(context(), other.refundId)).toBe("already_settled");
    expect((await one("SELECT watch_until FROM app.transfer_attempts WHERE reference = $1", [other.refundId])).watch_until).toBeNull();
  });

  it("resolving as made books the refund as returned once; lifting leaves other notes; and it is refused when unsafe", async () => {
    const { refundId, paymentId, made } = await requeuedRefund("never_arrived");
    await unansweredLongAgo("refunds", refundId);
    expect(await settleRefund(made("not_found"), refundId)).toBe("mismatch");
    expect(failure(await resolveRefundHoldAsMade(context(), "finance_1", { idempotencyKey: key(), refundId }))).toEqual({ code: "PROVIDER_DOES_NOT_CONFIRM" });
    expect(failure(await resolveRefundHoldAsMade(context(), "finance_1", { idempotencyKey: "", refundId }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await resolveRefundHoldAsMade(context(), "finance_1", { idempotencyKey: key(), refundId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    expect(value(await resolveRefundHoldAsMade(made("not_found"), "finance_1", { idempotencyKey: key(), refundId })).response).toEqual({
      refundId,
      state: "CONFIRMED",
    });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.refundInTransit(refundId))).toBe(0n);
    expect(failure(await resolveRefundHoldAsMade(made("not_found"), "finance_1", { idempotencyKey: key(), refundId }))).toEqual({ code: "NOT_HELD" });
    // A later callback or question about the attempt that gave the money back finds the confirmed refund: no new hold.
    expect(await settleRefund(made("not_found"), refundId)).toBe("already_settled");
    expect(await refundOf(refundId)).toMatchObject({ state: "CONFIRMED", hold: null });
    expect((await checkLedger(db.app)).ok).toBe(true);

    const second = await requeuedRefund("never_arrived");
    await db.owner.query(
      "UPDATE app.refunds SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now(), attention = 'OTHER_NOTE' WHERE id = $1",
      [second.refundId],
    );
    expect(failure(await resolveRefundHoldAsMade(second.made("not_found"), "finance_1", { idempotencyKey: key(), refundId: second.refundId }))).toEqual({
      code: "LATER_ATTEMPT_MAY_BE_MADE",
    });
    await db.owner.query("UPDATE app.refunds SET requests = requests + 1 WHERE id = $1", [second.refundId]);
    const shifting = context({
      provider: providerLike({
        verifyRefund: async (reference) => {
          await db.owner.query("UPDATE app.refunds SET requests = requests + 1 WHERE id = $1", [second.refundId]);
          return sim.verifyRefund(reference);
        },
      }),
    });
    expect(failure(await resolveRefundHoldAsMade(shifting, "finance_1", { idempotencyKey: key(), refundId: second.refundId }))).toEqual({
      code: "CHANGED_MEANWHILE",
    });
    await db.owner.query("UPDATE app.refunds SET state = 'CONFIRMED' WHERE id = $1", [second.refundId]);
    await unansweredLongAgo("refunds", second.refundId);
    expect(failure(await resolveRefundHoldAsMade(second.made("not_found"), "finance_1", { idempotencyKey: key(), refundId: second.refundId }))).toEqual({
      code: "WRONG_REFUND_STATE",
      state: "CONFIRMED",
    });
    await db.owner.query("UPDATE app.refunds SET state = 'NEEDS_ATTENTION' WHERE id = $1", [second.refundId]);
    const status = value(await sim.verifyRefund(second.refundId));
    const failedNow = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state: "failed" as const })) }) });
    // No record of an attempt it said was made does not lift the hold (security review, 1 Dec 2026); a reported failure does.
    const noRecord = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "NOT_FOUND" as const })) }) });
    expect(failure(await liftRefundHold(noRecord, "finance_1", { idempotencyKey: key(), refundId: second.refundId }))).toEqual({
      code: "PROVIDER_HAS_NO_RECORD",
    });
    value(await liftRefundHold(failedNow, "finance_1", { idempotencyKey: key(), refundId: second.refundId }));
    expect(await refundOf(second.refundId)).toMatchObject({ hold: null, attention: "OTHER_NOTE" });
  });
});

describe("the remaining corners", () => {
  it("a given-up reference still in progress is asked again later; one of the other mode is not this worker's", async () => {
    const { payoutId, r1, r1Status } = await requeuedPayout();
    const pending = context({
      provider: providerLike({
        verifyTransfer: (reference) => (reference === r1 ? Promise.resolve(ok({ ...r1Status, state: "pending" as const })) : sim.verifyTransfer(reference)),
      }),
    });
    expect(await settlePayout(pending, r1)).toBe("already_settled");
    expect((await one("SELECT watch_until IS NOT NULL AS watched FROM app.transfer_attempts WHERE reference = $1", [r1])).watched).toBe(true);
    expect((await payoutOf(payoutId)).hold).toBeNull();
    expect(await settlePayout(context({ mode: "live" }), r1)).toBe("unknown");
  });

  it("a hold on the attempt the payout is still on is resolved without giving up any other reference", async () => {
    // The first attempt's failure was booked, and then the provider said it was made: held on its own reference.
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("failed");
    sim.faults.transfers = "succeed";
    await db.owner.query("UPDATE app.payouts SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now() WHERE id = $1", [
      payoutId,
    ]);
    const status = value(await sim.verifyTransfer(payoutId));
    const provider = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, state: "succeeded" as const })) }) });
    expect(value(await resolvePayoutHoldAsMade(provider, "finance_1", { idempotencyKey: key(), payoutId })).response.state).toBe("CONFIRMED");
    // Its failure gave the reference up, to be watched; booked now as the attempt that paid, the watch ends.
    expect((await one("SELECT watch_until FROM app.transfer_attempts WHERE reference = $1", [payoutId])).watch_until).toBeNull();
    expect(await balanceOf(db.app, accounts.sellerPayable(deal.holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a held refund parked before it was sent again is booked as returned once", async () => {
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
    value(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
    const status = value(await sim.verifyRefund(refundId));
    const made = context({
      provider: providerLike({
        verifyRefund: (reference) => (reference === refundId ? Promise.resolve(ok({ ...status, state: "succeeded" as const })) : sim.verifyRefund(reference)),
      }),
    });
    expect(await settleRefund(made, refundId)).toBe("mismatch");
    expect((await one("SELECT state, hold FROM app.refunds WHERE id = $1", [refundId])).state).toBe("NEEDS_ATTENTION");
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(99_900n);
    expect(value(await resolveRefundHoldAsMade(made, "finance_1", { idempotencyKey: key(), refundId })).response.state).toBe("CONFIRMED");
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.refundInTransit(refundId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("the refund corners", () => {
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
    return { refundId, paymentId: payment.paymentId, status: value(await sim.verifyRefund(refundId)) };
  }

  it("an odd answer about a refund attempt replaced while it was asked about holds the refund", async () => {
    const { refundId, status } = await failedRefund();
    value(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
    sim.faults.transfers = "stay_pending";
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.faults.transfers = "succeed";
    const current = (await one("SELECT retry_reference::text AS r FROM app.refunds WHERE id = $1", [refundId])).r as string;
    let once = false;
    const replacing = context({
      provider: providerLike({
        verifyRefund: async () => {
          if (!once) {
            once = true;
            await db.owner.query("UPDATE app.refunds SET retry_reference = uuidv7() WHERE id = $1", [refundId]);
          }
          return ok({ ...status, reference: current, amount: ETB(1n) });
        },
      }),
    });
    expect(await settleRefund(replacing, current)).toBe("mismatch");
    expect((await one("SELECT hold FROM app.refunds WHERE id = $1", [refundId])).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");
    // A given-up reference of another mode is not this worker's.
    expect(await settleRefund(context({ mode: "live" }), refundId)).toBe("unknown");
  });

  it("a hold on the refund attempt it is still on is resolved without giving up another reference", async () => {
    const { refundId, paymentId, status } = await failedRefund();
    await db.owner.query("UPDATE app.refunds SET hold = 'PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE', hold_reference = id, held_at = now() WHERE id = $1", [
      refundId,
    ]);
    const made = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state: "succeeded" as const })) }) });
    expect(value(await resolveRefundHoldAsMade(made, "finance_1", { idempotencyKey: key(), refundId })).response.state).toBe("CONFIRMED");
    expect((await one("SELECT watch_until FROM app.transfer_attempts WHERE reference = $1", [refundId])).watch_until).toBeNull();
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("review of #33: watching after a resolve, outages, and races", () => {
  it("once a hold is resolved as made, neither the poll nor a later callback about that attempt brings the hold back", async () => {
    const { payoutId, r1, r1Status } = await requeuedPayout("never_arrived");
    await unansweredLongAgo("payouts", payoutId);
    const provider = sayingMade(r1, r1Status, "not_found");
    expect(await settlePayout(provider, r1)).toBe("mismatch");
    value(await resolvePayoutHoldAsMade(provider, "finance_1", { idempotencyKey: key(), payoutId }));
    await db.owner.query("UPDATE app.transfer_attempts SET watch_asked_at = NULL");
    await pollSubmittedPayouts(provider, 4);
    expect(await payoutOf(payoutId)).toMatchObject({ state: "CONFIRMED", hold: null });
    // The provider sends one more callback about the attempt that paid (a resend, or a second event).
    const again = sim.forgeCallback("transfer", r1, "kit-secret");
    await receiveProviderCallback(context(), again.rawBody, again.headers);
    expect(await processInbox(provider, pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await settlePayout(provider, r1)).toBe("already_settled");
    expect(await payoutOf(payoutId)).toMatchObject({ state: "CONFIRMED", hold: null, attention: null });
  });

  it("a late 'made' about the attempt whose failure was booked holds the payout, so a person can resolve it", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.faults.transfers = "succeed";
    const status = value(await sim.verifyTransfer(payoutId));
    const failed = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, state: "failed" as const })) }) });
    expect(await settlePayout(failed, payoutId)).toBe("failed");
    // The same reference is later said to have been made: by callback.
    const made = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(ok({ ...status, state: "succeeded" as const })) }) });
    const late = sim.forgeCallback("transfer", payoutId, "kit-secret");
    await receiveProviderCallback(context(), late.rawBody, late.headers);
    expect(await processInbox(made, pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE", hold_reference: payoutId });
    expect(value(await resolvePayoutHoldAsMade(made, "finance_1", { idempotencyKey: key(), payoutId })).response.state).toBe("CONFIRMED");
    expect(await balanceOf(db.app, accounts.sellerPayable(deal.holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a callback about a given-up reference met by an outage is tried again, not dropped", async () => {
    const { r1 } = await requeuedPayout();
    const down = context({ provider: providerLike({ verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    const late = sim.forgeCallback("transfer", r1, "kit-secret");
    await receiveProviderCallback(context(), late.rawBody, late.headers);
    expect(await processInbox(down, pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });

    const refund = await (async () => {
      const deal2 = await agreed();
      const payment = value(await startPayment(context(), { userId: deal2.buyer }, deal2.deal.id));
      sim.customerPays(payment.paymentId, ETB(99_900n));
      expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
      const refundId = (await one("SELECT id FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).id as string;
      sim.faults.transfers = "stay_pending";
      expect(await sendRefund(context(), refundId)).toBe("submitted");
      sim.faults.transfers = "succeed";
      const status = value(await sim.verifyRefund(refundId));
      const saysFailed = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(ok({ ...status, state: "failed" as const })) }) });
      expect(await settleRefund(saysFailed, refundId)).toBe("failed");
      return refundId;
    })();
    const refundDown = context({ provider: providerLike({ verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    expect(await settleRefund(refundDown, refund)).toBe("retry");
  });

  it("an odd answer about the current attempt, replaced while it was asked about, holds the payout", async () => {
    const { payoutId, r2, r1Status } = await requeuedPayout();
    let once = false;
    const replacing = context({
      provider: providerLike({
        verifyTransfer: async () => {
          if (!once) {
            once = true;
            await db.owner.query("UPDATE app.payouts SET retry_reference = uuidv7() WHERE id = $1", [payoutId]);
          }
          return ok({ ...r1Status, reference: r2, amount: ETB(1n) });
        },
      }),
    });
    expect(await settlePayout(replacing, r2)).toBe("mismatch");
    expect((await payoutOf(payoutId)).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");
  });
});

describe("review of #34 and #35", () => {
  const DAY = 24 * 3_600_000;

  /** A payout sent once and still in progress; contexts whose provider says its first attempt failed, or was made. */
  async function sentPayout() {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id as string;
    sim.faults.transfers = "stay_pending";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.faults.transfers = "succeed";
    const status = value(await sim.verifyTransfer(payoutId));
    const saying = (state: "failed" | "succeeded") =>
      context({
        provider: providerLike({
          verifyTransfer: (reference) => (reference === payoutId ? Promise.resolve(ok({ ...status, state })) : sim.verifyTransfer(reference)),
        }),
      });
    return { payoutId, failed: saying("failed"), made: saying("succeeded") };
  }

  it("a callback about the attempt booked as made, after its failure was booked and the hold resolved, changes nothing", async () => {
    const { payoutId, failed, made } = await sentPayout();
    expect(await settlePayout(failed, payoutId)).toBe("failed");
    const late = sim.forgeCallback("transfer", payoutId, "kit-secret");
    await receiveProviderCallback(context(), late.rawBody, late.headers);
    await processInbox(made, pass);
    expect((await payoutOf(payoutId)).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");
    expect(value(await resolvePayoutHoldAsMade(made, "finance_1", { idempotencyKey: key(), payoutId })).response.state).toBe("CONFIRMED");

    const again = sim.forgeCallback("transfer", payoutId, "kit-secret");
    await receiveProviderCallback(context(), again.rawBody, again.headers);
    expect(await processInbox(made, pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutOf(payoutId)).toMatchObject({ state: "CONFIRMED", hold: null, attention: null });
    // Never given up again, by anything.
    expect((await one("SELECT watch_until FROM app.transfer_attempts WHERE reference = $1", [payoutId])).watch_until).toBeNull();
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a requeue days after the failure was booked watches the old reference again, from the time of the requeue", async () => {
    const { payoutId, failed, made } = await sentPayout();
    expect(await settlePayout(failed, payoutId)).toBe("failed");
    clock.now = START + 4 * DAY;
    value(await requeuePayout(failed, "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" }));
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const watched = await one("SELECT (extract(epoch FROM watch_until) * 1000)::bigint::text AS until FROM app.transfer_attempts WHERE reference = $1", [
      payoutId,
    ]);
    expect(Number(watched.until)).toBe(START + 7 * DAY);
    // The provider now says the first attempt was made after all: the poll finds it, and the payout is held.
    await db.owner.query("UPDATE app.payouts SET asked_at = now() + interval '1 year' WHERE id = $1", [payoutId]);
    await pollSubmittedPayouts(made, 4);
    expect((await payoutOf(payoutId)).hold).toBe("PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE");
  });
});
