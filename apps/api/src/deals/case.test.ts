import { PLACEHOLDER_RULE_SET } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { getDeal } from "./agreement-flow.js";
import { appealDispute, carryOutIfDue, type DecideInput, decideAppealFinally, decideDispute, moveDueDisputes, reviewIfNegotiationEnded } from "./case-flow.js";
import { openDispute } from "./dispute-flow.js";
import { makeOffer } from "./dispute-offer-flow.js";
import { approvePayout } from "./release-flow.js";

/**
 * Disputes a person decides (R2 step 7; docs/03, section 8). When the time to agree ends, the dispute goes to review; a
 * case handler records the outcome and why; the money moves only once the decision can no longer be appealed.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, key } = kit;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
const AGREE = 72 * HOUR;
const APPEAL = 48 * HOUR;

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
const decide = (disputeId: string, change: Partial<DecideInput> = {}, ctx = context()) =>
  decideDispute(ctx, "handler_1", {
    idempotencyKey: key(),
    disputeId,
    outcome: "REFUND",
    deciding: { term: "delivery" },
    reason: "NOT_DELIVERED",
    note: " Not delivered by the date. ",
    ...change,
  });

/** A paid deal in a dispute the buyer opened, whose time to agree has ended and which is now in review. */
async function inReview(change: Parameters<typeof active>[0] = {}) {
  clock.now = START;
  const deal = await active(change);
  const opened = value(
    await openDispute(
      context(),
      { userId: deal.buyer },
      { idempotencyKey: key(), dealId: deal.deal.id, reason: "NOT_DELIVERED", subject: { term: "delivery" }, statement: "Nothing came." },
    ),
  );
  const disputeId = opened.response.dispute?.id as string;
  clock.now = START + AGREE;
  expect(await reviewIfNegotiationEnded(context(), disputeId)).toBe("in_review");
  return { ...deal, disputeId };
}

describe("the time to agree ends", () => {
  it("the dispute goes to review, an open offer lapses, and a person is told; once", async () => {
    const deal = await active();
    const opened = value(
      await openDispute(
        context(),
        { userId: deal.buyer },
        { idempotencyKey: key(), dealId: deal.deal.id, reason: "NOT_DELIVERED", subject: { term: "delivery" }, statement: "x" },
      ),
    );
    const disputeId = opened.response.dispute?.id as string;
    const offerId = value(await makeOffer(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id, kind: "REFUND" })).response.dispute
      ?.offer?.id as string;
    clock.now = START + AGREE - 1;
    expect(await moveDueDisputes(context(), 50)).toEqual({ reviewed: 0, settled: 0 });
    expect(await reviewIfNegotiationEnded(context(), disputeId)).toBe("skipped");
    clock.now = START + AGREE;
    expect(await moveDueDisputes(context(), 50)).toMatchObject({ reviewed: 1 });
    expect(await reviewIfNegotiationEnded(context(), disputeId)).toBe("skipped");
    expect((await one("SELECT state FROM app.disputes WHERE id = $1", [disputeId])).state).toBe("IN_REVIEW");
    expect(await one("SELECT state, closed_by_id FROM app.dispute_offers WHERE id = $1", [offerId])).toEqual({ state: "LAPSED", closed_by_id: "" });
    expect(await one("SELECT event, offer_id::text AS offer FROM app.dispute_events WHERE dispute_id = $1 ORDER BY id DESC LIMIT 1", [disputeId])).toEqual({
      event: "offer_lapsed",
      offer: offerId,
    });
    expect(
      (await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'dispute.review_needed' AND payload ->> 'disputeId' = $1", [disputeId])).rows,
    ).toHaveLength(1);
    // Not this mode's, or not a dispute: left alone.
    expect(await reviewIfNegotiationEnded(context({ mode: "live" }), disputeId)).toBe("skipped");
    expect(await reviewIfNegotiationEnded(context(), "not-a-dispute")).toBe("skipped");
  });
});

describe("a case handler decides", () => {
  it("a refund: recorded with what decides it and why; the money waits for the appeal time, then goes back to the buyer", async () => {
    const { deal, buyer, holdingId, disputeId } = await inReview();
    const request = key();
    const decided = value(
      await decideDispute(context(), "handler_1", {
        idempotencyKey: request,
        disputeId,
        outcome: "REFUND",
        deciding: { point: 1 },
        reason: "NOT_AS_AGREED",
        note: " Screen cracked. ",
      }),
    );
    expect(decided.response).toEqual({ disputeId, state: "DECIDED", outcome: "REFUND", appealUntil: START + AGREE + APPEAL });
    expect(
      value(
        await decideDispute(context(), "handler_1", {
          idempotencyKey: request,
          disputeId,
          outcome: "REFUND",
          deciding: { point: 1 },
          reason: "NOT_AS_AGREED",
          note: "Screen cracked.",
        }),
      ).replayed,
    ).toBe(true);
    expect(
      await one("SELECT outcome, decided_by_id, deciding_point, deciding_term, decision_reason, decision_note FROM app.disputes WHERE id = $1", [disputeId]),
    ).toEqual({
      outcome: "REFUND",
      decided_by_id: "handler_1",
      deciding_point: 1,
      deciding_term: null,
      decision_reason: "NOT_AS_AGREED",
      decision_note: "Screen cracked.",
    });
    expect(await one("SELECT record -> 'decided' ->> 'by' AS by, outcome FROM app.decisions WHERE deal_id = $1 AND kind = 'dispute_case'", [deal.id])).toEqual({
      by: "handler_1",
      outcome: "allow",
    });
    // Deciding closes the case's work item.
    expect(
      (
        await one("SELECT bool_and(done_at IS NOT NULL) AS closed FROM app.outbox WHERE topic = 'dispute.review_needed' AND payload ->> 'disputeId' = $1", [
          disputeId,
        ])
      ).closed,
    ).toBe(true);
    expect(await one("SELECT actor, actor_id FROM app.dispute_events WHERE dispute_id = $1 AND event = 'decide'", [disputeId])).toEqual({
      actor: "operator",
      actor_id: "handler_1",
    });

    // During the appeal time nothing moves.
    clock.now = START + AGREE + APPEAL - 1;
    expect(await carryOutIfDue(context(), disputeId)).toBe("skipped");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("FROZEN");
    clock.now = START + AGREE + APPEAL;
    expect(await moveDueDisputes(context(), 50)).toMatchObject({ settled: 1 });
    expect(await carryOutIfDue(context(), disputeId)).toBe("skipped");
    const seen = value(await getDeal(context(), { userId: buyer }, deal.id));
    expect(seen).toMatchObject({ state: "CANCELLED", holding: { state: "REFUND_PENDING" }, dispute: { state: "CLOSED" }, moneyBack: { returned: false } });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'dispute.settled' AND payload ->> 'disputeId' = $1", [disputeId])).rows).toHaveLength(1);
    // The deal's history names the case handler who decided it.
    expect(await one("SELECT event, actor, actor_id FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "decide_for_buyer",
      actor: "operator",
      actor_id: "handler_1",
    });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a release under a rule set with no appeal: carried out at once, the seller paid as usual", async () => {
    const noAppeal = context({ ruleSets: [{ ...PLACEHOLDER_RULE_SET, dispute: { ...PLACEHOLDER_RULE_SET.dispute, appealAllowed: false } }] });
    const { deal, holdingId, disputeId } = await inReview();
    const decided = value(await decide(disputeId, { outcome: "RELEASE", reason: "AS_AGREED" }, noAppeal));
    expect(decided.response.appealUntil).toBe(START + AGREE);
    expect((await one("SELECT state FROM app.disputes WHERE id = $1", [disputeId])).state).toBe("CLOSED");
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("ACCEPTED");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("RELEASE_PENDING");
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE holding_id = $1", [holdingId])).rows).toHaveLength(1);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("only on a dispute in review, on its frozen money, about one of its agreed points", async () => {
    const deal = await active();
    const opened = value(
      await openDispute(
        context(),
        { userId: deal.buyer },
        { idempotencyKey: key(), dealId: deal.deal.id, reason: "NOT_DELIVERED", subject: { term: "delivery" }, statement: "x" },
      ),
    );
    const negotiating = opened.response.dispute?.id as string;
    expect(failure(await decide(negotiating))).toEqual({ code: "NOT_IN_REVIEW" });

    const { disputeId, holdingId } = await inReview();
    // The test terms have two acceptance points: 0 and 1.
    expect(failure(await decide(disputeId, { deciding: { point: 2 } }))).toEqual({ code: "UNKNOWN_POINT" });
    expect(failure(await decide("not-a-dispute"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await decide(disputeId, {}, context({ mode: "live" })))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(
        await decideDispute(context(), "handler_1", {
          idempotencyKey: "",
          disputeId,
          outcome: "REFUND",
          deciding: { term: "item" },
          reason: "OTHER",
          note: "x",
        }),
      ),
    ).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
    expect(failure(await decide(disputeId, {}, context({ ruleSets: [] })))).toEqual({ code: "RULES_UNAVAILABLE" });
    await db.owner.query("UPDATE app.holdings SET state = 'FUNDED' WHERE id = $1", [holdingId]);
    expect(failure(await decide(disputeId))).toEqual({ code: "MONEY_NOT_FROZEN" });
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE id = $1", [holdingId]);
    value(await decide(disputeId));
    // Decided once.
    expect(failure(await decide(disputeId))).toEqual({ code: "NOT_IN_REVIEW" });
    // A decision whose money is no longer frozen is never carried out.
    await db.owner.query("UPDATE app.holdings SET state = 'FUNDED' WHERE id = $1", [holdingId]);
    clock.now = START + AGREE + APPEAL;
    expect(await carryOutIfDue(context(), disputeId)).toBe("skipped");
    expect(await carryOutIfDue(context({ ruleSets: [] }), disputeId)).toBe("skipped");
    expect(await carryOutIfDue(context(), "not-a-dispute")).toBe("skipped");
  });
});

describe("an appeal", () => {
  const final = (disputeId: string, operatorId: string, change: Partial<DecideInput> = {}, ctx = context()) =>
    decideAppealFinally(ctx, operatorId, {
      idempotencyKey: key(),
      disputeId,
      outcome: "RELEASE",
      deciding: { point: 0 },
      reason: "AS_AGREED",
      note: "Delivered as agreed.",
      ...change,
    });
  const appeal = (userId: string, dealId: string, ctx = context(), statement = " It was delivered. ") =>
    appealDispute(ctx, { userId }, { idempotencyKey: key(), dealId, statement });

  it("stops the decision being carried out; another case handler decides finally, and it is carried out at once", async () => {
    const { deal, seller, holdingId, disputeId } = await inReview();
    value(await decide(disputeId));
    const appealed = value(await appeal(seller, deal.id)).response;
    expect(appealed.dispute).toMatchObject({
      state: "APPEALED",
      decision: {
        outcome: "REFUND",
        about: { term: "delivery" },
        reason: "NOT_DELIVERED",
        note: "Not delivered by the date.",
        appealUntil: START + AGREE + APPEAL,
      },
      appeal: { by: "seller", at: START + AGREE, statement: "It was delivered.", final: null },
    });
    // The appeal time passes: nothing is carried out while the appeal waits.
    clock.now = START + AGREE + APPEAL;
    expect(await carryOutIfDue(context(), disputeId)).toBe("skipped");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("FROZEN");

    // Not by the case handler who decided first.
    expect(failure(await final(disputeId, "handler_1"))).toEqual({ code: "SAME_PERSON" });
    const request = key();
    const closed = value(
      await decideAppealFinally(context(), "handler_2", {
        idempotencyKey: request,
        disputeId,
        outcome: "RELEASE",
        deciding: { point: 0 },
        reason: "AS_AGREED",
        note: "Delivered.",
      }),
    );
    expect(closed.response).toEqual({ disputeId, state: "CLOSED", outcome: "RELEASE", appealUntil: START + AGREE + APPEAL });
    expect(
      (
        await one("SELECT bool_and(done_at IS NOT NULL) AS closed FROM app.outbox WHERE topic = 'dispute.appealed' AND payload ->> 'disputeId' = $1", [
          disputeId,
        ])
      ).closed,
    ).toBe(true);
    expect(
      value(
        await decideAppealFinally(context(), "handler_2", {
          idempotencyKey: request,
          disputeId,
          outcome: "RELEASE",
          deciding: { point: 0 },
          reason: "AS_AGREED",
          note: "Delivered.",
        }),
      ).replayed,
    ).toBe(true);
    expect(await one("SELECT final_outcome, final_by_id, final_point, final_reason FROM app.dispute_appeals WHERE dispute_id = $1", [disputeId])).toEqual({
      final_outcome: "RELEASE",
      final_by_id: "handler_2",
      final_point: 0,
      final_reason: "AS_AGREED",
    });
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [deal.id])).state).toBe("ACCEPTED");
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE holding_id = $1", [holdingId])).rows).toHaveLength(1);
    expect(
      (
        await db.app.query(
          "SELECT event, actor, actor_id FROM app.dispute_events WHERE dispute_id = $1 AND event IN ('appeal', 'final_decision', 'close') ORDER BY id",
          [disputeId],
        )
      ).rows,
    ).toEqual([
      { event: "appeal", actor: "seller", actor_id: seller },
      { event: "final_decision", actor: "operator", actor_id: "handler_2" },
      { event: "close", actor: "system", actor_id: "" },
    ]);
    expect(
      (await db.app.query("SELECT kind FROM app.decisions WHERE deal_id = $1 AND kind IN ('dispute_appeal', 'dispute_final') ORDER BY at, kind", [deal.id]))
        .rows,
    ).toEqual([{ kind: "dispute_appeal" }, { kind: "dispute_final" }]);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("only against a decision, in time, once, where the rule set allows it", async () => {
    const { deal, buyer, seller, disputeId } = await inReview();
    expect(failure(await appeal(buyer, deal.id))).toEqual({ code: "NO_DECISION_TO_APPEAL" });
    value(await decide(disputeId));
    expect(failure(await appeal("stranger", deal.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await appeal(buyer, deal.id, context({ ruleSets: [] })))).toEqual({ code: "RULES_UNAVAILABLE" });
    const noAppeal = context({ ruleSets: [{ ...PLACEHOLDER_RULE_SET, dispute: { ...PLACEHOLDER_RULE_SET.dispute, appealAllowed: false } }] });
    expect(failure(await appeal(buyer, deal.id, noAppeal))).toEqual({ code: "APPEALS_NOT_ALLOWED" });
    value(await appeal(seller, deal.id));
    expect(failure(await appeal(buyer, deal.id))).toEqual({ code: "NOT_APPEALABLE" });

    const late = await inReview();
    value(await decide(late.disputeId));
    clock.now = START + AGREE + APPEAL;
    expect(failure(await appeal(late.seller, late.deal.id))).toEqual({ code: "APPEAL_TIME_OVER" });
    const settledDeal = await active();
    expect(failure(await appeal(settledDeal.buyer, settledDeal.deal.id))).toEqual({ code: "NO_DECISION_TO_APPEAL" });
  });

  it("the final decision: only on an appeal, about one of its points, on frozen money", async () => {
    const { deal, seller, holdingId, disputeId } = await inReview();
    expect(failure(await final(disputeId, "handler_2"))).toEqual({ code: "NOT_APPEALED" });
    value(await decide(disputeId));
    value(await appeal(seller, deal.id));
    expect(failure(await final(disputeId, "handler_2", { deciding: { point: 2 } }))).toEqual({ code: "UNKNOWN_POINT" });
    expect(failure(await final("not-a-dispute", "handler_2"))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(
        await decideAppealFinally(context(), "handler_2", {
          idempotencyKey: "",
          disputeId,
          outcome: "REFUND",
          deciding: { term: "item" },
          reason: "OTHER",
          note: "x",
        }),
      ),
    ).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
    expect(failure(await final(disputeId, "handler_2", {}, context({ ruleSets: [] })))).toEqual({ code: "RULES_UNAVAILABLE" });
    await db.owner.query("UPDATE app.holdings SET state = 'FUNDED' WHERE id = $1", [holdingId]);
    expect(failure(await final(disputeId, "handler_2"))).toEqual({ code: "MONEY_NOT_FROZEN" });
  });
});

describe("review of #45-#47", () => {
  it("a case handler who decided a dispute cannot approve the payout it produced; someone else can", async () => {
    const noAppeal = context({ ruleSets: [{ ...PLACEHOLDER_RULE_SET, dispute: { ...PLACEHOLDER_RULE_SET.dispute, appealAllowed: false } }] });
    // 150,000.00: above the amount a payout is sent without a person's approval.
    const { holdingId, disputeId } = await inReview({ price: { amount: "15000000", currency: "ETB" } });
    value(await decide(disputeId, { outcome: "RELEASE", reason: "AS_AGREED" }, noAppeal));
    const payout = await one("SELECT id, state FROM app.payouts WHERE holding_id = $1", [holdingId]);
    expect(payout.state).toBe("AWAITING_APPROVAL");
    expect(failure(await approvePayout(context(), "handler_1", { idempotencyKey: key(), payoutId: payout.id }))).toEqual({ code: "SAME_PERSON" });
    expect(value(await approvePayout(context(), "finance_1", { idempotencyKey: key(), payoutId: payout.id })).response.state).toBe("APPROVED");
  });

  it("nor can the case handler who decided it on appeal, nor the one who decided first", async () => {
    const { deal, seller, holdingId, disputeId } = await inReview({ price: { amount: "15000000", currency: "ETB" } });
    value(await decide(disputeId));
    value(await appealDispute(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, statement: "Delivered." }));
    value(
      await decideAppealFinally(context(), "handler_2", {
        idempotencyKey: key(),
        disputeId,
        outcome: "RELEASE",
        deciding: { point: 0 },
        reason: "AS_AGREED",
        note: "Signed for.",
      }),
    );
    const payoutId = (await one("SELECT id FROM app.payouts WHERE holding_id = $1", [holdingId])).id as string;
    for (const decider of ["handler_1", "handler_2"]) {
      expect(failure(await approvePayout(context(), decider, { idempotencyKey: key(), payoutId }))).toEqual({ code: "SAME_PERSON" });
    }
    expect(value(await approvePayout(context(), "finance_1", { idempotencyKey: key(), payoutId })).response.state).toBe("APPROVED");
  });

  it("the final decision is shown in full, and every decision record keeps the note both sides read", async () => {
    const { deal, buyer, seller, disputeId } = await inReview();
    value(await decide(disputeId));
    value(await appealDispute(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, statement: "It was delivered." }));
    value(
      await decideAppealFinally(context(), "handler_2", {
        idempotencyKey: key(),
        disputeId,
        outcome: "RELEASE",
        deciding: { point: 1 },
        reason: "AS_AGREED",
        note: "Signed for.",
      }),
    );
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).dispute?.appeal).toEqual({
      by: "seller",
      at: START + AGREE,
      statement: "It was delivered.",
      final: { outcome: "RELEASE", about: { point: 1 }, reason: "AS_AGREED", note: "Signed for." },
    });
    expect(
      (
        await db.app.query(
          "SELECT record -> 'decided' ->> 'note' AS note FROM app.decisions WHERE deal_id = $1 AND kind IN ('dispute_case', 'dispute_final') ORDER BY at",
          [deal.id],
        )
      ).rows,
    ).toEqual([{ note: "Not delivered by the date." }, { note: "Signed for." }]);
  });

  it("an appeal at the last moment and the decision being carried out at once: one or the other", async () => {
    for (let n = 0; n < 4; n += 1) {
      const { deal, seller, holdingId, disputeId } = await inReview();
      value(await decide(disputeId));
      const end = START + AGREE + APPEAL;
      const [appealed, carried] = await Promise.all([
        appealDispute(context({ now: () => end - 1 }), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, statement: "No." }),
        carryOutIfDue(context({ now: () => end }), disputeId),
      ]);
      expect(Number(appealed.ok) + Number(carried === "settled")).toBe(1);
      const holding = (await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state as string;
      expect(holding).toBe(appealed.ok ? "FROZEN" : "REFUND_PENDING");
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});
