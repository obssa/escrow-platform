import { createHmac } from "node:crypto";
import { err, ok, PLACEHOLDER_RULE_SET } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { PaymentProvider, TransferStatus } from "@escrow/payments";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { keyFingerprint } from "../platform/key-fingerprint.js";
import { allMigrations } from "../platform/migrations.js";
import { publish } from "../platform/queue.js";
import { getDeal } from "./agreement-flow.js";
import { receiveProviderCallback } from "./funding-flow.js";
import {
  acceptDelivery,
  approvePayout,
  checkElapsedInspection,
  markDelivered,
  payeeHeldUntil,
  payoutsOnOtherKeys,
  payoutsPaused,
  pollSubmittedPayouts,
  releaseElapsedInspections,
  requeuePayout,
  sendPayout,
  setPayoutsPaused,
  settlePayout,
} from "./release-flow.js";
import type { Terms } from "./terms.js";
import { processInbox, processOutbox } from "./worker.js";

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, key } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const price = (amount: string): Partial<Terms> => ({ price: { amount, currency: "ETB" } });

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
  // Nothing left waiting from the test before.
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
  await setPayoutsPaused(context(), "test", false);
  // Finish what earlier tests left half done, so each test sees only its own deal.
  sim.processOutgoing();
  sim.takeDueCallbacks();
  await pollSubmittedPayouts(context(), 1_000);
  await db.owner.query("UPDATE app.deals SET auto_release_checked_at = now() WHERE state = 'INSPECTING' AND auto_release_checked_at IS NULL");
});

const one = async (sql: string, params: unknown[]) => (await db.app.query(sql, params)).rows[0];
const payoutRow = (payoutId: string) =>
  one("SELECT state, attempt, attention, provider_reference, amount::text AS amount FROM app.payouts WHERE id = $1", [payoutId]);
const holdingState = async (holdingId: string): Promise<string> => (await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state;
const dealState = async (dealId: string, userId: string): Promise<string> => value(await getDeal(context(), { userId }, dealId)).state;
const messages = async (topic: string, dealId: string): Promise<number> =>
  (await one("SELECT count(*)::int AS n FROM app.outbox WHERE topic = $1 AND payload ->> 'dealId' = $2", [topic, dealId])).n;
const deliverCallbacks = async (): Promise<void> => {
  for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
};

/** A paid deal the seller has marked delivered: the buyer is checking it. */
async function delivered(change: Partial<Terms> = {}) {
  const deal = await active(change);
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  return deal;
}

/** A deal the buyer has accepted: the money is owed to the seller and a payout exists. */
async function released(change: Partial<Terms> = {}) {
  const deal = await delivered(change);
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
  return { ...deal, payoutId: payout.id as string };
}

/** A provider that behaves like the simulator except for the calls the test replaces. */
const provider = (replace: Partial<PaymentProvider>): PaymentProvider => kit.providerLike(replace);

describe("delivery", () => {
  it("the seller marks the deal delivered and the buyer's checking time starts", async () => {
    const { deal, seller } = await active();
    clock.now = START + 5 * HOUR;
    const input = { idempotencyKey: key(), dealId: deal.id };
    const answer = value(await markDelivered(context(), { userId: seller }, input));
    expect(answer.response).toMatchObject({ state: "INSPECTING", inspectionEndsAt: START + 5 * HOUR + 24 * HOUR });
    expect(value(await markDelivered(context(), { userId: seller }, input))).toEqual({ response: answer.response, replayed: true });

    const events = await db.app.query("SELECT event, from_state, to_state, actor FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 2", [deal.id]);
    expect(events.rows.reverse()).toEqual([
      { event: "deliver", from_state: "ACTIVE", to_state: "DELIVERED", actor: "seller" },
      { event: "start_inspection", from_state: "DELIVERED", to_state: "INSPECTING", actor: "system" },
    ]);
  });

  it("is only for the seller, and only for a deal that has been paid", async () => {
    const { deal, buyer, seller } = await active();
    expect(failure(await markDelivered(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({
      code: "ONLY_THE_SELLER_DELIVERS",
    });
    expect(failure(await markDelivered(context(), { userId: kit.person() }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({ code: "NOT_FOUND" });
    const unpaid = await kit.agreed();
    expect(failure(await markDelivered(context(), { userId: unpaid.seller }, { idempotencyKey: key(), dealId: unpaid.deal.id }))).toEqual({
      code: "WRONG_STATE",
      state: "AGREED",
    });
    expect(await dealState(deal.id, seller)).toBe("ACTIVE");
  });
});

describe("acceptance and release", () => {
  it("when the buyer accepts, the held money becomes owed to the seller and our fee is earned", async () => {
    const { deal, buyer, holdingId } = await delivered(price("1000000"));
    const feeBefore = await balanceOf(db.app, accounts.feeRevenue);
    const vatBefore = await balanceOf(db.app, accounts.vatPayable);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(1_000_000n);

    const accepted = value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).response;
    expect(accepted.state).toBe("ACCEPTED");
    expect(await holdingState(holdingId)).toBe("RELEASE_PENDING");
    // 10,000.00 with the seller paying the fee: fee 150.00, VAT 22.50, seller receives 9,827.50.
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(982_750n);
    expect((await balanceOf(db.app, accounts.feeRevenue)) - feeBefore).toBe(15_000n);
    expect((await balanceOf(db.app, accounts.vatPayable)) - vatBefore).toBe(2_250n);

    const payout = await one("SELECT state, amount::text AS amount, attempt FROM app.payouts WHERE deal_id = $1", [deal.id]);
    expect(payout).toEqual({ state: "QUEUED", amount: "982750", attempt: 0 });
    const decision = await one("SELECT outcome, record -> 'delayHours' AS delay FROM app.decisions WHERE deal_id = $1 AND kind = 'payout_review'", [deal.id]);
    expect(decision).toEqual({ outcome: "allow", delay: 0 });
    expect(await messages("payout.send", deal.id)).toBe(1);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is only for the buyer, and only while the deal is being checked", async () => {
    const { deal, buyer, seller } = await delivered();
    expect(failure(await acceptDelivery(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({
      code: "ONLY_THE_BUYER_ACCEPTS",
    });
    expect(failure(await acceptDelivery(context(), { userId: kit.person() }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await acceptDelivery(context({ ruleSets: [] }), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({
      code: "RULES_UNAVAILABLE",
      reason: "NO_RULE_SET",
    });
    expect(await dealState(deal.id, buyer)).toBe("INSPECTING");

    const notDelivered = await active();
    expect(failure(await acceptDelivery(context(), { userId: notDelivered.buyer }, { idempotencyKey: key(), dealId: notDelivered.deal.id }))).toEqual({
      code: "WRONG_STATE",
      state: "ACTIVE",
    });
  });

  it("five accept requests arriving together release the money once", async () => {
    const { deal, buyer, holdingId } = await delivered();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await one("SELECT count(*)::int AS n FROM app.payouts WHERE deal_id = $1", [deal.id])).n).toBe(1);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
  });

  it("money frozen by a dispute is not released by an acceptance", async () => {
    const { deal, buyer, holdingId } = await delivered();
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE id = $1", [holdingId]);
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }));
    expect(await holdingState(holdingId)).toBe("FROZEN");
    expect((await one("SELECT count(*)::int AS n FROM app.payouts WHERE deal_id = $1", [deal.id])).n).toBe(0);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });
});

describe("paying the seller", () => {
  it("one deal from payment to payout: every balance ends where it should", async () => {
    const providerBefore = await balanceOf(db.app, accounts.providerBalance("sim"));
    const { deal, buyer, holdingId, payoutId } = await released(price("1000000"));

    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({
      state: "SUBMITTED",
      attempt: 1,
      attention: null,
      provider_reference: expect.stringContaining("simout_"),
    });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(982_750n);
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");

    // The provider makes the transfer and tells us.
    sim.processOutgoing();
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });

    expect(await payoutRow(payoutId)).toMatchObject({ state: "CONFIRMED" });
    expect(await holdingState(holdingId)).toBe("RELEASED");
    expect(await dealState(deal.id, buyer)).toBe("COMPLETED");
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    // 9,850.00 arrived and 9,827.50 left. What stays is fee 150.00 + VAT 22.50 - provider charge 150.00 = 22.50.
    expect((await balanceOf(db.app, accounts.providerBalance("sim"))) - providerBefore).toBe(2_250n);
    expect((await checkLedger(db.app)).ok).toBe(true);

    const steps = await db.app.query("SELECT event, to_state, actor FROM app.payout_events WHERE payout_id = $1 ORDER BY id", [payoutId]);
    expect(steps.rows).toEqual([
      { event: "submit", to_state: "SUBMITTED", actor: "system" },
      { event: "confirm", to_state: "CONFIRMED", actor: "system" },
    ]);
    const last = await one("SELECT event, to_state, actor FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id]);
    expect(last).toEqual({ event: "all_released", to_state: "COMPLETED", actor: "system" });
  });

  it("ten workers sending the same payout at the same moment make one transfer", async () => {
    const { holdingId, payoutId } = await released();
    const before = value(await sim.getBalance()).available.amount;
    const results = await Promise.all(Array.from({ length: 10 }, () => sendPayout(context(), payoutId)));
    // One sends at a time; the others find it being sent and wait, or send again under the same reference.
    expect(results).toContain("submitted");
    expect(results.every((r) => r === "submitted" || r === "busy" || r === "changed")).toBe(true);
    expect(before - value(await sim.getBalance()).available.amount).toBe(97_700n);
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
  });

  it("when the provider does not answer, the payout is sent again later and still paid once", async () => {
    const { payoutId } = await released();
    const before = value(await sim.getBalance()).available.amount;
    sim.faults.outages = 1;
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 1, provider_reference: null });
    // The provider has never heard of it, so asking about it changes nothing.
    expect(await settlePayout(context(), payoutId)).toBe("not_yet");

    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 1, provider_reference: expect.stringContaining("simout_") });
    expect(before - value(await sim.getBalance()).available.amount).toBe(97_700n);
  });

  it("when the transfer was made but the answer was lost, sending again does not pay twice", async () => {
    const { payoutId } = await released();
    const before = value(await sim.getBalance()).available.amount;
    sim.faults.outages = 1;
    sim.faults.outageAfterEffect = true;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    expect(before - value(await sim.getBalance()).available.amount).toBe(97_700n);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("when the provider refuses the transfer, the money is owed to the seller again and a person is told", async () => {
    const { deal, buyer, holdingId, payoutId } = await released();
    const refusing = provider({ createTransfer: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) });
    expect(await sendPayout(context({ provider: refusing }), payoutId)).toBe("refused");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "PROVIDER_INSUFFICIENT_BALANCE" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await messages("payout.attention", deal.id)).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");
    expect(await sendPayout(context(), payoutId)).toBe("nothing_to_do");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("unknown for a day, though the provider held it: a person is told once, without writing over another mark (review of #127)", async () => {
    const { deal, holdingId, payoutId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const silent = context({ provider: provider({ verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" })) }) });
    expect(await settlePayout(silent, payoutId)).toBe("retry");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: null });

    await db.owner.query("UPDATE app.transfer_attempts SET created_at = created_at - interval '25 hours' WHERE reference::text = $1", [payoutId]);
    await db.app.query("UPDATE app.payouts SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [payoutId]);
    expect(await settlePayout(silent, payoutId)).toBe("retry");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
    await db.app.query("UPDATE app.payouts SET attention = NULL WHERE id = $1", [payoutId]);
    const before = await messages("payout.attention", deal.id);
    expect(await settlePayout(silent, payoutId)).toBe("retry");
    expect(await settlePayout(silent, payoutId)).toBe("retry");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "PROVIDER_SILENT" });
    expect(await messages("payout.attention", deal.id)).toBe(before + 1);
    // Nothing booked: the money is still on its way.
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("refused, and the provider cannot say whether it has it, for a day: a person is told; nothing is booked (review of #127)", async () => {
    const { holdingId, payoutId } = await released();
    const unsure = context({
      provider: provider({
        // Not an outright refusal: a reused reference says the provider may have something (security audit M3).
        createTransfer: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })),
        verifyTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" })),
      }),
    });
    expect(await sendPayout(unsure, payoutId)).toBe("retry");
    expect((await payoutRow(payoutId)).attention).toBeNull();
    await db.owner.query("UPDATE app.transfer_attempts SET created_at = created_at - interval '25 hours' WHERE reference::text = $1", [payoutId]);
    expect(await sendPayout(unsure, payoutId)).toBe("retry");
    expect(await payoutRow(payoutId)).toMatchObject({ attention: "PROVIDER_SILENT" });
    expect((await payoutRow(payoutId)).state).not.toBe("NEEDS_ATTENTION");
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("when the bank refuses the transfer later, the same happens", async () => {
    const { deal, buyer, holdingId, payoutId } = await released();
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    await deliverCallbacks();
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });

    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "TRANSFER_FAILED" });
    expect(await holdingState(holdingId)).toBe("RELEASE_PENDING");
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");
    expect(await settlePayout(context(), payoutId)).toBe("already_settled");
    const steps = await db.app.query("SELECT event FROM app.payout_events WHERE payout_id = $1 ORDER BY id", [payoutId]);
    expect(steps.rows.map((r) => r.event)).toEqual(["submit", "fail", "give_up"]);
  });

  it("ten workers settling the same confirmed payout at the same moment record it once", async () => {
    const { deal, buyer, payoutId } = await released();
    const before = await balanceOf(db.app, accounts.providerBalance("sim"));
    await sendPayout(context(), payoutId);
    sim.processOutgoing();
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => settlePayout(context(), payoutId)));
    expect(outcomes.filter((o) => o === "confirmed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_settled")).toHaveLength(9);
    expect(before - (await balanceOf(db.app, accounts.providerBalance("sim")))).toBe(97_700n);
    expect(await dealState(deal.id, buyer)).toBe("COMPLETED");
    expect((await one("SELECT count(*)::int AS n FROM app.deal_events WHERE deal_id = $1 AND event = 'all_released'", [deal.id])).n).toBe(1);
  });

  it("ten workers settling the same failed payout at the same moment put the money back once", async () => {
    const { deal, holdingId, payoutId } = await released();
    sim.faults.transfers = "fail";
    await sendPayout(context(), payoutId);
    sim.processOutgoing();
    await Promise.all(Array.from({ length: 10 }, () => settlePayout(context(), payoutId)));
    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "TRANSFER_FAILED" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await messages("payout.attention", deal.id)).toBe(1);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a payout whose callback was lost is found by the poll", async () => {
    const { deal, buyer, payoutId } = await released();
    sim.faults.callback = "lost";
    await sendPayout(context(), payoutId);
    expect((await pollSubmittedPayouts(context(), 100)).confirmed).toBe(0);
    sim.processOutgoing();
    expect((await pollSubmittedPayouts(context(), 100)).confirmed).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("COMPLETED");
    expect((await pollSubmittedPayouts(context({ mode: "live" }), 100)).confirmed).toBe(0);
  });

  it("an answer that does not match what we sent is never treated as paid; a person is told once", async () => {
    const { deal, payoutId } = await released();
    await sendPayout(context(), payoutId);
    const wrong: TransferStatus = {
      reference: payoutId,
      providerReference: "x",
      state: "succeeded",
      amount: { amount: 1n, currency: "ETB" },
      charge: { amount: 0n, currency: "ETB" },
      failureReason: null,
    };
    const odd = context({ provider: provider({ verifyTransfer: () => Promise.resolve(ok(wrong)) }) });
    expect(await settlePayout(odd, payoutId)).toBe("mismatch");
    expect(await settlePayout(odd, payoutId)).toBe("mismatch");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "AMOUNT_MISMATCH" });
    expect(await messages("payout.attention", deal.id)).toBe(1);
  });

  it("when the provider cannot be reached, the answer is to ask again", async () => {
    const { payoutId } = await released();
    await sendPayout(context(), payoutId);
    sim.processOutgoing();
    await deliverCallbacks();
    sim.faults.outages = 1;
    expect(await processInbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED" });
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "CONFIRMED" });
  });

  it("a seller with no account to pay into is not paid; a person is told once", async () => {
    const { deal, seller, payoutId } = await released();
    const account = kit.destinations.get(seller);
    kit.destinations.delete(seller);
    expect(await sendPayout(context(), payoutId)).toBe("no_destination");
    // Parked for a person: trying again does nothing until a person has fixed it and requeued it.
    expect(await sendPayout(context(), payoutId)).toBe("nothing_to_do");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attempt: 0, attention: "NO_DESTINATION" });
    expect(await messages("payout.attention", deal.id)).toBe(1);
    if (account !== undefined) kit.destinations.set(seller, account);
    value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "DESTINATION_FIXED" }));
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("the pause switch stops every payout until it is switched off again", async () => {
    const { payoutId } = await released();
    await setPayoutsPaused(context(), "operator_1", true);
    expect(await payoutsPaused(context())).toBe(true);
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "QUEUED", attempt: 0 });
    expect((await one("SELECT last_error FROM app.outbox WHERE payload ->> 'payoutId' = $1", [payoutId])).last_error).toBe("PAYOUTS_PAUSED");

    await setPayoutsPaused(context(), "operator_1", false);
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED" });
    expect(await one("SELECT changed_by FROM app.switches WHERE name = 'payouts_paused'", [])).toEqual({ changed_by: "operator_1" });
  });

  it("a larger payout waits a day before it is sent", async () => {
    const { deal, payoutId } = await released(price("6000000"));
    const decision = await one(
      "SELECT record -> 'reasons' AS reasons, record -> 'delayHours' AS delay FROM app.decisions WHERE deal_id = $1 AND kind = 'payout_review'",
      [deal.id],
    );
    expect(decision).toEqual({ reasons: ["OVER_DELAY_THRESHOLD"], delay: 24 });

    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 1, failed: 0 });
    clock.now = START + 24 * HOUR - 1;
    expect(await sendPayout(context(), payoutId)).toBe("wait");
    clock.now = START + 24 * HOUR;
    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED" });
  });

  it("a payout above the approval threshold waits for a person, and cannot be sent without one", async () => {
    const { deal, payoutId } = await released(price("15000000"));
    expect(await payoutRow(payoutId)).toMatchObject({ state: "AWAITING_APPROVAL" });
    expect(await messages("payout.approval_needed", deal.id)).toBe(1);
    expect(await messages("payout.send", deal.id)).toBe(0);
    // The message for staff is not something the worker acts on.
    expect(await processOutbox(context(), pass)).toEqual({ handled: 0, deferred: 0, failed: 0 });
    clock.now = START + 48 * HOUR;
    expect(await sendPayout(context(), payoutId)).toBe("not_ready");

    const request = { idempotencyKey: key(), payoutId };
    expect(await approvePayout(context(), "operator_1", request)).toEqual({ ok: true, value: { response: { payoutId, state: "APPROVED" }, replayed: false } });
    // The same request again is answered from its record; a new one finds it already approved.
    expect(await approvePayout(context(), "operator_1", request)).toEqual({ ok: true, value: { response: { payoutId, state: "APPROVED" }, replayed: true } });
    expect(failure(await approvePayout(context(), "operator_1", { idempotencyKey: key(), payoutId }))).toEqual({
      code: "WRONG_PAYOUT_STATE",
      state: "APPROVED",
    });
    expect(failure(await approvePayout(context(), "operator_1", { idempotencyKey: key(), payoutId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    const approval = await one("SELECT event, actor, actor_id FROM app.payout_events WHERE payout_id = $1 AND event = 'approve'", [payoutId]);
    expect(approval).toEqual({ event: "approve", actor: "operator", actor_id: "operator_1" });

    expect(await processOutbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attempt: 1 });
  });

  it("when a deal has more money still to release, one confirmed payout does not complete it", async () => {
    const { deal, buyer, holdingId, payoutId } = await released();
    await db.owner.query(
      `INSERT INTO app.holdings (deal_id, state, terms_version, currency, amount, seller_receives, fee, vat, created_at, updated_at)
       SELECT deal_id, 'FUNDED', terms_version, currency, amount, seller_receives, fee, vat, created_at, updated_at FROM app.holdings WHERE id = $1`,
      [holdingId],
    );
    await sendPayout(context(), payoutId);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect(await holdingState(holdingId)).toBe("RELEASED");
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");
  });

  it("a deal that has moved on is not completed by a late payout confirmation", async () => {
    const { deal, buyer, payoutId } = await released();
    await sendPayout(context(), payoutId);
    sim.processOutgoing();
    await db.owner.query("UPDATE app.deals SET state = 'DISPUTED' WHERE id = $1", [deal.id]);
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    expect(await dealState(deal.id, buyer)).toBe("DISPUTED");
  });

  it("ignores things that are not payouts it knows", async () => {
    const { payoutId } = await released();
    for (const id of ["nope", "019ad000-0000-7000-8000-000000000000"]) {
      expect(await sendPayout(context(), id)).toBe("unknown");
      expect(await settlePayout(context(), id)).toBe("unknown");
    }
    // A test payout does not exist as far as live mode is concerned.
    expect(await sendPayout(context({ mode: "live" }), payoutId)).toBe("unknown");
    expect(await settlePayout(context(), payoutId)).toBe("already_settled");

    await publish(db.app, "test", "payout.send", { note: "no payout id" });
    const stray = sim.forgeCallback("transfer", "not-a-payout", "kit-secret");
    await receiveProviderCallback(context(), stray.rawBody, stray.headers);
    expect(await processInbox(context(), pass)).toEqual({ handled: 1, deferred: 0, failed: 0 });
    // The malformed message and the real one are both taken; the real payout is sent.
    expect(await processOutbox(context(), pass)).toEqual({ handled: 2, deferred: 0, failed: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED" });
  });
});

describe("the end of the checking time", () => {
  it("releases automatically when the time is up, and not a moment before", async () => {
    const { deal, buyer, holdingId } = await delivered();
    clock.now = START + 24 * HOUR - 1;
    expect(await releaseElapsedInspections(context(), 100)).toEqual({ released: 0, referred: 0, refused: 0, skipped: 0, error: 0 });
    expect(await dealState(deal.id, buyer)).toBe("INSPECTING");

    clock.now = START + 24 * HOUR;
    expect((await releaseElapsedInspections(context(), 100)).released).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");
    expect(await holdingState(holdingId)).toBe("RELEASE_PENDING");
    expect((await one("SELECT count(*)::int AS n FROM app.payouts WHERE deal_id = $1", [deal.id])).n).toBe(1);
    expect(await one("SELECT outcome FROM app.decisions WHERE deal_id = $1 AND kind = 'inspection_elapsed'", [deal.id])).toEqual({ outcome: "allow" });
    const event = await one("SELECT event, actor FROM app.deal_events WHERE deal_id = $1 AND to_state = 'ACCEPTED'", [deal.id]);
    expect(event).toEqual({ event: "inspection_elapsed", actor: "system" });
    expect((await releaseElapsedInspections(context(), 100)).released).toBe(0);
  });

  it("in a category without automatic release, a person is told once and the buyer can still accept", async () => {
    const { deal, buyer } = await delivered({ category: "vehicle" });
    clock.now = START + 24 * HOUR;
    expect((await releaseElapsedInspections(context(), 100)).referred).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("INSPECTING");
    expect(
      await one("SELECT outcome, record -> 'reasons' AS reasons FROM app.decisions WHERE deal_id = $1 AND kind = 'inspection_elapsed'", [deal.id]),
    ).toEqual({
      outcome: "review",
      reasons: ["AUTO_RELEASE_OFF"],
    });
    expect(await messages("deal.review_needed", deal.id)).toBe(1);
    expect(await releaseElapsedInspections(context(), 100)).toEqual({ released: 0, referred: 0, refused: 0, skipped: 0, error: 0 });
    expect(value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).response.state).toBe("ACCEPTED");
  });

  it("does not release money that is frozen, missing, or whose end time is unknown", async () => {
    const frozen = await delivered();
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE id = $1", [frozen.holdingId]);
    const closed = await delivered();
    await db.owner.query("UPDATE app.holdings SET state = 'CLOSED' WHERE id = $1", [closed.holdingId]);
    clock.now = START + 24 * HOUR;
    expect((await releaseElapsedInspections(context(), 100)).refused).toBe(2);
    expect(await dealState(frozen.deal.id, frozen.buyer)).toBe("INSPECTING");
    expect(await holdingState(frozen.holdingId)).toBe("FROZEN");

    clock.now = START;
    const noEnd = await delivered();
    await db.owner.query("UPDATE app.deals SET inspection_ends_at = NULL WHERE id = $1", [noEnd.deal.id]);
    clock.now = START + 100 * HOUR;
    expect(await checkElapsedInspection(context(), noEnd.deal.id)).toBe("refused");
    expect(await one("SELECT record -> 'reasons' AS reasons FROM app.decisions WHERE deal_id = $1 AND kind = 'inspection_elapsed'", [noEnd.deal.id])).toEqual({
      reasons: ["TOO_EARLY"],
    });
  });

  it("leaves alone a deal that is no longer being checked or whose rules cannot be found", async () => {
    const { deal, buyer } = await delivered();
    clock.now = START + 24 * HOUR;
    expect(await releaseElapsedInspections(context({ ruleSets: [] }), 100)).toEqual({ released: 0, referred: 0, refused: 0, skipped: 1, error: 0 });
    expect(await checkElapsedInspection(context(), "nope")).toBe("skipped");
    const active2 = await active();
    expect(await checkElapsedInspection(context(), active2.deal.id)).toBe("skipped");
    // Skipped deals stay due, so they are picked up once the problem is fixed.
    expect((await releaseElapsedInspections(context(), 100)).released).toBe(1);
    expect(await dealState(deal.id, buyer)).toBe("ACCEPTED");
  });
});

describe("a payout waits after the person to be paid trusts a new device (docs/04, threat 3)", () => {
  /**
   * A released deal whose seller is a real account: the deal's seller is moved to a new account, as the database owner
   * with triggers off, since the kit's people are named test identities. `trustedAgo` is when their device was trusted.
   */
  async function releasedToAccount(trustedAgo: number) {
    const deal = await released();
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    kit.destinations.set(accountId, { kind: "bank", institution: "cbe", accountNumber: "1000999", accountName: "Account Seller" });
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), to_timestamp($2 / 1000.0), to_timestamp($2 / 1000.0) + interval '180 days', now())",
      [accountId, clock.now - trustedAgo],
    );
    return { ...deal, accountId };
  }

  it("holds the payout until the rule's hours after the device, then sends it", async () => {
    const { payoutId, accountId } = await releasedToAccount(HOUR);
    const hold = PLACEHOLDER_RULE_SET.review.newDeviceHoldHours;
    expect(await payeeHeldUntil(context(), accountId)).toEqual({ until: clock.now - HOUR + hold * HOUR, reason: null });
    expect(await sendPayout(context(), payoutId)).toBe("new_device");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "QUEUED" });
    clock.now += (hold - 1) * HOUR + 1;
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("catches a device trusted after the money was released, and a passkey added", async () => {
    const { payoutId, accountId } = await releasedToAccount(1000 * HOUR);
    await db.owner.query(
      "INSERT INTO app.passkeys (account_id, credential_id, public_key, backed_up, created_at, last_used_at) VALUES ($1, $2, '\\x00', true, to_timestamp($3 / 1000.0), now())",
      [accountId, `cred_${accountId.replaceAll("-", "")}`, clock.now],
    );
    expect(await sendPayout(context(), payoutId)).toBe("new_device");
  });

  it("is not shortened by revoking the device, and holds when no rule set can be used", async () => {
    const { payoutId, accountId } = await releasedToAccount(HOUR);
    await db.owner.query("UPDATE app.devices SET revoked_at = now() WHERE account_id = $1", [accountId]);
    expect(await sendPayout(context(), payoutId)).toBe("new_device");
    const none = context({ ruleSets: [] });
    expect(await payeeHeldUntil(none, accountId)).toEqual({ until: Number.MAX_SAFE_INTEGER, reason: "RULES_UNAVAILABLE" });
  });

  it("does not touch people who are not accounts, nor payouts already sent", async () => {
    const { payoutId, seller } = await released();
    expect(await payeeHeldUntil(context(), seller)).toEqual({ until: 0, reason: null });
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("the worker tries it again later, not as a failure", async () => {
    const { payoutId } = await releasedToAccount(HOUR);
    await processOutbox(context(), { limit: 50, leaseSeconds: 60, retrySeconds: 0 });
    const message = await one("SELECT failures, last_error FROM app.outbox WHERE topic = 'payout.send' AND payload ->> 'payoutId' = $1", [payoutId]);
    expect(message).toMatchObject({ failures: 0 });
    expect(await payoutRow(payoutId)).toMatchObject({ state: "QUEUED" });
  });
});

describe("review of #81: the hold on every send, to the account first sent to", () => {
  async function accountSeller(deal: Awaited<ReturnType<typeof released>>, trustedAt: number | null) {
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    kit.destinations.set(accountId, { kind: "bank", institution: "cbe", accountNumber: "1000888", accountName: "First Account" });
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    if (trustedAt !== null) await trust(accountId, trustedAt);
    return accountId;
  }
  const trust = (accountId: string, at: number) =>
    db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), to_timestamp($2 / 1000.0), to_timestamp($2 / 1000.0) + interval '180 days', now())",
      [accountId, at],
    );

  it("holds a payout already sent once from being sent again, and sends it again only to the account first sent to", async () => {
    const deal = await released();
    const accountId = await accountSeller(deal, clock.now - 1000 * HOUR);
    const sentTo: unknown[] = [];
    const watching = provider({
      createTransfer: (request) => {
        sentTo.push(request.destination);
        return sim.createTransfer(request);
      },
    });
    sim.faults.outages = 1;
    expect(await sendPayout(context({ provider: watching }), deal.payoutId)).toBe("retry");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ state: "SUBMITTED" });
    // A new device, and the account changed: the retry waits, then goes to the account it was first sent to.
    await trust(accountId, clock.now);
    kit.destinations.set(accountId, { kind: "bank", institution: "cbe", accountNumber: "6666666", accountName: "Someone Else" });
    expect(await sendPayout(context({ provider: watching }), deal.payoutId)).toBe("new_device");
    expect(sentTo).toHaveLength(1);
    clock.now += PLACEHOLDER_RULE_SET.review.newDeviceHoldHours * HOUR + 1;
    // The account is no longer the one this reference was sent to: nothing more goes out under it. The provider never
    // had the first request, so its failure is booked, and a person requeues it under a new reference (review of #84).
    await db.owner.query("UPDATE app.payouts SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [deal.payoutId]);
    expect(await sendPayout(context({ provider: watching }), deal.payoutId)).toBe("refused");
    expect(sentTo).toHaveLength(1);
    expect(await payoutRow(deal.payoutId)).toMatchObject({ state: "NEEDS_ATTENTION" });
    value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId: deal.payoutId, reason: "DESTINATION_FIXED" }));
    expect(await sendPayout(context({ provider: watching }), deal.payoutId)).toBe("submitted");
    expect(sentTo).toHaveLength(2);
    expect(sentTo[1]).toMatchObject({ accountNumber: "6666666" });
  });

  it("sees a device trusted between the first look and the send", async () => {
    const deal = await released();
    const accountId = await accountSeller(deal, null);
    // The device is trusted while the payout is on its way to being sent: after the first look, before the lock.
    const racing = context({
      destinations: {
        payoutDestinationOf: async (id) => {
          await trust(accountId, clock.now);
          return kit.destinations.get(id) ?? null;
        },
      },
    });
    expect(await sendPayout(racing, deal.payoutId)).toBe("new_device");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ state: "QUEUED" });
  });

  it("in live mode holds anyone who is not an account in its plain form", async () => {
    const live = context({ mode: "live" });
    expect((await payeeHeldUntil(live, "user_1")).until).toBe(Number.MAX_SAFE_INTEGER);
    expect((await payeeHeldUntil(live, "0198A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B")).until).toBe(Number.MAX_SAFE_INTEGER);
    expect((await payeeHeldUntil(context(), "user_1")).until).toBe(0);
  });

  it("tells a person once when no rule set can be used, rather than waiting in silence", async () => {
    const deal = await released();
    await accountSeller(deal, clock.now - 1000 * HOUR);
    const none = context({ ruleSets: [] });
    expect(await sendPayout(none, deal.payoutId)).toBe("new_device");
    expect(await sendPayout(none, deal.payoutId)).toBe("new_device");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ state: "QUEUED", attention: "RULES_UNAVAILABLE" });
    expect(await messages("payout.attention", deal.deal.id)).toBe(1);
  });
});

describe("review of #83: where an attempt went, kept as a fingerprint", () => {
  it("keeps a keyed fingerprint per attempt, never the account itself", async () => {
    const { payoutId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const kept = await one("SELECT destination_hash FROM app.transfer_attempts WHERE owner_id = $1", [payoutId]);
    expect(kept.destination_hash).toMatch(/^[0-9a-f]{64}$/);
    const columns = await db.app.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'payouts' AND column_name LIKE 'sent_destination%'",
    );
    expect(columns.rows).toEqual([]);
    await expect(
      db.app.query("UPDATE app.transfer_attempts SET destination_hash = NULL, destination_key = NULL WHERE owner_id = $1", [payoutId]),
    ).rejects.toThrow(/set once/);
  });

  it("never sends again under a reference whose first send kept no fingerprint", async () => {
    const { payoutId } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    // As a payout sent before fingerprints were kept.
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.transfer_attempts SET destination_hash = NULL, destination_key = NULL WHERE owner_id = '${payoutId}'; COMMIT;`,
    );
    // While the first request may still arrive, it waits; once it cannot, and the provider never had it, a person takes over.
    expect(await sendPayout(context(), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "DESTINATION_UNKNOWN" });
    clock.now += HOUR;
    await db.owner.query("UPDATE app.payouts SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [payoutId]);
    expect(await sendPayout(context(), payoutId)).toBe("refused");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION" });
  });

  it("never writes a missing rule set over another reason, and names a payee who is not an account in live mode", async () => {
    const deal = await released();
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    kit.destinations.set(accountId, { kind: "bank", institution: "cbe", accountNumber: "1000777", accountName: "Marked Seller" });
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), now() - interval '1000 hours', now() + interval '1 day', now())",
      [accountId],
    );
    await db.app.query("UPDATE app.payouts SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [deal.payoutId]);
    const before = await messages("payout.attention", deal.deal.id);
    expect(await sendPayout(context({ ruleSets: [] }), deal.payoutId)).toBe("new_device");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ attention: "AMOUNT_MISMATCH" });
    expect(await messages("payout.attention", deal.deal.id)).toBe(before);
    expect((await payeeHeldUntil(context({ mode: "live" }), deal.seller)).reason).toBe("PAYEE_NOT_ACCOUNT");
  });
});

describe("review of #84: a changed account never leaves a payout stuck", () => {
  it("keeps sending to the same account when only its holder's name is written differently", async () => {
    const { payoutId, seller } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    const first = kit.destinations.get(seller);
    kit.destinations.set(seller, { ...(first as NonNullable<typeof first>), accountName: "Corrected Name" });
    clock.now += HOUR;
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
  });

  it("stays sent, and settles, when the provider did get the first request", async () => {
    const { payoutId, seller } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    // As if its answer was lost: sent again, but the account has changed meanwhile.
    await db.app.query("UPDATE app.payouts SET provider_reference = NULL WHERE id = $1", [payoutId]);
    kit.destinations.set(seller, { kind: "bank", institution: "cbe", accountNumber: "5555555", accountName: "Changed" });
    clock.now += HOUR;
    expect(await sendPayout(context(), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "DESTINATION_CHANGED" });
    expect(["confirmed", "not_yet"]).toContain(await settlePayout(context(), payoutId));
  });

  it("stays sent when the provider, which held the first request, now says it never heard of it (review of #127)", async () => {
    const { payoutId, seller } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    await db.app.query("UPDATE app.payouts SET provider_reference = NULL WHERE id = $1", [payoutId]);
    kit.destinations.set(seller, { kind: "bank", institution: "cbe", accountNumber: "5555556", accountName: "Changed" });
    clock.now += HOUR;
    const forgetting = context({ provider: provider({ verifyTransfer: () => Promise.resolve(err({ code: "NOT_FOUND" })) }) });
    expect(await sendPayout(forgetting, payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED" });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("never writes a changed account over another reason already marked", async () => {
    const { payoutId, seller } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await db.app.query("UPDATE app.payouts SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [payoutId]);
    kit.destinations.set(seller, { kind: "bank", institution: "cbe", accountNumber: "4444444", accountName: "Other" });
    expect(await sendPayout(context(), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ attention: "AMOUNT_MISMATCH" });
  });
});

describe("the seller sees their payout on the deal, and why it waits", () => {
  it("shows the seller their payout, and the buyer only that the money was released", async () => {
    const { deal, buyer, seller, payoutId } = await released();
    const theirs = value(await getDeal(context(), { userId: seller }, deal.id)).payout;
    expect(theirs).toMatchObject({ state: "QUEUED", newDeviceUntil: null });
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).payout).toBeNull();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).payout).toMatchObject({ state: "SUBMITTED" });
  });

  it("says until when it waits after a new device on the seller's account", async () => {
    const deal = await released();
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), to_timestamp($2 / 1000.0), now() + interval '1 day', now())",
      [accountId, clock.now],
    );
    const seen = value(await getDeal(context(), { userId: accountId }, deal.deal.id)).payout;
    expect(seen?.newDeviceUntil).toBe(clock.now + PLACEHOLDER_RULE_SET.review.newDeviceHoldHours * HOUR);
  });
});

describe("review of #86: the seller is told nothing more than is true; reasons kept", () => {
  it("shows a payout stopped for a person as with staff, never as being sent, and not why", async () => {
    const { deal, seller, payoutId } = await released();
    await db.app.query("UPDATE app.payouts SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [payoutId]);
    const seen = value(await getDeal(context(), { userId: seller }, deal.id)).payout;
    expect(seen).toMatchObject({ withStaff: true });
    expect(JSON.stringify(seen)).not.toContain("AMOUNT_MISMATCH");
  });

  it("shows a payout waiting for missing rules as with staff", async () => {
    const deal = await released();
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), now() - interval '1000 hours', now() + interval '1 day', now())",
      [accountId],
    );
    expect(value(await getDeal(context({ ruleSets: [] }), { userId: accountId }, deal.deal.id)).payout).toMatchObject({
      withStaff: true,
      newDeviceUntil: null,
    });
  });

  it("gives the wait for a payout already handed to the provider, so the page can warn without promising it", async () => {
    const deal = await released();
    expect(await sendPayout(context(), deal.payoutId)).toBe("submitted");
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), to_timestamp($2 / 1000.0), now() + interval '1 day', now())",
      [accountId, clock.now],
    );
    // Handed over: the page says it is on its way, without promising a wait, but the time is there to warn them (review of #87).
    expect(value(await getDeal(context(), { userId: accountId }, deal.deal.id)).payout).toMatchObject({
      state: "SUBMITTED",
      newDeviceUntil: clock.now + PLACEHOLDER_RULE_SET.review.newDeviceHoldHours * HOUR,
    });
  });

  it("books an unknown account as unknown, never as changed", async () => {
    const { payoutId } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.transfer_attempts SET destination_hash = NULL, destination_key = NULL WHERE owner_id = '${payoutId}'; COMMIT;`,
    );
    await db.owner.query("UPDATE app.payouts SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [payoutId]);
    expect(await sendPayout(context(), payoutId)).toBe("refused");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "NEEDS_ATTENTION", attention: "DESTINATION_UNKNOWN" });
  });
});

describe("review of #87: marks that outlive their cause, and what the view says", () => {
  it("clears a missing-rules mark once the rules are back, and says nothing of a pause for a payout already sent", async () => {
    const deal = await released();
    const account = await one(
      `INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+2519' || lpad((floor(random() * 1e8))::int::text, 8, '0'), now()) RETURNING id`,
      [],
    );
    const accountId = account.id as string;
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.deals SET seller_id = '${accountId}' WHERE id = '${deal.deal.id}'; COMMIT;`,
    );
    kit.destinations.set(accountId, { kind: "bank", institution: "cbe", accountNumber: "1000555", accountName: "Back Seller" });
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, md5(random()::text) || md5(random()::text), now() - interval '1000 hours', now() + interval '1 day', now())",
      [accountId],
    );
    expect(await sendPayout(context({ ruleSets: [] }), deal.payoutId)).toBe("new_device");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ attention: "RULES_UNAVAILABLE" });
    expect(await sendPayout(context(), deal.payoutId)).toBe("submitted");
    expect(await payoutRow(deal.payoutId)).toMatchObject({ attention: null });
    await setPayoutsPaused(context(), "finance_1", true);
    expect(value(await getDeal(context(), { userId: accountId }, deal.deal.id)).payout).toMatchObject({ withStaff: false, paused: false });
    await setPayoutsPaused(context(), "finance_1", false);
  });

  it("never says a paid payout is with staff", async () => {
    const { deal, seller, payoutId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    await db.app.query("UPDATE app.payouts SET attention = 'AMOUNT_MISMATCH' WHERE id = $1", [payoutId]);
    await db.owner.query("UPDATE app.payouts SET state = 'CONFIRMED' WHERE id = $1", [payoutId]);
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).payout).toMatchObject({ state: "CONFIRMED", withStaff: false });
  });
});

describe("the payout fingerprint's own key, named on each attempt", () => {
  const A = "f".repeat(32);
  const B = "g".repeat(32);
  const keyed = (current: string, previous?: string) =>
    context({
      secrets: {
        handoverCode: "h".repeat(32),
        accounts: "a".repeat(64),
        payoutFingerprint: current,
        ...(previous === undefined ? {} : { payoutFingerprintPrevious: previous }),
      },
    });
  /** A payout whose first send got no answer, so it is sent again under the same reference. */
  const sentOnce = async (): Promise<{ payoutId: string; seller: string }> => {
    const { payoutId, seller } = await released();
    sim.faults.outages = 1;
    expect(await sendPayout(keyed(A), payoutId)).toBe("retry");
    clock.now += HOUR;
    return { payoutId, seller };
  };

  it("keys the fingerprint with its own secret, never the handover code's, and names the key beside it", async () => {
    const { payoutId, seller } = await sentOnce();
    const kept = await one("SELECT reference, destination_hash, destination_key FROM app.transfer_attempts WHERE owner_id = $1", [payoutId]);
    expect(kept.destination_key).toBe(keyFingerprint(A, "payout"));
    // Its own salt: the same value as an accounts key would not show as the same fingerprint.
    expect(keyFingerprint(A, "payout")).not.toBe(keyFingerprint(A, "accounts"));
    const destination = kit.destinations.get(seller);
    const account = `{"accountNumber":"${destination?.accountNumber}","institution":"${destination?.institution}","kind":"${destination?.kind}"}`;
    const withHandover = createHmac("sha256", "h".repeat(32)).update(`payout-destination:${kept.reference}:${account}`).digest("hex");
    const withOwn = createHmac("sha256", A).update(`payout-destination:${kept.reference}:${account}`).digest("hex");
    expect(kept.destination_hash).toBe(withOwn);
    expect(kept.destination_hash).not.toBe(withHandover);
    // Written once, with the attempt: neither the key's name nor the fingerprint changes after.
    await expect(db.app.query("UPDATE app.transfer_attempts SET destination_key = NULL WHERE owner_id = $1", [payoutId])).rejects.toThrow(/set once/);
  });

  it("keeps sending again after the key is rotated, while the previous key is configured, and counts what still needs it", async () => {
    const { payoutId } = await sentOnce();
    expect(await sendPayout(keyed(B, A), payoutId)).toBe("submitted");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: null });
  });

  it("counts exactly the payouts not yet paid whose current reference was first sent under another key", async () => {
    const before = await payoutsOnOtherKeys(keyed(B, A));
    const { payoutId } = await sentOnce();
    expect(await payoutsOnOtherKeys(keyed(B, A))).toBe(before + 1);
    // Not under the key that made it; not in the other mode.
    expect(await payoutsOnOtherKeys({ ...keyed(B, A), mode: "live" })).toBe(0);
    // One whose fingerprint names no key is not counted: no key helps it.
    const unnamed = await sentOnce();
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.transfer_attempts SET destination_key = NULL WHERE owner_id = '${unnamed.payoutId}'; COMMIT;`,
    );
    expect(await payoutsOnOtherKeys(keyed(B, A))).toBe(before + 1);
    // Paid: no longer counted.
    expect(await sendPayout(keyed(B, A), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(keyed(B, A), payoutId)).toBe("confirmed");
    expect(await payoutsOnOtherKeys(keyed(B, A))).toBe(before);
  });

  it("counts a requeued payout by its new reference only", async () => {
    const { payoutId } = await sentOnce();
    const before = await payoutsOnOtherKeys(keyed(B));
    // Its first reference goes to a person (no key held), its failure is booked, and a person requeues it.
    expect(await sendPayout(keyed(B), payoutId)).toBe("held");
    clock.now += HOUR;
    await db.owner.query("UPDATE app.payouts SET unanswered_at = now() - interval '3 minutes' WHERE id = $1", [payoutId]);
    expect(await sendPayout(keyed(B), payoutId)).toBe("refused");
    expect(await payoutsOnOtherKeys(keyed(B))).toBe(before);
    value(await requeuePayout(keyed(B), "finance_1", { idempotencyKey: key(), payoutId, reason: "DESTINATION_FIXED" }));
    // Its new reference has no attempt under the old key: it no longer needs that key.
    expect(await payoutsOnOtherKeys(keyed(B))).toBe(before - 1);
    expect(await sendPayout(keyed(B), payoutId)).toBe("submitted");
    expect(await payoutsOnOtherKeys(keyed(B))).toBe(before - 1);
  });

  it("still sees a changed account through the previous key", async () => {
    const { payoutId, seller } = await sentOnce();
    kit.destinations.set(seller, { kind: "bank", institution: "cbe", accountNumber: "6666666", accountName: "Changed" });
    expect(await sendPayout(keyed(B, A), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "DESTINATION_CHANGED" });
  });

  it("sends nothing more, and tells a person, when the key that made the fingerprint is no longer held", async () => {
    const { payoutId } = await sentOnce();
    expect(await sendPayout(keyed(B), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "DESTINATION_UNKNOWN" });
  });

  it("treats a fingerprint kept before keys were named as kept with none", async () => {
    const { payoutId } = await sentOnce();
    // As an attempt kept before this change: a fingerprint, but no key named.
    await db.owner.query(
      `BEGIN; SET LOCAL session_replication_role = replica; UPDATE app.transfer_attempts SET destination_key = NULL WHERE owner_id = '${payoutId}'; COMMIT;`,
    );
    expect(await sendPayout(keyed(A), payoutId)).toBe("held");
    expect(await payoutRow(payoutId)).toMatchObject({ state: "SUBMITTED", attention: "DESTINATION_UNKNOWN" });
    // Nor can a key be named on it afterwards, nor a key without a fingerprint.
    await expect(
      db.app.query("UPDATE app.transfer_attempts SET destination_key = $2 WHERE owner_id = $1", [payoutId, keyFingerprint(A, "payout")]),
    ).rejects.toThrow(/set once/);
    await expect(
      db.owner.query(
        "INSERT INTO app.transfer_attempts (reference, kind, owner_id, attempt, created_at, destination_key) VALUES (gen_random_uuid(), 'payout', $1, 9, now(), $2)",
        [payoutId, keyFingerprint(A, "payout")],
      ),
    ).rejects.toThrow(/transfer_attempts_key_with_hash/);
  });
});
