import { PLACEHOLDER_RULE_SET } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel, withdrawCancelRequest } from "./cancel-agreement-flow.js";
import { enterHandoverCode, issueHandoverCode } from "./handover-flow.js";
import { sendRefund, settleRefund } from "./refund-flow.js";
import { markDelivered } from "./release-flow.js";

/**
 * Cancelling a paid deal by agreement (R2 step 6; docs/03, section 4.5). One side asks, the other agrees, and the
 * money held goes back to the buyer by the same steps as any money owed back. Once the deal moves on, a request lapses.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, active, key } = kit;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
const inPerson = { delivery: { method: "in_person_code" as const, deadline: START + 30 * 24 * HOUR } };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  // Our own money at the provider, which covers its charge when the platform bears it.
  sim.topUp(ETB(100_000_000n));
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
const ask = (userId: string, dealId: string, ctx = context()) => askToCancel(ctx, { userId }, { idempotencyKey: key(), dealId });
const answer = (userId: string, dealId: string, requestId: string, agree: boolean, ctx = context(), idempotencyKey = key()) =>
  answerCancelRequest(ctx, { userId }, { idempotencyKey, dealId, requestId, agree });
const withdraw = (userId: string, dealId: string, requestId: string) =>
  withdrawCancelRequest(context(), { userId }, { idempotencyKey: key(), dealId, requestId });
const requestOf = async (userId: string, dealId: string) => value(await ask(userId, dealId)).response.cancelRequest?.id as string;

describe("both sides agree", () => {
  it("the seller asks, the buyer agrees: the deal is cancelled and everything held goes back to the buyer, once", async () => {
    const { deal, buyer, seller, holdingId } = await active();
    const asked = value(await ask(seller, deal.id)).response;
    expect(asked.cancelRequest).toMatchObject({ askedBy: "seller", askedAt: START });
    const requestId = asked.cancelRequest?.id as string;

    const request = key();
    const done = value(await answer(buyer, deal.id, requestId, true, context(), request));
    expect(done.response).toMatchObject({
      state: "CANCELLED",
      cancelRequest: null,
      holding: { state: "REFUND_PENDING" },
      moneyBack: { amount: { amount: "100000", currency: "ETB" }, returned: false },
    });
    expect(value(await answer(buyer, deal.id, requestId, true, context(), request)).replayed).toBe(true);

    const paymentId = (await one("SELECT id FROM app.payments WHERE holding_id = $1 AND result = 'funded'", [holdingId])).id as string;
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(100_000n);
    const refund = await one("SELECT id, source, state, amount::text AS amount, reason, holding_id::text AS holding FROM app.refunds WHERE holding_id = $1", [
      holdingId,
    ]);
    expect(refund).toMatchObject({ source: "cancelled", state: "QUEUED", amount: "100000", reason: "CANCELLED_BY_AGREEMENT", holding: holdingId });
    expect(
      await one("SELECT outcome, record -> 'amounts' -> 'toBuyer' ->> 'amount' AS back FROM app.decisions WHERE deal_id = $1 AND kind = 'mutual_cancel'", [
        deal.id,
      ]),
    ).toEqual({
      outcome: "allow",
      back: "100000",
    });
    expect(await one("SELECT event, from_state, to_state FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "mutual_cancel",
      from_state: "ACTIVE",
      to_state: "CANCELLED",
    });
    expect(await one("SELECT state, closed_by_id FROM app.cancel_requests WHERE id = $1", [requestId])).toEqual({ state: "ACCEPTED", closed_by_id: buyer });
    const topics = await db.app.query(
      "SELECT topic, payload ->> 'by' AS by FROM app.outbox WHERE payload ->> 'dealId' = $1 AND topic LIKE 'deal.cancel%' ORDER BY id",
      [deal.id],
    );
    expect(topics.rows).toEqual([
      { topic: "deal.cancel_requested", by: "seller" },
      { topic: "deal.cancelled", by: "both" },
    ]);

    // The refund goes out and is confirmed: the holding is refunded, and nothing is owed any more.
    expect(await sendRefund(context(), refund.id)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refund.id)).toBe("confirmed");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("REFUNDED");
    expect((await one("SELECT 1 AS ok FROM app.refunds WHERE holding_id = $1 AND state = 'CONFIRMED'", [holdingId])).ok).toBe(1);
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("when the rule set makes the buyer bear the provider's charge, it is kept and the rest goes back", async () => {
    const buyerBears = context({ ruleSets: [{ ...PLACEHOLDER_RULE_SET, refund: { providerChargeBorneBy: "buyer" } }] });
    const { deal, buyer, seller, holdingId } = await active();
    const requestId = await requestOf(buyer, deal.id);
    value(await answer(seller, deal.id, requestId, true, buyerBears));
    const paymentId = (await one("SELECT id FROM app.payments WHERE holding_id = $1", [holdingId])).id as string;
    // The simulator's charge is 1.5%.
    expect(await balanceOf(db.app, accounts.owedBack(paymentId))).toBe(98_500n);
    expect((await one("SELECT amount::text AS amount FROM app.refunds WHERE holding_id = $1", [holdingId])).amount).toBe("98500");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("who may do what", () => {
  it("each side does only its own part, and a request is answered once", async () => {
    const { deal, buyer, seller } = await active();
    const requestId = await requestOf(seller, deal.id);
    // Asking again changes nothing; the other side answers instead of asking.
    expect(value(await ask(seller, deal.id)).response.cancelRequest?.id).toBe(requestId);
    expect(failure(await ask(buyer, deal.id))).toEqual({ code: "OTHER_SIDE_ASKED" });
    expect(failure(await answer(seller, deal.id, requestId, true))).toEqual({ code: "ONLY_THE_OTHER_SIDE_ANSWERS" });
    expect(failure(await withdraw(buyer, deal.id, requestId))).toEqual({ code: "ONLY_THE_ASKER_WITHDRAWS" });
    expect(failure(await answer("stranger", deal.id, requestId, true))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await ask("stranger", deal.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await withdraw("stranger", deal.id, requestId))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await answer(buyer, deal.id, "not-a-request", true))).toEqual({ code: "REQUEST_NOT_FOUND" });
    expect(failure(await withdraw(seller, deal.id, crypto.randomUUID()))).toEqual({ code: "REQUEST_NOT_FOUND" });

    // Declined: closed, the deal goes on, and either side may ask again later.
    expect(value(await answer(buyer, deal.id, requestId, false)).response).toMatchObject({ state: "ACTIVE", cancelRequest: null });
    expect(failure(await answer(buyer, deal.id, requestId, true))).toEqual({ code: "REQUEST_CLOSED" });
    expect(failure(await withdraw(seller, deal.id, requestId))).toEqual({ code: "REQUEST_CLOSED" });
    const second = await requestOf(buyer, deal.id);
    expect(second).not.toBe(requestId);
    expect(value(await withdraw(buyer, deal.id, second)).response.cancelRequest).toBeNull();
    expect(await one("SELECT state, closed_by_id FROM app.cancel_requests WHERE id = $1", [second])).toEqual({ state: "WITHDRAWN", closed_by_id: buyer });
    // A request of another deal is not this deal's.
    const other = await active();
    const elsewhere = await requestOf(other.seller, other.deal.id);
    expect(failure(await answer(buyer, deal.id, elsewhere, true))).toEqual({ code: "REQUEST_NOT_FOUND" });
  });

  it("only a paid deal still simply held: before payment, either side cancels alone", async () => {
    const { deal, seller } = await agreed();
    expect(failure(await ask(seller, deal.id))).toEqual({ code: "WRONG_STATE", state: "AGREED" });
  });

  it("is refused under a rule set that cannot be read", async () => {
    const { deal, buyer, seller } = await active();
    const requestId = await requestOf(buyer, deal.id);
    expect(failure(await answer(seller, deal.id, requestId, true, context({ ruleSets: [] })))).toEqual({ code: "RULES_UNAVAILABLE" });
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("ACTIVE");
  });
});

describe("the deal moves on", () => {
  it("a request open when the seller marks the deal delivered lapses, and can no longer be agreed", async () => {
    const { deal, buyer, seller } = await active();
    const requestId = await requestOf(buyer, deal.id);
    value(await markDelivered(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }));
    expect(await one("SELECT state, closed_by_id FROM app.cancel_requests WHERE id = $1", [requestId])).toEqual({ state: "LAPSED", closed_by_id: "" });
    // How it closed is in the deal's history too.
    expect(await one("SELECT event, actor FROM app.deal_events WHERE deal_id = $1 AND event LIKE 'cancel%' ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "cancel_request_lapsed",
      actor: "system",
    });
    expect(failure(await answer(seller, deal.id, requestId, true))).toEqual({ code: "REQUEST_CLOSED" });
    expect(failure(await ask(seller, deal.id))).toEqual({ code: "WRONG_STATE", state: "INSPECTING" });
  });

  it("agreeing and the handover code at the same moment: the money is either refunded or released, never both", async () => {
    for (let n = 0; n < 4; n += 1) {
      const { deal, buyer, seller, holdingId } = await active(inPerson);
      const requestId = await requestOf(seller, deal.id);
      const code = value(await issueHandoverCode(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).code as string;
      const [agreed, handed] = await Promise.all([
        answer(buyer, deal.id, requestId, true),
        enterHandoverCode(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, code }),
      ]);
      const state = (await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state as string;
      const refunds = Number((await one("SELECT count(*) AS n FROM app.refunds WHERE holding_id = $1", [holdingId])).n);
      const payouts = Number((await one("SELECT count(*) AS n FROM app.payouts WHERE holding_id = $1", [holdingId])).n);
      if (state === "CANCELLED") {
        expect(agreed.ok).toBe(true);
        expect([refunds, payouts]).toEqual([1, 0]);
      } else {
        expect(handed.ok && handed.value.response.accepted).toBe(true);
        expect(failure(agreed)).toEqual({ code: "REQUEST_CLOSED" });
        expect([refunds, payouts]).toEqual([0, 1]);
      }
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("a holding the code cannot account for", () => {
  it("one funded by more than one payment is never refunded automatically", async () => {
    const { deal, buyer, seller, holdingId } = await active();
    const requestId = await requestOf(buyer, deal.id);
    await db.owner.query(
      `INSERT INTO app.payments (deal_id, holding_id, state, provider, amount, currency, expires_at, result, created_at, updated_at)
       VALUES ($1, $2, 'SUCCEEDED', 'sim', 1, 'ETB', now(), 'funded', now(), now())`,
      [deal.id, holdingId],
    );
    await expect(answer(seller, deal.id, requestId, true)).rejects.toThrow(/2 funding payments/);
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("ACTIVE");
  });
});

describe("review of #39", () => {
  it("money not simply held (frozen) is never touched: the deal is not cancelled", async () => {
    const { deal, buyer, seller, holdingId } = await active();
    const requestId = await requestOf(buyer, deal.id);
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE id = $1", [holdingId]);
    expect(failure(await answer(seller, deal.id, requestId, true))).toEqual({ code: "MONEY_NOT_SIMPLY_HELD" });
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("ACTIVE");
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
    expect((await db.app.query("SELECT 1 FROM app.refunds WHERE deal_id = $1", [deal.id])).rows).toHaveLength(0);
  });

  it("who asked, withdrew, declined and agreed is in the deal's history, which nobody can change", async () => {
    const { deal, buyer, seller } = await active();
    const first = await requestOf(seller, deal.id);
    value(await withdraw(seller, deal.id, first));
    const second = await requestOf(seller, deal.id);
    value(await answer(buyer, deal.id, second, false));
    const third = await requestOf(seller, deal.id);
    value(await answer(buyer, deal.id, third, true));
    const history = await db.app.query(
      "SELECT event, from_state, to_state, actor, actor_id FROM app.deal_events WHERE deal_id = $1 AND event LIKE '%cancel%' ORDER BY id",
      [deal.id],
    );
    expect(history.rows).toEqual([
      { event: "cancel_requested", from_state: "ACTIVE", to_state: "ACTIVE", actor: "seller", actor_id: seller },
      { event: "cancel_withdrawn", from_state: "ACTIVE", to_state: "ACTIVE", actor: "seller", actor_id: seller },
      { event: "cancel_requested", from_state: "ACTIVE", to_state: "ACTIVE", actor: "seller", actor_id: seller },
      { event: "cancel_declined", from_state: "ACTIVE", to_state: "ACTIVE", actor: "buyer", actor_id: buyer },
      { event: "cancel_requested", from_state: "ACTIVE", to_state: "ACTIVE", actor: "seller", actor_id: seller },
      { event: "mutual_cancel", from_state: "ACTIVE", to_state: "CANCELLED", actor: "buyer", actor_id: buyer },
    ]);
  });

  it("the handover code first: the request lapses; agreeing first: the code no longer works", async () => {
    const codeFirst = await active(inPerson);
    const lapsing = await requestOf(codeFirst.seller, codeFirst.deal.id);
    const code = value(await issueHandoverCode(context(), { userId: codeFirst.buyer }, { idempotencyKey: key(), dealId: codeFirst.deal.id })).code as string;
    expect(
      value(await enterHandoverCode(context(), { userId: codeFirst.seller }, { idempotencyKey: key(), dealId: codeFirst.deal.id, code })).response.accepted,
    ).toBe(true);
    expect(failure(await answer(codeFirst.buyer, codeFirst.deal.id, lapsing, true))).toEqual({ code: "REQUEST_CLOSED" });

    const agreedFirst = await active(inPerson);
    const request = await requestOf(agreedFirst.seller, agreedFirst.deal.id);
    const later = value(await issueHandoverCode(context(), { userId: agreedFirst.buyer }, { idempotencyKey: key(), dealId: agreedFirst.deal.id }))
      .code as string;
    value(await answer(agreedFirst.buyer, agreedFirst.deal.id, request, true));
    const entered = await enterHandoverCode(context(), { userId: agreedFirst.seller }, { idempotencyKey: key(), dealId: agreedFirst.deal.id, code: later });
    expect(entered.ok).toBe(false);
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE deal_id = $1", [agreedFirst.deal.id])).rows).toHaveLength(0);
  });

  it("states that cannot happen stop with an error instead of moving money: a second refund, a holding not waiting", async () => {
    const twice = await active();
    const requestId = await requestOf(twice.buyer, twice.deal.id);
    const paymentId = (await one("SELECT id FROM app.payments WHERE holding_id = $1", [twice.holdingId])).id as string;
    await db.owner.query(
      `INSERT INTO app.refunds (deal_id, payment_id, holding_id, source, state, provider, amount, currency, reason, created_at, updated_at)
       VALUES ($1, $2, $3, 'cancelled', 'QUEUED', 'sim', 1, 'ETB', 'CANCELLED_BY_AGREEMENT', now(), now())`,
      [twice.deal.id, paymentId, twice.holdingId],
    );
    await expect(answer(twice.seller, twice.deal.id, requestId, true)).rejects.toThrow(/already has a refund/);

    const moved = await active();
    value(await answer(moved.seller, moved.deal.id, await requestOf(moved.buyer, moved.deal.id), true));
    const refundId = (await one("SELECT id FROM app.refunds WHERE holding_id = $1", [moved.holdingId])).id as string;
    await db.owner.query("UPDATE app.holdings SET state = 'FUNDED' WHERE id = $1", [moved.holdingId]);
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    await expect(settleRefund(context(), refundId)).rejects.toThrow(/not waiting for its refund/);
  });
});
