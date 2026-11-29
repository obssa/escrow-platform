import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { openDispute } from "./dispute-flow.js";
import { answerOffer, makeOffer, withdrawOffer } from "./dispute-offer-flow.js";
import { sendRefund, settleRefund } from "./refund-flow.js";

/**
 * Offers that settle a dispute (R2 step 7; docs/03, section 8). Either side offers a release or a refund; only the
 * other side can accept, and accepting carries it out at once: the seller is paid, or the buyer gets the money back.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, active, key } = kit;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
const inPerson = { delivery: { method: "in_person_code" as const, deadline: START + 30 * 24 * HOUR } };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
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
const offer = (userId: string, dealId: string, kind: "RELEASE" | "REFUND") => makeOffer(context(), { userId }, { idempotencyKey: key(), dealId, kind });
const answer = (userId: string, dealId: string, offerId: string, accept: boolean, ctx = context(), idempotencyKey = key()) =>
  answerOffer(ctx, { userId }, { idempotencyKey, dealId, offerId, accept });
const withdraw = (userId: string, dealId: string, offerId: string) => withdrawOffer(context(), { userId }, { idempotencyKey: key(), dealId, offerId });
const offerOf = async (userId: string, dealId: string, kind: "RELEASE" | "REFUND") =>
  value(await offer(userId, dealId, kind)).response.dispute?.offer?.id as string;

/** A paid deal in a dispute the buyer opened. */
async function disputed(change = {}) {
  const deal = await active(change);
  value(
    await openDispute(
      context(),
      { userId: deal.buyer },
      { idempotencyKey: key(), dealId: deal.deal.id, reason: "NOT_DELIVERED", subject: { term: "delivery" }, statement: "Nothing came." },
    ),
  );
  return deal;
}

describe("an accepted offer settles the dispute at once", () => {
  it("a refund: the deal is cancelled and everything held goes back to the buyer, once", async () => {
    const { deal, buyer, seller, holdingId } = await disputed();
    const offerId = await offerOf(seller, deal.id, "REFUND");
    const request = key();
    const done = value(await answer(buyer, deal.id, offerId, true, context(), request));
    expect(done.response).toMatchObject({
      state: "CANCELLED",
      holding: { state: "REFUND_PENDING" },
      dispute: { state: "CLOSED", offer: null },
      moneyBack: { amount: { amount: "100000", currency: "ETB" }, returned: false },
    });
    expect(value(await answer(buyer, deal.id, offerId, true, context(), request)).replayed).toBe(true);

    const disputeId = done.response.dispute?.id as string;
    expect(
      (
        await db.app.query("SELECT event, from_state, to_state, actor, actor_id FROM app.dispute_events WHERE dispute_id = $1 ORDER BY id", [disputeId])
      ).rows.slice(2),
    ).toEqual([
      { event: "offer_made", from_state: "NEGOTIATING", to_state: "NEGOTIATING", actor: "seller", actor_id: seller },
      { event: "offer_accepted", from_state: "NEGOTIATING", to_state: "DECIDED", actor: "buyer", actor_id: buyer },
      { event: "close", from_state: "DECIDED", to_state: "CLOSED", actor: "system", actor_id: "" },
    ]);
    expect(
      await one("SELECT outcome, record -> 'refund' -> 'toBuyer' ->> 'amount' AS back FROM app.decisions WHERE deal_id = $1 AND kind = 'dispute_offer'", [
        deal.id,
      ]),
    ).toEqual({
      outcome: "allow",
      back: "100000",
    });
    expect((await one("SELECT payload FROM app.outbox WHERE topic = 'dispute.settled' AND payload ->> 'dealId' = $1", [deal.id])).payload).toEqual({
      dealId: deal.id,
      disputeId,
      outcome: "REFUND",
    });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE deal_id = $1", [deal.id])).rows).toHaveLength(0);
    // The refund says why, and the deal's history says who settled it (review of #44).
    expect((await one("SELECT reason FROM app.refunds WHERE holding_id = $1", [holdingId])).reason).toBe("DISPUTE_DECIDED_FOR_BUYER");
    expect(await one("SELECT event, actor, actor_id FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "decide_for_buyer",
      actor: "buyer",
      actor_id: buyer,
    });
    expect(
      (await db.app.query("SELECT offer_id::text AS offer FROM app.dispute_events WHERE dispute_id = $1 AND event LIKE 'offer%' ORDER BY id", [disputeId]))
        .rows,
    ).toEqual([{ offer: offerId }, { offer: offerId }]);

    const refundId = (await one("SELECT id FROM app.refunds WHERE holding_id = $1", [holdingId])).id as string;
    expect(await sendRefund(context(), refundId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settleRefund(context(), refundId)).toBe("confirmed");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("REFUNDED");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a release: the seller is paid as if the buyer had accepted the item", async () => {
    const { deal, buyer, seller, holdingId } = await active(inPerson);
    value(
      await openDispute(
        context(),
        { userId: seller },
        { idempotencyKey: key(), dealId: deal.id, reason: "BUYER_NOT_CONFIRMING", subject: { term: "delivery" }, statement: "They have it." },
      ),
    );
    const offerId = await offerOf(buyer, deal.id, "RELEASE");
    const done = value(await answer(seller, deal.id, offerId, true));
    expect(done.response).toMatchObject({ state: "ACCEPTED", holding: { state: "RELEASE_PENDING" }, dispute: { state: "CLOSED" } });
    const payout = await one("SELECT amount::text AS amount FROM app.payouts WHERE holding_id = $1", [holdingId]);
    expect(payout.amount).toBe(done.response.terms.quote.sellerReceives.amount);
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("making and answering offers", () => {
  it("a new offer replaces the open one; each side does only its own part; an offer is answered once", async () => {
    const { deal, buyer, seller } = await disputed();
    const first = await offerOf(buyer, deal.id, "REFUND");
    // The seller counters: the buyer's offer is replaced.
    const counter = await offerOf(seller, deal.id, "RELEASE");
    expect(await one("SELECT state, closed_by_id FROM app.dispute_offers WHERE id = $1", [first])).toEqual({ state: "REPLACED", closed_by_id: seller });
    expect(failure(await answer(seller, deal.id, first, true))).toEqual({ code: "OFFER_CLOSED" });
    expect(failure(await answer(seller, deal.id, counter, true))).toEqual({ code: "ONLY_THE_OTHER_SIDE_ANSWERS" });
    expect(failure(await answer(buyer, deal.id, first, true))).toEqual({ code: "ONLY_THE_OTHER_SIDE_ANSWERS" });
    expect(failure(await withdraw(buyer, deal.id, counter))).toEqual({ code: "ONLY_THE_MAKER_WITHDRAWS" });
    expect(failure(await answer(buyer, deal.id, "not-an-offer", true))).toEqual({ code: "OFFER_NOT_FOUND" });
    expect(failure(await withdraw(seller, deal.id, crypto.randomUUID()))).toEqual({ code: "OFFER_NOT_FOUND" });
    expect(failure(await offer("stranger", deal.id, "REFUND"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await answer("stranger", deal.id, counter, true))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await withdraw("stranger", deal.id, counter))).toEqual({ code: "NOT_FOUND" });

    // Declined: the dispute goes on, with no open offer.
    expect(value(await answer(buyer, deal.id, counter, false)).response).toMatchObject({ state: "DISPUTED", dispute: { state: "NEGOTIATING", offer: null } });
    expect(failure(await withdraw(seller, deal.id, counter))).toEqual({ code: "OFFER_CLOSED" });
    const third = await offerOf(seller, deal.id, "REFUND");
    expect(value(await withdraw(seller, deal.id, third)).response.dispute?.offer).toBeNull();
    const history = await db.app.query(
      "SELECT e.event, e.actor FROM app.dispute_events e JOIN app.disputes d ON d.id = e.dispute_id WHERE d.deal_id = $1 AND e.event LIKE 'offer%' ORDER BY e.id",
      [deal.id],
    );
    expect(history.rows).toEqual([
      { event: "offer_made", actor: "buyer" },
      { event: "offer_made", actor: "seller" },
      { event: "offer_declined", actor: "buyer" },
      { event: "offer_made", actor: "seller" },
      { event: "offer_withdrawn", actor: "seller" },
    ]);
    // An offer from another deal's dispute is not this one's.
    const other = await disputed();
    const elsewhere = await offerOf(other.seller, other.deal.id, "REFUND");
    expect(failure(await answer(buyer, deal.id, elsewhere, true))).toEqual({ code: "OFFER_NOT_FOUND" });
  });

  it("only in the time to agree, on a deal with a dispute, under a rule set that can be read", async () => {
    const unpaid = await agreed();
    expect(failure(await offer(unpaid.buyer, unpaid.deal.id, "REFUND"))).toEqual({ code: "NO_DISPUTE_TO_SETTLE" });
    expect(failure(await withdraw(unpaid.buyer, unpaid.deal.id, crypto.randomUUID()))).toEqual({ code: "OFFER_NOT_FOUND" });

    const { deal, buyer, seller } = await disputed();
    const offerId = await offerOf(seller, deal.id, "REFUND");
    expect(failure(await answer(buyer, deal.id, offerId, true, context({ ruleSets: [] })))).toEqual({ code: "RULES_UNAVAILABLE" });
    clock.now = START + 72 * HOUR;
    expect(failure(await offer(buyer, deal.id, "RELEASE"))).toEqual({ code: "NEGOTIATION_OVER" });
    expect(failure(await answer(buyer, deal.id, offerId, true))).toEqual({ code: "NEGOTIATION_OVER" });
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("DISPUTED");
  });

  it("money no longer frozen by the dispute is never moved by an offer", async () => {
    const { deal, buyer, seller, holdingId } = await disputed();
    const offerId = await offerOf(seller, deal.id, "REFUND");
    await db.owner.query("UPDATE app.holdings SET state = 'FUNDED' WHERE id = $1", [holdingId]);
    expect(failure(await answer(buyer, deal.id, offerId, true))).toEqual({ code: "MONEY_NOT_FROZEN" });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
  });

  it("accepting twice at once, or accepting while a counter-offer is made: one outcome, carried out once", async () => {
    for (let n = 0; n < 3; n += 1) {
      const { deal, buyer, seller, holdingId } = await disputed();
      const offerId = await offerOf(seller, deal.id, "REFUND");
      await Promise.all([answer(buyer, deal.id, offerId, true), answer(buyer, deal.id, offerId, true), offer(seller, deal.id, "RELEASE")]);
      const refunds = (await db.app.query("SELECT 1 FROM app.refunds WHERE holding_id = $1", [holdingId])).rows.length;
      const state = (await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state as string;
      if (state === "CANCELLED") expect(refunds).toBe(1);
      else expect([state, refunds]).toEqual(["DISPUTED", 0]);
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});
