import { ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { getDeal } from "./agreement-flow.js";
import { cancelDeal } from "./cancel-flow.js";
import { pollOpenPayments, settlePayment, startPayment } from "./funding-flow.js";

/**
 * Cancelling before the deal is paid (R2 step 6; docs/03, section 4.5). Either side may, and nothing moves. A buyer
 * who has paid gets the deal; a payment still in progress is closed and watched, and money paid later goes back.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, proposed, agreed, active, providerLike, key } = kit;
const DAY = 24 * 3_600_000;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const dealState = async (dealId: string) => (await one("SELECT state FROM app.deals WHERE id = $1", [dealId])).state as string;
const cancel = (ctx: ReturnType<typeof context>, userId: string, dealId: string, idempotencyKey = key()) =>
  cancelDeal(ctx, { userId }, { idempotencyKey, dealId });

describe("before anyone has paid", () => {
  it("either side cancels a proposal; it is recorded with who did it, and the other side is to be told", async () => {
    const { deal, buyer } = await proposed();
    const request = key();
    const cancelled = value(await cancel(context(), buyer, deal.id, request));
    expect(cancelled.response.state).toBe("CANCELLED");
    // Asking again with the same key gives the same answer and does nothing more.
    expect(value(await cancel(context(), buyer, deal.id, request)).replayed).toBe(true);
    expect(
      await one("SELECT event, from_state, to_state, actor, actor_id FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id]),
    ).toEqual({
      event: "cancel",
      from_state: "PROPOSED",
      to_state: "CANCELLED",
      actor: "buyer",
      actor_id: buyer,
    });
    expect(
      await one("SELECT outcome, record -> 'inputs' ->> 'side' AS side FROM app.decisions WHERE deal_id = $1 AND kind = 'deal_cancel'", [deal.id]),
    ).toEqual({
      outcome: "allow",
      side: "buyer",
    });
    expect((await db.app.query("SELECT payload FROM app.outbox WHERE topic = 'deal.cancelled' AND payload ->> 'dealId' = $1", [deal.id])).rows).toEqual([
      { payload: { dealId: deal.id, by: "buyer" } },
    ]);
    // Once cancelled, it stays so.
    expect(failure(await cancel(context(), buyer, deal.id))).toEqual({ code: "NOT_CANCELLABLE" });
  });

  it("the seller cancels an agreed deal nobody paid; its empty holding closes", async () => {
    const { deal, seller, holdingId } = await agreed();
    expect(value(await cancel(context(), seller, deal.id)).response.state).toBe("CANCELLED");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("CLOSED");
    expect(await one("SELECT actor FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({ actor: "seller" });
  });

  it("someone outside the deal is told it does not exist, and nothing is asked of the provider for them", async () => {
    const { deal, buyer } = await agreed();
    value(await startPayment(context(), { userId: buyer }, deal.id));
    let asked = 0;
    const counting = context({
      provider: providerLike({
        verifyCollection: (reference) => {
          asked += 1;
          return sim.verifyCollection(reference);
        },
      }),
    });
    expect(failure(await cancel(counting, "stranger", deal.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await cancel(counting, buyer, "not-a-deal"))).toEqual({ code: "NOT_FOUND" });
    expect(asked).toBe(0);
    expect(await dealState(deal.id)).toBe("AGREED");
  });

  it("is refused under a rule set that cannot be read", async () => {
    const { deal, buyer } = await proposed();
    expect(failure(await cancel(context({ ruleSets: [] }), buyer, deal.id))).toEqual({ code: "RULES_UNAVAILABLE" });
    expect(await dealState(deal.id)).toBe("PROPOSED");
  });
});

describe("a payment on its way", () => {
  it("a buyer who has paid gets the deal, even when the provider's message was lost: one side alone can no longer cancel", async () => {
    const { deal, buyer, seller, holdingId } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.faults.callback = "lost";
    sim.customerPays(payment.paymentId);
    expect(failure(await cancel(context(), seller, deal.id))).toEqual({ code: "NEEDS_BOTH_SIDES" });
    expect(await dealState(deal.id)).toBe("ACTIVE");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });

  it("a payment still in progress is closed and watched; paid after all, the money goes back automatically", async () => {
    const { deal, buyer, seller } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    expect(value(await cancel(context(), seller, deal.id)).response.state).toBe("CANCELLED");
    expect(await one("SELECT state, reason, watch_until IS NOT NULL AS watched FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({
      state: "EXPIRED",
      reason: "DEAL_CANCELLED",
      watched: true,
    });
    // The buyer pays on the provider's page anyway, and the message is lost: the watch finds it.
    sim.faults.callback = "lost";
    sim.customerPays(payment.paymentId);
    expect((await pollOpenPayments(context(), 100)).unmatched).toBe(1);
    expect(await one("SELECT state, result, reason FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({
      state: "SUCCEEDED",
      result: "unmatched",
      reason: "LATE_SUCCESS",
    });
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(100_000n);
    expect((await one("SELECT state FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).state).toBe("QUEUED");
    expect(await dealState(deal.id)).toBe("CANCELLED");
    // Both sides are told the money is going back, not that nothing was paid (review of #40).
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).moneyBack).toEqual({ amount: { amount: "100000", currency: "ETB" }, returned: false });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is refused while the provider cannot say whether the buyer paid", async () => {
    const { deal, buyer } = await agreed();
    value(await startPayment(context(), { userId: buyer }, deal.id));
    const silent = context({ provider: providerLike({ verifyCollection: () => Promise.resolve({ ok: false, error: { code: "UNAVAILABLE" } }) }) });
    expect(failure(await cancel(silent, buyer, deal.id))).toEqual({ code: "PROVIDER_UNANSWERED" });
    expect(await dealState(deal.id)).toBe("AGREED");
    // Once the provider answers, it goes ahead.
    expect(value(await cancel(context(), buyer, deal.id)).response.state).toBe("CANCELLED");
  });

  it("a payment started while the request was being answered is not closed unasked: the person tries again", async () => {
    const { deal, buyer } = await agreed();
    const first = value(await startPayment(context(), { userId: buyer }, deal.id));
    let replaced = false;
    const racing = context({
      provider: providerLike({
        verifyCollection: async (reference) => {
          const answer = await sim.verifyCollection(reference);
          if (!replaced) {
            // The first payment fails, and the buyer starts another before the cancel takes the deal's lock.
            replaced = true;
            sim.customerFails(first.paymentId);
            await db.owner.query("UPDATE app.payments SET state = 'FAILED' WHERE id = $1", [first.paymentId]);
            value(await startPayment(context(), { userId: buyer }, deal.id));
          }
          return answer;
        },
      }),
    });
    expect(failure(await cancel(racing, buyer, deal.id))).toEqual({ code: "PAYMENT_JUST_STARTED" });
    expect(await dealState(deal.id)).toBe("AGREED");
    expect(value(await cancel(context(), buyer, deal.id)).response.state).toBe("CANCELLED");
  });
});

describe("once the money is held", () => {
  it("one side alone cannot cancel; a finished deal cannot be cancelled at all", async () => {
    const { deal, buyer, seller } = await active();
    expect(failure(await cancel(context(), buyer, deal.id))).toEqual({ code: "NEEDS_BOTH_SIDES" });
    expect(failure(await cancel(context(), seller, deal.id))).toEqual({ code: "NEEDS_BOTH_SIDES" });
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).state).toBe("ACTIVE");

    clock.now = START + DAY;
    const { deal: expired, seller: other } = await proposed();
    await db.owner.query("UPDATE app.deals SET state = 'EXPIRED' WHERE id = $1", [expired.id]);
    expect(failure(await cancel(context(), other, expired.id))).toEqual({ code: "NOT_CANCELLABLE" });
  });
});

describe("review of #37", () => {
  it("cancelled while the checkout was being opened: no checkout is handed out, and money paid anyway still goes back", async () => {
    const { deal, buyer, seller } = await agreed();
    let paymentId = "";
    const opening = context({
      provider: providerLike({
        createCollection: async (input) => {
          if (paymentId === "") {
            paymentId = input.reference;
            value(await cancelDeal(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }));
            // The provider has not heard of it yet: that does not end the watch.
            await pollOpenPayments(context(), 100);
          }
          return sim.createCollection(input);
        },
      }),
    });
    expect(failure(await startPayment(opening, { userId: buyer }, deal.id))).toEqual({ code: "WRONG_STATE", state: "CANCELLED" });
    expect((await one("SELECT watch_until IS NOT NULL AS watched FROM app.payments WHERE id = $1", [paymentId])).watched).toBe(true);
    // The buyer pays all the same (a payment request already on their phone), and the message is lost.
    sim.faults.callback = "lost";
    expect(sim.customerPays(paymentId).ok).toBe(true);
    clock.now = START + 60_000;
    expect((await pollOpenPayments(context(), 100)).unmatched).toBe(1);
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(100_000n);
    expect((await one("SELECT state FROM app.refunds WHERE payment_id = $1", [paymentId])).state).toBe("QUEUED");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("two copies of the same request to pay, one opening it first, give the same place to pay", async () => {
    const { deal, buyer } = await agreed();
    let copy: Awaited<ReturnType<typeof startPayment>> | null = null;
    const racing = context({
      provider: providerLike({
        createCollection: async (input) => {
          if (copy === null) copy = await startPayment(context(), { userId: buyer }, deal.id);
          return sim.createCollection(input);
        },
      }),
    });
    const first = value(await startPayment(racing, { userId: buyer }, deal.id));
    expect(first).toEqual(value(copy as unknown as Awaited<ReturnType<typeof startPayment>>));
  });

  it("a cancelled payment is watched until well after its checkout stops being payable", async () => {
    const { deal, buyer, seller } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    value(await cancelDeal(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }));
    const row = await one(
      "SELECT (extract(epoch FROM watch_until) * 1000)::bigint::text AS until, (extract(epoch FROM expires_at) * 1000)::bigint::text AS payable FROM app.payments WHERE id = $1",
      [payment.paymentId],
    );
    expect(Number(row.until)).toBe(Number(row.payable) + 3 * DAY);
  });

  it("a request with a key that can never be used asks nothing of the provider", async () => {
    const { deal, buyer } = await agreed();
    value(await startPayment(context(), { userId: buyer }, deal.id));
    let asked = 0;
    const counting = context({
      provider: providerLike({
        verifyCollection: (reference) => {
          asked += 1;
          return sim.verifyCollection(reference);
        },
      }),
    });
    expect(failure(await cancelDeal(counting, { userId: buyer }, { idempotencyKey: "", dealId: deal.id }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(asked).toBe(0);
  });

  it("a payment recorded after the provider was asked, before the deal is locked, keeps the deal", async () => {
    const { deal, buyer, seller, holdingId } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    const stale = context({
      provider: providerLike({
        verifyCollection: async (reference) => {
          const before = value(await sim.verifyCollection(reference));
          // The buyer pays, and its message is handled, just after the provider said "in progress".
          sim.customerPays(payment.paymentId);
          expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
          return ok(before);
        },
      }),
    });
    expect(failure(await cancelDeal(stale, { userId: seller }, { idempotencyKey: key(), dealId: deal.id }))).toEqual({ code: "NEEDS_BOTH_SIDES" });
    expect(await dealState(deal.id)).toBe("ACTIVE");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });
});
