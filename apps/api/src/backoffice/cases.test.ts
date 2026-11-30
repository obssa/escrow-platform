import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { requestTermsChange } from "../deals/agreement-flow.js";
import { appealDispute, decideAppealFinally, decideDispute, reviewIfNegotiationEnded } from "../deals/case-flow.js";
import { openDispute } from "../deals/dispute-flow.js";
import { makeOffer } from "../deals/dispute-offer-flow.js";
import { acceptDelivery, markDelivered } from "../deals/release-flow.js";
import type { Staff } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import { agreementFor, getDisputeCase, HIDDEN, inspectDeal } from "./cases.js";

/** What staff read when handling a case (R2 step 8): the dispute case, agreement first; the deal inspector. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, active, proposed, key } = kit;
const finance: Staff = { staffId: "finance_1", role: "finance" };
const support: Staff = { staffId: "support_1", role: "support" };
const handler: Staff = { staffId: "handler_9", role: "dispute_handler" };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

describe("the dispute case", () => {
  it("shows the agreed terms first, then every statement, offer, decision, appeal and step, with how the deal was agreed", async () => {
    clock.now = START;
    const { deal, buyer, seller } = await active();
    const opened = value(
      await openDispute(
        context(),
        { userId: buyer },
        { idempotencyKey: key(), dealId: deal.id, reason: "NOT_DELIVERED", subject: { point: 1 }, statement: "Nothing came." },
      ),
    );
    const disputeId = opened.response.dispute?.id as string;
    value(await makeOffer(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, kind: "RELEASE" }));
    clock.now = START + 72 * HOUR;
    await reviewIfNegotiationEnded(context(), disputeId);
    value(
      await decideDispute(context(), "handler_1", {
        idempotencyKey: key(),
        disputeId,
        outcome: "REFUND",
        deciding: { point: 1 },
        reason: "NOT_DELIVERED",
        note: "No proof of sending.",
      }),
    );
    value(await appealDispute(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, statement: "I sent it." }));
    value(
      await decideAppealFinally(context(), "handler_2", {
        idempotencyKey: key(),
        disputeId,
        outcome: "REFUND",
        deciding: { term: "delivery" },
        reason: "NO_EVIDENCE",
        note: "Still no proof.",
      }),
    );

    const found = value(await getDisputeCase(context(), handler, disputeId));
    expect(found.terms).toMatchObject({ document: { acceptancePoints: ["Storage is 128 GB", "Screen has no cracks"] } });
    expect(found.dispute).toMatchObject({
      dealId: deal.id,
      state: "CLOSED",
      openedBy: "buyer",
      openedById: buyer,
      reason: "NOT_DELIVERED",
      point: 1,
      statement: "Nothing came.",
      outcome: "REFUND",
      decidedById: "handler_1",
      decisionNote: "No proof of sending.",
      openedAt: START,
      appealUntil: START + 120 * HOUR,
    });
    expect(found.offers).toMatchObject([{ madeBy: "seller", kind: "RELEASE", state: "LAPSED" }]);
    expect(found.appeal).toMatchObject({
      by: "seller",
      statement: "I sent it.",
      finalOutcome: "REFUND",
      finalById: "handler_2",
      finalTerm: "delivery",
      finalNote: "Still no proof.",
    });
    expect(found.events.map((e) => e["event"])).toEqual([
      "open",
      "start_negotiation",
      "offer_made",
      "negotiation_elapsed",
      "offer_lapsed",
      "decide",
      "appeal",
      "final_decision",
      "close",
    ]);
    expect(found.agreement.versions).toHaveLength(1);
    // What people wrote can hold personal details no rule can mask: hidden from support (docs/04).
    const forSupport = value(await getDisputeCase(context(), support, disputeId));
    expect([forSupport.dispute["statement"], forSupport.dispute["decisionNote"], forSupport.appeal?.["statement"], forSupport.appeal?.["finalNote"]]).toEqual([
      "(hidden for your role)",
      "(hidden for your role)",
      "(hidden for your role)",
      "(hidden for your role)",
    ]);
    expect(failure(await getDisputeCase(context(), handler, "not-a-dispute"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await getDisputeCase(context({ mode: "live" }), handler, disputeId))).toEqual({ code: "NOT_FOUND" });
  });
});

describe("how a deal was agreed, by role", () => {
  it("shows every role the agreed terms, but the reason given for a change only to roles that read what people wrote", async () => {
    const { deal, seller } = await proposed();
    const cheaper = terms({ price: { amount: "90000", currency: "ETB" } });
    value(
      await requestTermsChange(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, terms: cheaper, reason: "Call me on 0911 000000" }),
    );

    const forHandler = value(await agreementFor(context(), handler, deal.id));
    expect(forHandler.versions.map((v) => v.reason)).toEqual(["", "Call me on 0911 000000"]);
    const forSupport = value(await agreementFor(context(), support, deal.id));
    // The first version has no reason: nothing to hide. The terms themselves are what was agreed, shown in full.
    expect(forSupport.versions.map((v) => v.reason)).toEqual(["", HIDDEN]);
    expect(forSupport.versions[1]?.document).toEqual(forHandler.versions[1]?.document);
    expect(failure(await agreementFor(context(), support, "nope"))).toEqual({ code: "NOT_FOUND" });
  });
});

describe("the deal inspector", () => {
  it("shows where the deal's money is and what moved it; ledger entries only for roles with ledger rights", async () => {
    clock.now = START;
    const { deal, buyer, seller, holdingId } = await active();
    value(await markDelivered(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }));
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }));

    const seen = value(await inspectDeal(context(), finance, deal.id));
    expect(seen.deal).toMatchObject({ id: deal.id, state: "ACCEPTED", buyerId: buyer, sellerId: seller, createdAt: START });
    expect(seen.holdings).toEqual([{ id: holdingId, state: "RELEASE_PENDING", amount: "100000", held: "0" }]);
    expect(seen.payments).toMatchObject([{ holdingId, state: "SUCCEEDED", result: "funded" }]);
    expect(seen.payouts).toMatchObject([{ holdingId, state: "QUEUED", attempt: 0, attention: null, hold: null }]);
    expect(seen.refunds).toEqual([]);
    expect(seen.events.map((e) => e["event"])).toContain("accept");
    expect(seen.decisions.length).toBeGreaterThan(0);
    const events = (seen.ledger ?? []).map((entry) => entry["event"]);
    expect(events).toEqual(["funding_confirmed", "release_decided"]);
    expect(seen.ledger?.[0]?.["lines"]).toEqual(expect.arrayContaining([expect.objectContaining({ account: `deal_held:${holdingId}`, direction: "credit" })]));

    // Each role reads what docs/04 gives it: support sees payouts but no balances or ledger; a dispute handler neither.
    const bySupport = value(await inspectDeal(context(), support, deal.id));
    expect([bySupport.ledger, bySupport.holdings[0]?.["held"], bySupport.payouts?.length]).toEqual([null, null, 1]);
    const byHandler = value(await inspectDeal(context(), handler, deal.id));
    expect([byHandler.ledger, byHandler.holdings[0]?.["held"], byHandler.payouts, byHandler.refunds]).toEqual([null, null, null, null]);
    expect(failure(await inspectDeal(context(), finance, "not-a-deal"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await inspectDeal(context({ mode: "live" }), finance, deal.id))).toEqual({ code: "NOT_FOUND" });
  });
});
