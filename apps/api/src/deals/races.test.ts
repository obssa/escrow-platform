import { KEY_POINTS, PLACEHOLDER_RULE_SET, type RuleSet } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, DAY, HOUR, START, terms, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { acceptTerms, confirmKeyPoint, getDeal, proposeDeal, requestTermsChange } from "./agreement-flow.js";
import { settlePayment, startPayment } from "./funding-flow.js";
import { acceptDelivery, checkElapsedInspection, markDelivered, sendPayout, setPayoutsPaused } from "./release-flow.js";

/**
 * Two different actions on the same deal at the same instant (docs/03, section 10; docs/06, race tests).
 * Each test starts both at once, many times, and checks that whichever wins, the result is one of the
 * allowed outcomes and the books still balance. Same-action races (five accepts, ten settles, ten
 * sends, three copies of a callback) are in the flow tests.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, key, active, agreed, proposed } = kit;
const ROUNDS = 8;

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
  await setPayoutsPaused(context(), "test", false);
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];

describe("races between different actions on one deal", () => {
  it("the buyer accepting and the checking time ending at the same instant release the money once", async () => {
    for (let n = 0; n < ROUNDS; n += 1) {
      clock.now = START;
      const deal = await active();
      value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
      clock.now = START + 24 * HOUR;
      const [accepted, elapsed] = await Promise.all([
        acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }),
        checkElapsedInspection(context(), deal.deal.id),
      ]);
      // Exactly one of them moves the deal; the other finds it already accepted.
      expect(Number(accepted.ok) + Number(elapsed === "released")).toBe(1);
      expect((await one("SELECT count(*)::int AS n FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).n).toBe(1);
      expect(await balanceOf(db.app, accounts.sellerPayable(deal.holdingId))).toBe(97_700n);
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("accepting and changing the terms at the same instant never leave a deal agreed to terms one side has not accepted", async () => {
    for (let n = 0; n < ROUNDS; n += 1) {
      const { deal, buyer, seller } = await proposed();
      for (const point of ["price", "item", "deadline", "release", "problem", "safety"]) {
        value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, point, version: 1 }));
      }
      const [accept, change] = await Promise.all([
        acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 }),
        requestTermsChange(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, terms: terms({ inspectionHours: 48 }), reason: "x" }),
      ]);
      const now = value(await getDeal(context(), { userId: buyer }, deal.id));
      if (now.state === "AGREED") {
        // Only possible if the accept won and the change was refused, so the agreed terms are version 1.
        expect(accept.ok).toBe(true);
        expect(change.ok).toBe(false);
        expect(now.terms.version).toBe(1);
      } else {
        // The change won (before or after the accept): version 2, waiting for the seller to accept it.
        expect(now.state).toBe("PROPOSED");
        expect(now.terms.version).toBe(2);
        expect(now.agreement.seller.accepted).toBe(false);
        expect(now.holding).toBeNull();
      }
    }
  });

  it("starting to pay and changing the terms at the same instant never leave a payment for terms that changed", async () => {
    for (let n = 0; n < ROUNDS; n += 1) {
      const { deal, buyer, seller } = await agreed();
      const [payment, change] = await Promise.all([
        startPayment(context(), { userId: buyer }, deal.id),
        requestTermsChange(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, terms: terms({ inspectionHours: 48 }), reason: "x" }),
      ]);
      const now = value(await getDeal(context(), { userId: buyer }, deal.id));
      const open = await one("SELECT count(*)::int AS n FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING')", [deal.id]);
      if (change.ok) {
        // The change won: the deal is back to agreeing, and no payment is open for the old terms.
        expect(now.state).toBe("PROPOSED");
        expect(open.n).toBe(0);
        expect(payment.ok).toBe(false);
      } else {
        // The payment won: the change was refused while a payment is open.
        expect(payment.ok).toBe(true);
        expect(now.state).toBe("AGREED");
        expect(now.terms.version).toBe(1);
      }
    }
  });

  it("two settles of two payments for the same deal at the same instant fund it once; the other is owed back", async () => {
    for (let n = 0; n < ROUNDS; n += 1) {
      const deal = await agreed();
      const first = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
      sim.customerPays(first.paymentId);
      // The buyer also paid a second attempt (the first was wrongly marked failed on our side).
      await db.owner.query("UPDATE app.payments SET state = 'FAILED' WHERE id = $1", [first.paymentId]);
      const second = value(await startPayment(context(), { userId: deal.buyer }, deal.deal.id));
      sim.customerPays(second.paymentId);
      const outcomes = await Promise.all([settlePayment(context(), first.paymentId), settlePayment(context(), second.paymentId)]);
      expect(outcomes.filter((o) => o === "funded")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "unmatched")).toHaveLength(1);
      expect(await balanceOf(db.app, accounts.dealHeld(deal.holdingId))).toBe(100_000n);
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("many people agreeing deals at once never take the platform past its daily cap", async () => {
    // A cap with room for exactly three deals of 1,000.00, on a fresh day.
    const tight: RuleSet = { ...PLACEHOLDER_RULE_SET, launchCaps: { perDeal: 200_000n, perDay: 300_000n } };
    clock.now = START + 10 * DAY;
    const ctx = context({ ruleSets: [tight] });
    const shipped = { delivery: { method: "shipped" as const, deadline: START + 40 * DAY } };
    // Ten proposals: each counts for nothing until it is agreed (security audit, S2), so all ten are made.
    const deals: { id: string; buyer: string; seller: string }[] = [];
    for (let n = 0; n < 10; n += 1) {
      const buyer = kit.person();
      const seller = kit.person();
      const made = value(await proposeDeal(ctx, { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms(shipped) }));
      for (const point of KEY_POINTS)
        value(await confirmKeyPoint(ctx, { userId: seller }, { idempotencyKey: key(), dealId: made.response.id, point, version: 1 }));
      deals.push({ id: made.response.id, buyer, seller });
    }
    // All ten sellers accept at once: only three fit under the cap.
    const results = await Promise.all(deals.map((deal) => acceptTerms(ctx, { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 })));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    for (const r of results) if (!r.ok) expect(r.error).toEqual({ code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] });
    // A refused acceptance leaves the proposal as it was, open.
    const refused = deals[results.findIndex((r) => !r.ok)] as { id: string; seller: string };
    expect(value(await getDeal(ctx, { userId: refused.seller }, refused.id)).state).toBe("PROPOSED");

    // Raising the price of an agreed one past the cap is refused when it is asked for, since the cap has no room for it
    // even then, and changes nothing.
    const agreedOne = deals[results.findIndex((r) => r.ok)] as { id: string; buyer: string; seller: string };
    const raised = await requestTermsChange(
      ctx,
      { userId: agreedOne.buyer },
      { idempotencyKey: key(), dealId: agreedOne.id, terms: terms({ price: { amount: "150000", currency: "ETB" }, ...shipped }), reason: "more" },
    );
    expect(raised).toEqual({ ok: false, error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] } });
    expect(value(await getDeal(ctx, { userId: agreedOne.buyer }, agreedOne.id))).toMatchObject({ state: "AGREED", terms: { version: 1 } });
  });

  it("pausing payouts while one is being handed over: once the pause has returned, nothing more is handed over", async () => {
    const payouts: string[] = [];
    for (let n = 0; n < ROUNDS; n += 1) {
      const deal = await active();
      value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
      value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
      payouts.push((await one("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).id);
    }
    const [first, ...rest] = payouts;
    await Promise.all([sendPayout(context(), first as string), setPayoutsPaused(context(), "finance_1", true)]);
    for (const payoutId of rest) expect(await sendPayout(context(), payoutId)).toBe("paused");
    const handed = await one("SELECT count(*)::int AS n FROM app.payouts WHERE id = ANY($1) AND state = 'SUBMITTED'", [rest]);
    expect(handed.n).toBe(0);
    await setPayoutsPaused(context(), "finance_1", false);
  });
});
