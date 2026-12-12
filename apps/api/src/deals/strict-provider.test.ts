import { err } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel } from "./cancel-agreement-flow.js";
import { receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { sendRefund, settleRefund } from "./refund-flow.js";
import { acceptDelivery, markDelivered, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";
import { processInbox } from "./worker.js";

/**
 * The deal flows against a provider as strict as the Chapa adapter (security audit, Dec 2026, M0; the simulator's
 * `behaves: "like_chapa"`, docs/claims-register.md C2-C8, C15). The kind simulator the other tests use answers a lost
 * request again, says "not found" for what it never received, and never takes money back once paid. Chapa does none of
 * that, so what works here is what will work with it.
 *
 * Problems the audit found that this provider shows are kept below as tests expected to fail (`it.fails`), each named
 * by its item in the audit plan; the change that fixes one makes it an ordinary test.
 */

let db: TestDatabase;
const kit = createKit(() => db, { behaves: "like_chapa" });
const { sim, clock, context, key, active, agreed } = kit;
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
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false, resentRefund: "refused" });
  sim.takeDueCallbacks();
  await setPayoutsPaused(context(), "test", false);
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const deliverCallbacks = async (): Promise<void> => {
  for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
  await processInbox(context(), pass);
};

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
  const refund = await one("SELECT r.id FROM app.refunds r JOIN app.payments p ON p.id = r.payment_id WHERE p.deal_id = $1", [deal.deal.id]);
  return { ...deal, refundId: refund.id as string };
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
});

describe("what the audit found, shown by the strict provider (fixed by the item named)", () => {
  it.fails("M4: a lost answer to opening the checkout leaves the deal payable", async () => {
    const deal = await agreed();
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    // The checkout was opened at the provider, but its answer was lost.
    const first = await startPayment(context(), { userId: deal.buyer }, deal.deal.id);
    expect(first.ok).toBe(false);
    // Asking again must give the buyer somewhere to pay: Chapa refuses the same tx_ref again.
    const again = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
    expect(sim.customerPays(again.paymentId).ok).toBe(true);
    expect(await settlePayment(context(), again.paymentId)).toBe("funded");
  });

  it.fails("M2: a refund whose answer was lost is never sent again; it waits for a person", async () => {
    const { refundId } = await cancelled();
    // The worst case while claim C15 is unconfirmed: a refund sent again is made again.
    sim.faults.resentRefund = "made_again";
    Object.assign(sim.faults, { outages: 1, outageAfterEffect: true });
    expect(await sendRefund(context(), refundId)).toBe("retry");
    // The provider made it, but can never be asked about it: its id came in the lost answer (claim C8).
    for (let round = 0; round < 3; round += 1) {
      await sendRefund(context(), refundId);
      await settleRefund(context(), refundId);
      clock.now += 60 * 60_000;
    }
    expect(sim.refundsMadeAgain).toBe(0);
    expect(await one("SELECT state FROM app.refunds WHERE id = $1", [refundId])).toEqual({ state: "NEEDS_ATTENTION" });
  });

  it.fails("M3: a payout the provider refused is booked as failed, though Chapa never answers that it is not found", async () => {
    const { payoutId, holdingId } = await released();
    const refusing = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "REJECTED", reason: "BANK_CODE_UNKNOWN" })) }) });
    await sendPayout(refusing, payoutId);
    for (let round = 0; round < 3; round += 1) {
      await settlePayout(context(), payoutId);
      clock.now += 60 * 60_000;
    }
    // Certainly not made: the money is owed to the seller again and a person is told.
    expect(await balanceOf(db.app, accounts.payoutInTransit(payoutId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBeGreaterThan(0n);
  });

  it.fails("M1: a payment reversed after it funded a deal stops its payout", async () => {
    const deal = await active();
    const payment = await one("SELECT id FROM app.payments WHERE deal_id = $1", [deal.deal.id]);
    expect(sim.reverseCollection(payment.id as string).ok).toBe(true);
    await deliverCallbacks();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payout = await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
    // The money is gone: nothing may be paid out of it.
    expect(payout === undefined || (await sendPayout(context(), payout.id as string)) !== "submitted").toBe(true);
  });

  it.fails("M1: a payout that comes back after it was confirmed is owed to the seller again, and a person is told", async () => {
    const { payoutId, holdingId } = await released();
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
    sim.takeDueCallbacks();
    expect(sim.bounceOutgoing(payoutId).ok).toBe(true);
    await deliverCallbacks();
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBeGreaterThan(0n);
  });
});
