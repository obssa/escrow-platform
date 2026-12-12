import { err } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, DAY, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel } from "./cancel-agreement-flow.js";
import { expireIfOverdue } from "./expiry-flow.js";
import { pollOpenPayments, receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { requeueRefund, sendRefund, settleRefund } from "./refund-flow.js";
import { acceptDelivery, markDelivered, requeuePayout, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";
import { processInbox } from "./worker.js";

/**
 * The deal flows against a provider as strict as the Chapa adapter (security audit, Dec 2026, M0; the simulator's
 * `behaves: "like_chapa"`, docs/claims-register.md C2-C9, C15). The kind simulator the other tests use answers a lost
 * request again, says "not found" for what it never received, shows a payout the moment it is made, makes payouts on a
 * Sunday and never takes money back once paid. Chapa does none of that, so what works here is what will work with it.
 *
 * Problems the audit found that this provider shows are kept as tests expected to fail (`it.fails`), each named by its
 * item in the audit plan. The change that fixes one makes it an ordinary test; each states the outcome, not how.
 */

let db: TestDatabase;
const kit = createKit(() => db, { behaves: "like_chapa" });
const { sim, clock, context, key, active, agreed } = kit;
const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
/** Monday 30 Nov 2026, 12:00 in Addis Ababa: inside Chapa's transfer hours (claim C6). The kit's START is a Sunday. */
const MONDAY_NOON = START + DAY;
/** Longer than a request to open a checkout can still be running (`OPENING_MS` in the funding flow). */
const OPENING_OVER = 5 * 60_000;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  sim.topUp(ETB(100_000_000n));
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = MONDAY_NOON;
  Object.assign(sim.faults, {
    callback: "normal",
    transfers: "succeed",
    outages: 0,
    outageAfterEffect: false,
    resentRefund: "refused",
    visibleAfterMs: 0,
  });
  sim.takeDueCallbacks();
  await setPayoutsPaused(context(), "test", false);
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const deliverCallbacks = async (): Promise<void> => {
  for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
  await processInbox(context(), pass);
};
/** The reference a payout or refund is now sent under: a new one after a person sent it again. */
const current = async (table: "payouts" | "refunds", id: string): Promise<string> =>
  (await one(`SELECT coalesce(retry_reference, id)::text AS reference FROM app.${table} WHERE id = $1`, [id])).reference as string;
/** Whether a person was told about this payout or refund. */
const told = async (topic: "payout.attention" | "refund.attention", field: "payoutId" | "refundId", id: string) =>
  (await db.app.query(`SELECT 1 FROM app.outbox WHERE topic = $1 AND payload ->> $2 = $3`, [topic, field, id])).rows.length > 0;

/** A paid deal, delivered and accepted: its payout is queued. */
async function released() {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
  return { ...deal, payoutId: payout.id as string };
}

/** A paid deal both sides agree to cancel: the buyer's money goes back as a refund. */
async function cancelled() {
  const deal = await active();
  const asked = value(await askToCancel(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id })).response;
  value(
    await answerCancelRequest(
      context(),
      { userId: deal.seller },
      { idempotencyKey: key(), dealId: deal.deal.id, requestId: asked.cancelRequest?.id as string, agree: true },
    ),
  );
  const refund = await one("SELECT r.id, r.payment_id FROM app.refunds r JOIN app.payments p ON p.id = r.payment_id WHERE p.deal_id = $1", [deal.deal.id]);
  return { ...deal, refundId: refund.id as string, paymentId: refund.payment_id as string };
}

describe("what already works with a provider as strict as Chapa", () => {
  it("pays, holds, pays out and refunds, each once", async () => {
    const { payoutId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");

    const { refundId } = await cancelled();
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
    // The refund is told about its payment (charge.refunded): handled without harm.
    await deliverCallbacks();
    expect(sim.refundsMadeAgain).toBe(0);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a payout whose request never reached the provider is sent again and paid once", async () => {
    const { payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("a payout made but not yet shown, whose answer was lost, is never booked as failed, and is confirmed once shown (claim C7)", async () => {
    const { payoutId, holdingId } = await released();
    sim.faults.visibleAfterMs = 10 * 60_000;
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    // Sent again: Chapa refuses the reference used before, and cannot show the payout yet.
    await sendPayout(context(), payoutId);
    await settlePayout(context(), payoutId);
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    clock.now += 10 * 60_000;
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("a refund whose answer was lost, sent again and refused (claim C15), is never made twice and reaches a person", async () => {
    const { refundId } = await cancelled();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    sim.processOutgoing();
    for (let hours = 0; hours <= 26; hours += 2) {
      await sendRefund(context(), refundId);
      await settleRefund(context(), refundId);
      clock.now += 2 * HOUR;
    }
    expect(sim.refundsMadeAgain).toBe(0);
    expect(await told("refund.attention", "refundId", refundId)).toBe(true);
  });

  it("a full refund whose answer was lost, sent again and refused for being more than was paid, is never booked as failed and reaches a person", async () => {
    const { refundId, paymentId } = await cancelled();
    // The worst case while claim C15 is unconfirmed: a resend is made again if the payment still allows it. No refund
    // the flows make leaves room for a second (a cancelled deal's is all that was paid; a wrong payment's return keeps
    // only the provider's charge), so the resend is refused for being more than was paid, though the first was made.
    // That protection is the provider's refundable cap, itself unconfirmed for Chapa (claim C15).
    sim.faults.resentRefund = "made_again";
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    sim.processOutgoing();
    for (let hours = 0; hours <= 26; hours += 2) {
      await sendRefund(context(), refundId);
      await settleRefund(context(), refundId);
      clock.now += 2 * HOUR;
    }
    expect(sim.refundsMadeAgain).toBe(0);
    // The buyer has their money: it is not owed to them again, and a person looks.
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect(await told("refund.attention", "refundId", refundId)).toBe(true);
  });

  it("M4: the checkout whose answer was lost is closed and watched: money paid into it after all is found and owed back", async () => {
    const deal = await agreed();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect((await startPayment(context(), { userId: deal.buyer }, deal.deal.id)).ok).toBe(false);
    // The request that opened it is long over: its answer is lost for good.
    clock.now += OPENING_OVER;
    const lost = await one("SELECT id FROM app.payments WHERE deal_id = $1", [deal.deal.id]);
    const again = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    expect(again.paymentId).not.toBe(lost.id);
    expect(await one("SELECT state, reason, watch_until IS NOT NULL AS watched FROM app.payments WHERE id = $1", [lost.id])).toEqual({
      state: "EXPIRED",
      reason: "CHECKOUT_LOST",
      watched: true,
    });
    // Asking again gives the same new payment, not a third.
    expect(value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id)).paymentId).toBe(again.paymentId);
    // The buyer pays both: the new one funds the deal, the lost one is found by the poll and owed back.
    sim.faults.callback = "lost";
    expect(sim.customerPaysAt(again.checkoutUrl as string).ok).toBe(true);
    expect(sim.customerPays(lost.id as string).ok).toBe(true);
    await pollOpenPayments(context(), 50);
    expect(await one("SELECT state FROM app.deals WHERE id = $1", [deal.deal.id])).toEqual({ state: "ACTIVE" });
    expect(await balanceOf(db.app, accounts.owedBack(lost.id as string))).toBeGreaterThan(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("M4: a reference refused again is not chased further: one payment is closed, and the buyer is told to try later", async () => {
    const deal = await agreed();
    const refusing = context({ provider: kit.providerLike({ createCollection: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })) }) });
    await startPayment(refusing, { userId: deal.buyer }, deal.deal.id);
    clock.now += OPENING_OVER;
    expect(await startPayment(refusing, { userId: deal.buyer }, deal.deal.id)).toEqual({ ok: false, error: { code: "PROVIDER_UNAVAILABLE" } });
    const rows = (await db.app.query("SELECT state FROM app.payments WHERE deal_id = $1", [deal.deal.id])).rows;
    expect(rows.map((row) => row.state).sort()).toEqual(["CREATED", "EXPIRED"]);
  });

  it("M4: a checkout whose own request may still be opening it (a double click) is never closed", async () => {
    const deal = await agreed();
    const refusing = context({ provider: kit.providerLike({ createCollection: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })) }) });
    // Refused at once: the other copy's request, with the same reference, is still under way.
    expect(await startPayment(refusing, { userId: deal.buyer }, deal.deal.id)).toEqual({ ok: false, error: { code: "PROVIDER_UNAVAILABLE" } });
    expect((await db.app.query("SELECT state FROM app.payments WHERE deal_id = $1", [deal.deal.id])).rows).toEqual([{ state: "CREATED" }]);
    // That request's answer arrives, and the buyer pays where it says.
    const opened = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    expect(sim.customerPaysAt(opened.checkoutUrl as string).ok).toBe(true);
  });

  it("a failure told about a payment closed on our side since it was read changes nothing more", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    const closing = context({
      provider: kit.providerLike({
        verifyCollection: async (reference) => {
          await db.app.query("UPDATE app.payments SET state = 'EXPIRED', reason = 'CHECKOUT_LOST' WHERE id = $1", [reference]);
          const found = await sim.verifyCollection(reference);
          return found.ok ? { ok: true, value: { ...found.value, state: "failed" } } : found;
        },
      }),
    });
    expect(await settlePayment(closing, payment.paymentId)).toBe("already_settled");
    expect(await one("SELECT state, watch_until FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({ state: "EXPIRED", watch_until: null });
  });

  it("M4: a checkout another request opened meanwhile is kept, not closed", async () => {
    const deal = await agreed();
    // The provider refuses this copy because the other copy's request, with the same reference, got there first.
    const late = context({
      provider: kit.providerLike({
        createCollection: async (input) => {
          await db.app.query("UPDATE app.payments SET state = 'PENDING', checkout_url = 'https://pay.example/other' WHERE id = $1", [input.reference]);
          return err({ code: "REFERENCE_REUSED" });
        },
      }),
    });
    const answer = value(await startPayment(late, { userId: deal.buyer }, deal.deal.id));
    expect(answer.checkoutUrl).toBe("https://pay.example/other");
    expect((await db.app.query("SELECT 1 FROM app.payments WHERE deal_id = $1", [deal.deal.id])).rows).toHaveLength(1);
  });

  it("M3: a payout the provider refused outright is booked as failed, and a person can send it again", async () => {
    const { payoutId, holdingId } = await released();
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "BANK_CODE_UNKNOWN" })) }) });
    expect(await sendPayout(refusing, payoutId)).toBe("refused");
    // Certainly not made: the money is owed to the seller again, and a person is told.
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBeGreaterThan(0n);
    expect(await told("payout.attention", "payoutId", payoutId)).toBe(true);
    // Chapa never says it has no record of the old reference; the refusal itself is enough to send it again.
    value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "DESTINATION_FIXED" }));
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    // Asked about by its current reference, as the poll does: its id is the old one, given up.
    expect(await settlePayout(context(), await current("payouts", payoutId))).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("M3: a refund the provider refused outright is booked as failed, and a person can send it again", async () => {
    const { refundId, paymentId } = await cancelled();
    const refusing = context({ provider: kit.providerLike({ createRefund: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) });
    expect(await sendRefund(refusing, refundId)).toBe("refused");
    expect(await balanceOf(db.app, accounts.refundInTransit(refundId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBeGreaterThan(0n);
    value(await requeueRefund(context(), "finance_1", { idempotencyKey: key(), refundId, reason: "BALANCE_TOPPED_UP" }));
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), await current("refunds", refundId))).toBe("confirmed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("M3: a refusal after a request whose answer was lost proves nothing: the payout stays sent", async () => {
    const { payoutId } = await released();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendPayout(context(), payoutId)).toBe("retry");
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "CHAPA_400" })) }) });
    clock.now += HOUR;
    await sendPayout(refusing, payoutId);
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBeGreaterThan(0n);
    // A person cannot send it again under a new reference either: the provider may have made the first.
    expect((await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" })).ok).toBe(false);
  });

  it("M3: a refusal of a request sent again proves nothing, even when what was recorded of the first was lost (review of #205)", async () => {
    const { payoutId, holdingId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    // The provider took the first, but the record that it holds it was lost (a crash, a database error)...
    await db.owner.query("UPDATE app.transfer_attempts SET provider_has_it_at = NULL WHERE reference::text = $1", [payoutId]);
    // ...and the request sent again is refused: the first took the money out of the balance.
    const short = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "INSUFFICIENT_BALANCE" })) }) });
    expect(await sendPayout(short, payoutId)).not.toBe("refused");
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(0n);
    expect((await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" })).ok).toBe(false);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("M3: after a reference was said to be used before, a refusal proves nothing (review of #205)", async () => {
    const { payoutId } = await released();
    const reused = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REFERENCE_REUSED" })) }) });
    expect(await sendPayout(reused, payoutId)).toBe("retry");
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "CHAPA_400" })) }) });
    await sendPayout(refusing, payoutId);
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
  });

  it("M3: a refund refused after a request whose answer was lost stays sent", async () => {
    const { refundId, paymentId } = await cancelled();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    const refusing = context({ provider: kit.providerLike({ createRefund: () => Promise.resolve(err({ code: "REJECTED", reason: "CHAPA_400" })) }) });
    clock.now += HOUR;
    await sendRefund(refusing, refundId);
    expect(await one("SELECT state FROM app.refunds WHERE id = $1", [refundId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
  });

  it("M3: a refusal, once recorded, is never written over", async () => {
    const { payoutId } = await released();
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "CHAPA_400" })) }) });
    expect(await sendPayout(refusing, payoutId)).toBe("refused");
    await expect(db.owner.query("UPDATE app.transfer_attempts SET refused_at = NULL WHERE reference::text = $1", [payoutId])).rejects.toThrow(/set once/);
  });

  it("M3: a refusal of a payout the provider said it had proves nothing: the payout stays sent", async () => {
    const { payoutId } = await released();
    sim.faults.visibleAfterMs = 10 * 60_000;
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "CHAPA_400" })) }) });
    await sendPayout(refusing, payoutId);
    expect(await one("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).toEqual({ state: "SUBMITTED" });
    clock.now += 10 * 60_000;
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("M2: a refund whose answer was lost is never sent again; the poll asks, and a person is told after a day", async () => {
    const { refundId, paymentId } = await cancelled();
    // The worst case while claim C15 is unconfirmed: a refund sent again is made again.
    sim.faults.resentRefund = "made_again";
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    sim.processOutgoing();
    let sends = 0;
    const counting = context({
      provider: kit.providerLike({
        createRefund: (input) => {
          sends += 1;
          return sim.createRefund(input);
        },
      }),
    });
    for (let hours = 0; hours <= 26; hours += 2) {
      expect(await sendRefund(counting, refundId)).toBe("awaiting_answer");
      await settleRefund(counting, refundId);
      clock.now += 2 * HOUR;
    }
    expect(sends).toBe(0);
    expect(sim.refundsMadeAgain).toBe(0);
    expect(await one("SELECT state FROM app.refunds WHERE id = $1", [refundId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect(await told("refund.attention", "refundId", refundId)).toBe(true);
  });

  it("M2: a refund whose request never reached Chapa looks the same as one whose answer was lost: it waits for a person", async () => {
    const { refundId, paymentId } = await cancelled();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    for (let hours = 0; hours <= 26; hours += 2) {
      expect(await sendRefund(context(), refundId)).toBe("awaiting_answer");
      await settleRefund(context(), refundId);
      clock.now += 2 * HOUR;
    }
    expect(await one("SELECT state FROM app.refunds WHERE id = $1", [refundId])).toEqual({ state: "SUBMITTED" });
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect(await told("refund.attention", "refundId", refundId)).toBe(true);
  });

  it("M2: when the question about a lost answer gets no answer at all, the send is tried again later (review of #206)", async () => {
    const { refundId } = await cancelled();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    const silent = context({ provider: kit.providerLike({ verifyRefund: () => Promise.resolve(err({ code: "UNAVAILABLE", noAnswer: true })) }) });
    expect(await sendRefund(silent, refundId)).toBe("retry");
  });

  it("M2: a provider that says it never heard of the refund gets it again, once (review of #206)", async () => {
    const { refundId } = await cancelled();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: false });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    const neverHeard = context({ provider: kit.providerLike({ verifyRefund: () => Promise.resolve(err({ code: "NOT_FOUND" })) }) });
    expect(await sendRefund(neverHeard, refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
  });

  it("a payment reversed before it was settled funds nothing", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    sim.customerPays(payment.paymentId);
    sim.reverseCollection(payment.paymentId);
    await deliverCallbacks();
    expect(await one("SELECT state FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({ state: "FAILED" });
    expect(await one("SELECT state FROM app.deals WHERE id = $1", [deal.deal.id])).toEqual({ state: "AGREED" });
    expect(await balanceOf(db.app, accounts.dealHeld(deal.holdingId))).toBe(0n);
  });
});

describe("what the audit found, shown by the strict provider (fixed by the item named)", () => {
  it("M4: a lost answer to opening the checkout leaves the deal payable", async () => {
    const deal = await agreed();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    // The checkout was opened at the provider, but its answer was lost.
    expect((await startPayment(context(), { userId: deal.buyer }, deal.deal.id)).ok).toBe(false);
    // The request that opened it is long over: its answer is lost for good.
    clock.now += OPENING_OVER;
    // Asking again must give the buyer somewhere to pay, though Chapa refuses the same tx_ref again.
    const again = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    expect(sim.customerPaysAt(again.checkoutUrl as string).ok).toBe(true);
    await deliverCallbacks();
    expect(await one("SELECT state FROM app.deals WHERE id = $1", [deal.deal.id])).toEqual({ state: "ACTIVE" });
  });

  it.fails("M2-M3: a payout queued on Saturday evening is paid on Monday, with no person told", async () => {
    // Saturday 5 Dec 2026, 17:00 in Addis Ababa: after Chapa's transfer hours (claim C6).
    clock.now = Date.UTC(2026, 11, 5, 14, 0, 0);
    const { payoutId } = await released();
    for (let hours = 0; hours < 40; hours += 4) {
      await sendPayout(context(), payoutId);
      await settlePayout(context(), payoutId);
      clock.now += 4 * HOUR;
    }
    // Monday 7 Dec, 09:00 in Addis Ababa.
    clock.now = Date.UTC(2026, 11, 7, 6, 0, 0);
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    // Waiting for the provider's hours is not a problem for a person.
    expect(await told("payout.attention", "payoutId", payoutId)).toBe(false);
  });

  it.fails("M1: a payment reversed after it funded a deal stops its payout", async () => {
    const deal = await active();
    const payment = await one("SELECT id FROM app.payments WHERE deal_id = $1", [deal.deal.id]);
    expect(sim.reverseCollection(payment.id as string).ok).toBe(true);
    await deliverCallbacks();
    // The deal may be frozen and refuse these; either way nothing may be paid out of money that is gone.
    await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id });
    await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id });
    const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
    if (payout !== undefined) await sendPayout(context(), payout.id as string);
    const sent = await one("SELECT count(*)::int AS n FROM app.payouts WHERE deal_id = $1 AND state IN ('SUBMITTED', 'CONFIRMED')", [deal.deal.id]);
    expect(sent).toEqual({ n: 0 });
  });

  it.fails("M1: a payout that comes back after it was confirmed is owed to the seller again", async () => {
    const { payoutId, holdingId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    sim.takeDueCallbacks();
    expect(sim.bounceOutgoing(payoutId).ok).toBe(true);
    await deliverCallbacks();
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBeGreaterThan(0n);
  });

  it.fails("M5: a payment made after we stopped watching it is found, and owed back", async () => {
    const deal = await agreed();
    const payment = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    // The deal expires unpaid; its payment is watched for a while, then no more.
    clock.now += 30 * DAY;
    await expireIfOverdue(context(), deal.deal.id);
    clock.now += 30 * DAY;
    await pollOpenPayments(context(), 50);
    // Chapa's checkout never expires: the buyer pays it now, and the callback is lost.
    sim.faults.callback = "lost";
    expect(sim.customerPaysAt(payment.checkoutUrl as string).ok).toBe(true);
    await pollOpenPayments(context(), 50);
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBeGreaterThan(0n);
  });
});
