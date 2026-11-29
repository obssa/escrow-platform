import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptanceDeadline,
  appealDeadline,
  checkDealLimits,
  checkPlatformCap,
  type DealLimitInputs,
  decideAcceptOffer,
  decideAppeal,
  decideCancel,
  decideCarryOut,
  decideCase,
  decideExpiry,
  decideFinal,
  decideHandover,
  decideInspectionElapsed,
  decideMutualCancel,
  decideOpenDispute,
  decideUnmatchedReturn,
  fundingDeadline,
  HOUR_MS,
  hoursAfter,
  type InspectionElapsedInputs,
  inspectionHoursAllowed,
  negotiationDeadline,
  reviewPayout,
  toStorable,
} from "./decisions.js";
import { transition } from "./machine.js";
import { dealMachine, disputeMachine, holdingMachine } from "./machines.js";
import { type Currency, MAX_AMOUNT, type Money } from "./money.js";
import { CATEGORIES, LEVELS, type Level, PLACEHOLDER_RULE_SET as rules } from "./rules.js";
import { birr, santim, variant } from "./test-helpers.js";

const foreign: Money = { amount: 100_000n, currency: "USD" as Currency };
const fresh = (level: Level) => ({ level, today: birr(0n), thisMonth: birr(0n) });

const deal = (change: Partial<DealLimitInputs> = {}): DealLimitInputs => ({
  held: birr(58_000n),
  category: "phone_electronics",
  buyer: fresh("L1"),
  seller: fresh("L1"),
  platformToday: birr(0n),
  ...change,
});

describe("deals that run out of time", () => {
  const due = { deadline: 1_000, now: 1_001, openPayments: "none" } as const;
  const grace = rules.timers.paymentGraceMinutes * 60_000;

  it("a proposal nobody accepted, and an agreed deal nobody paid, expire once their time has passed", () => {
    expect(decideExpiry(rules, { ...due, deal: "PROPOSED" })).toEqual({
      kind: "deal_expiry",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs: { ...due, deal: "PROPOSED" },
      event: "acceptance_elapsed",
    });
    expect(decideExpiry(rules, { ...due, deal: "AGREED" })).toMatchObject({ outcome: "allow", event: "funding_elapsed" });
    // At the deadline itself there is still time.
    expect(decideExpiry(rules, { ...due, deal: "PROPOSED", now: 1_000 })).toMatchObject({ outcome: "deny", reasons: ["NOT_YET_DUE"], event: null });
    expect(decideExpiry(rules, { ...due, deal: "AGREED", deadline: null })).toMatchObject({ outcome: "deny", reasons: ["NOT_YET_DUE"] });
  });

  it("a deal that is no longer waiting never expires", () => {
    for (const deal of ["ACTIVE", "COMPLETED", "EXPIRED", "CANCELLED"] as const) {
      expect(decideExpiry(rules, { ...due, deal })).toMatchObject({ outcome: "deny", reasons: ["NOT_WAITING"], event: null });
    }
  });

  it("a buyer who may have paid in time keeps the deal: while the provider cannot say, and within the grace time", () => {
    expect(decideExpiry(rules, { ...due, deal: "AGREED", openPayments: "unanswered", now: 1_000 + 10 * grace })).toMatchObject({
      outcome: "deny",
      reasons: ["PROVIDER_UNANSWERED"],
    });
    expect(decideExpiry(rules, { ...due, deal: "AGREED", openPayments: "pending", now: 1_000 + grace })).toMatchObject({
      outcome: "deny",
      reasons: ["PAYMENT_MAY_STILL_ARRIVE"],
    });
    expect(decideExpiry(rules, { ...due, deal: "AGREED", openPayments: "pending", now: 1_001 + grace })).toMatchObject({ outcome: "allow" });
    // A proposal has no payments to wait for.
    expect(decideExpiry(rules, { ...due, deal: "PROPOSED", openPayments: "unanswered" })).toMatchObject({ outcome: "allow" });
  });
});

describe("one side cancels before the deal is paid", () => {
  it("either side may cancel a proposal or an agreed deal", () => {
    for (const deal of ["PROPOSED", "AGREED"] as const) {
      for (const side of ["buyer", "seller"] as const) {
        expect(decideCancel(rules, { deal, side, openPayments: "none" })).toEqual({
          kind: "deal_cancel",
          ruleSetVersion: 1,
          outcome: "allow",
          reasons: [],
          inputs: { deal, side, openPayments: "none" },
          event: "cancel",
        });
        // The machine agrees: a side may apply the event from this state.
        expect(transition(dealMachine, deal, "cancel", side)).toEqual({ ok: true, value: "CANCELLED" });
      }
    }
  });

  it("a payment the provider still shows in progress does not stop it; one the provider cannot say about does", () => {
    expect(decideCancel(rules, { deal: "AGREED", side: "seller", openPayments: "pending" })).toMatchObject({ outcome: "allow", event: "cancel" });
    expect(decideCancel(rules, { deal: "AGREED", side: "seller", openPayments: "unanswered" })).toMatchObject({
      outcome: "deny",
      reasons: ["PROVIDER_UNANSWERED"],
      event: null,
    });
    // A proposal has no payments.
    expect(decideCancel(rules, { deal: "PROPOSED", side: "buyer", openPayments: "unanswered" })).toMatchObject({ outcome: "allow" });
  });

  it("once the money is held, one side alone cannot cancel; after that, nothing can be cancelled", () => {
    expect(decideCancel(rules, { deal: "ACTIVE", side: "buyer", openPayments: "none" })).toMatchObject({ outcome: "deny", reasons: ["NEEDS_BOTH_SIDES"] });
    for (const deal of ["DRAFT", "DELIVERED", "INSPECTING", "RETURNING", "DISPUTED", "ACCEPTED", "COMPLETED", "CANCELLED", "EXPIRED"] as const) {
      expect(decideCancel(rules, { deal, side: "seller", openPayments: "none" })).toMatchObject({ outcome: "deny", reasons: ["NOT_CANCELLABLE"], event: null });
    }
  });
});

describe("opening a dispute", () => {
  const open = { deal: "ACTIVE", side: "buyer", now: 1_000, inspectionEndsAt: null, autoRelease: true, holdings: ["FUNDED"] } as const;

  it("either side, while the seller delivers; the time to agree comes from the rule set", () => {
    for (const deal of ["ACTIVE", "DELIVERED", "RETURNING"] as const) {
      for (const side of ["buyer", "seller"] as const) {
        expect(decideOpenDispute(rules, { ...open, deal, side })).toMatchObject({ outcome: "allow", reasons: [], event: "open_dispute" });
        expect(transition(dealMachine, deal, "open_dispute", side)).toEqual({ ok: true, value: "DISPUTED" });
      }
    }
    expect(decideOpenDispute(rules, open)).toEqual({
      kind: "open_dispute",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs: open,
      event: "open_dispute",
      negotiationEndsAt: 1_000 + rules.dispute.negotiationHours * HOUR_MS,
    });
    // Opening it freezes the money.
    expect(transition(holdingMachine, "FUNDED", "freeze", "system")).toEqual({ ok: true, value: "FROZEN" });
  });

  it("while the buyer checks the item: the buyer alone, and only before the checking time ends", () => {
    const checking = { ...open, deal: "INSPECTING", inspectionEndsAt: 2_000 } as const;
    expect(decideOpenDispute(rules, { ...checking, now: 1_999 })).toMatchObject({ outcome: "allow" });
    expect(decideOpenDispute(rules, { ...checking, now: 2_000 })).toMatchObject({
      outcome: "deny",
      reasons: ["CHECKING_TIME_OVER"],
      event: null,
      negotiationEndsAt: null,
    });
    expect(decideOpenDispute(rules, { ...checking, inspectionEndsAt: null })).toMatchObject({ reasons: ["CHECKING_TIME_OVER"] });
    expect(decideOpenDispute(rules, { ...checking, side: "seller" })).toMatchObject({ outcome: "deny", reasons: ["ONLY_THE_BUYER_NOW"] });
    // Where the money is not released by itself, it would wait for ever: after the checking time either side may.
    for (const side of ["buyer", "seller"] as const) {
      expect(decideOpenDispute(rules, { ...checking, side, now: 2_000, autoRelease: false })).toMatchObject({ outcome: "allow" });
      expect(decideOpenDispute(rules, { ...checking, side, inspectionEndsAt: null, autoRelease: false })).toMatchObject({ outcome: "allow" });
    }
    expect(decideOpenDispute(rules, { ...checking, side: "seller", now: 2_000 })).toMatchObject({ reasons: ["CHECKING_TIME_OVER"] });
  });

  it("never before the money is held, after it is released, twice, or on money that is not simply held", () => {
    for (const deal of ["PROPOSED", "AGREED", "ACCEPTED", "COMPLETED", "CANCELLED", "EXPIRED", "DISPUTED"] as const) {
      expect(decideOpenDispute(rules, { ...open, deal })).toMatchObject({ outcome: "deny", reasons: ["NOT_DISPUTABLE"] });
    }
    expect(decideOpenDispute(rules, { ...open, holdings: ["FROZEN"] })).toMatchObject({ reasons: ["MONEY_NOT_HELD"] });
    expect(decideOpenDispute(rules, { ...open, holdings: [] })).toMatchObject({ reasons: ["MONEY_NOT_HELD"] });
  });
});

describe("an offer that settles a dispute is accepted", () => {
  const inputs = {
    offer: "RELEASE",
    deal: "DISPUTED",
    dispute: "NEGOTIATING",
    now: 1_000,
    negotiationEndsAt: 2_000,
    holdings: ["FROZEN"],
    held: birr(10_000n),
    collectionCharge: birr(150n),
  } as const;

  it("a release pays the seller; a refund gives the buyer everything held when the platform bears the provider's charge", () => {
    expect(decideAcceptOffer(rules, inputs)).toEqual({
      kind: "dispute_offer",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs,
      event: "decide_for_seller",
      refund: null,
    });
    expect(decideAcceptOffer(rules, { ...inputs, offer: "REFUND" })).toMatchObject({
      outcome: "allow",
      event: "decide_for_buyer",
      refund: { toBuyer: birr(10_000n), kept: birr(0n) },
    });
    const buyerBears = { ...rules, refund: { providerChargeBorneBy: "buyer" as const } };
    expect(decideAcceptOffer(buyerBears, { ...inputs, offer: "REFUND" }).refund).toEqual({ toBuyer: birr(9_850n), kept: birr(150n) });
    // The machines agree: a decision both parties made is carried out by the system.
    expect(transition(dealMachine, "DISPUTED", "decide_for_seller", "system")).toEqual({ ok: true, value: "ACCEPTED" });
    expect(transition(dealMachine, "DISPUTED", "decide_for_buyer", "system")).toEqual({ ok: true, value: "CANCELLED" });
    expect(transition(holdingMachine, "FROZEN", "unfreeze", "system")).toEqual({ ok: true, value: "FUNDED" });
    expect(transition(holdingMachine, "FROZEN", "decide_refund", "system")).toEqual({ ok: true, value: "REFUND_PENDING" });
  });

  it("only in the time to agree, on money frozen by the dispute", () => {
    for (const dispute of ["OPEN", "IN_REVIEW", "DECIDED", "CLOSED", "WITHDRAWN"] as const) {
      expect(decideAcceptOffer(rules, { ...inputs, dispute })).toMatchObject({ outcome: "deny", reasons: ["NOT_NEGOTIATING"], event: null, refund: null });
    }
    expect(decideAcceptOffer(rules, { ...inputs, deal: "ACCEPTED" })).toMatchObject({ reasons: ["NOT_NEGOTIATING"] });
    expect(decideAcceptOffer(rules, { ...inputs, now: 2_000 })).toMatchObject({ reasons: ["NEGOTIATION_OVER"] });
    expect(decideAcceptOffer(rules, { ...inputs, holdings: ["FUNDED"] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    expect(decideAcceptOffer(rules, { ...inputs, holdings: [] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    expect(decideAcceptOffer(rules, { ...inputs, held: foreign })).toMatchObject({ outcome: "deny", reasons: ["CURRENCY_MISMATCH"] });
  });
});

describe("a case handler decides a dispute", () => {
  const review = { dispute: "IN_REVIEW", deal: "DISPUTED", now: 1_000, holdings: ["FROZEN"] } as const;

  it("only on a dispute in review, with its money frozen; the money waits for the appeal time", () => {
    expect(decideCase(rules, review)).toEqual({
      kind: "dispute_case",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs: review,
      appealUntil: 1_000 + rules.dispute.appealHours * HOUR_MS,
    });
    const noAppeal = { ...rules, dispute: { ...rules.dispute, appealAllowed: false } };
    expect(decideCase(noAppeal, review).appealUntil).toBe(1_000);
    for (const dispute of ["OPEN", "NEGOTIATING", "DECIDED", "APPEALED", "CLOSED"] as const) {
      expect(decideCase(rules, { ...review, dispute })).toMatchObject({ outcome: "deny", reasons: ["NOT_IN_REVIEW"], appealUntil: null });
    }
    expect(decideCase(rules, { ...review, deal: "ACCEPTED" })).toMatchObject({ reasons: ["NOT_IN_REVIEW"] });
    expect(decideCase(rules, { ...review, holdings: ["FUNDED"] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    expect(decideCase(rules, { ...review, holdings: [] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    // The machines: a person decides; the system closes it.
    expect(transition(disputeMachine, "NEGOTIATING", "negotiation_elapsed", "system")).toEqual({ ok: true, value: "IN_REVIEW" });
    expect(transition(disputeMachine, "IN_REVIEW", "decide", "operator")).toEqual({ ok: true, value: "DECIDED" });
    expect(transition(disputeMachine, "IN_REVIEW", "decide", "system").ok).toBe(false);
    expect(transition(disputeMachine, "DECIDED", "close", "system")).toEqual({ ok: true, value: "CLOSED" });
  });

  it("a decision is carried out once its appeal time is over, on money still frozen", () => {
    const decided = { dispute: "DECIDED", now: 2_000, appealUntil: 2_000, holdings: ["FROZEN"] } as const;
    expect(decideCarryOut(rules, decided)).toEqual({ kind: "dispute_carry_out", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs: decided });
    expect(decideCarryOut(rules, { ...decided, now: 1_999 })).toMatchObject({ outcome: "deny", reasons: ["APPEAL_TIME_LEFT"] });
    expect(decideCarryOut(rules, { ...decided, dispute: "APPEALED" })).toMatchObject({ reasons: ["NOT_DECIDED"] });
    expect(decideCarryOut(rules, { ...decided, holdings: ["RELEASE_PENDING"] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    expect(decideCarryOut(rules, { ...decided, holdings: [] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
  });
});

describe("an appeal", () => {
  it("either side, before the appeal time ends, where the rule set allows appeals", () => {
    const decided = { dispute: "DECIDED", now: 1_999, appealUntil: 2_000 } as const;
    expect(decideAppeal(rules, decided)).toEqual({ kind: "dispute_appeal", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs: decided });
    expect(decideAppeal(rules, { ...decided, now: 2_000 })).toMatchObject({ outcome: "deny", reasons: ["APPEAL_TIME_OVER"] });
    expect(decideAppeal(rules, { ...decided, dispute: "IN_REVIEW" })).toMatchObject({ reasons: ["NOT_APPEALABLE"] });
    expect(decideAppeal({ ...rules, dispute: { ...rules.dispute, appealAllowed: false } }, decided)).toMatchObject({ reasons: ["APPEALS_NOT_ALLOWED"] });
    for (const side of ["buyer", "seller"] as const) expect(transition(disputeMachine, "DECIDED", "appeal", side)).toEqual({ ok: true, value: "APPEALED" });
  });

  it("decided finally by another case handler, on money still frozen", () => {
    const appealed = { dispute: "APPEALED", holdings: ["FROZEN"], firstDecidedBy: "handler_1", decidedBy: "handler_2" } as const;
    expect(decideFinal(rules, appealed)).toEqual({ kind: "dispute_final", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs: appealed });
    expect(decideFinal(rules, { ...appealed, decidedBy: "handler_1" })).toMatchObject({ outcome: "deny", reasons: ["SAME_PERSON"] });
    expect(decideFinal(rules, { ...appealed, dispute: "DECIDED" })).toMatchObject({ reasons: ["NOT_APPEALED"] });
    expect(decideFinal(rules, { ...appealed, holdings: [] })).toMatchObject({ reasons: ["MONEY_NOT_FROZEN"] });
    expect(transition(disputeMachine, "APPEALED", "final_decision", "operator")).toEqual({ ok: true, value: "FINAL" });
    expect(transition(disputeMachine, "FINAL", "close", "system")).toEqual({ ok: true, value: "CLOSED" });
  });
});

describe("both sides agree to cancel a paid deal", () => {
  const inputs = { deal: "ACTIVE", held: birr(10_000n), collectionCharge: birr(150n) } as const;

  it("everything held goes back to the buyer when the platform bears the provider's charge", () => {
    expect(decideMutualCancel(rules, inputs)).toEqual({
      kind: "mutual_cancel",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs,
      amounts: { toBuyer: birr(10_000n), kept: birr(0n) },
    });
    expect(transition(dealMachine, "ACTIVE", "mutual_cancel", "system")).toEqual({ ok: true, value: "CANCELLED" });
    expect(transition(holdingMachine, "FUNDED", "decide_refund", "system")).toEqual({ ok: true, value: "REFUND_PENDING" });
  });

  it("when the buyer bears it, the charge is kept and the rest goes back", () => {
    const buyerBears = { ...rules, refund: { providerChargeBorneBy: "buyer" as const } };
    expect(decideMutualCancel(buyerBears, inputs).amounts).toEqual({ toBuyer: birr(9_850n), kept: birr(150n) });
  });

  it("only while the money is simply held, and only in the rule set's currency", () => {
    for (const deal of ["AGREED", "DELIVERED", "INSPECTING", "ACCEPTED", "DISPUTED", "CANCELLED", "COMPLETED"] as const) {
      expect(decideMutualCancel(rules, { ...inputs, deal })).toMatchObject({ outcome: "deny", reasons: ["NOT_ACTIVE"], amounts: null });
    }
    expect(decideMutualCancel(rules, { ...inputs, held: foreign })).toMatchObject({ outcome: "deny", reasons: ["CURRENCY_MISMATCH"] });
  });
});

describe("money that could not be used goes back", () => {
  it("gives back everything paid; the platform bears the provider's charge", () => {
    const inputs = { paid: birr(999n), providerCharge: santim(1_499n), reason: "AMOUNT_MISMATCH" } as const;
    expect(decideUnmatchedReturn(3, inputs)).toEqual({
      kind: "unmatched_return",
      ruleSetVersion: 3,
      outcome: "allow",
      reasons: [],
      inputs,
      toPayer: birr(999n),
    });
  });
});

describe("the platform's daily cap, checked exactly", () => {
  it("allows up to the cap, this deal included, and refuses anything over it", () => {
    const cap = rules.launchCaps.perDay;
    expect(checkPlatformCap(rules, { todayWithThisDeal: santim(cap) })).toEqual({
      kind: "platform_daily_cap",
      ruleSetVersion: 1,
      outcome: "allow",
      reasons: [],
      inputs: { todayWithThisDeal: santim(cap) },
    });
    expect(checkPlatformCap(rules, { todayWithThisDeal: santim(cap + 1n) })).toMatchObject({ outcome: "deny", reasons: ["OVER_LAUNCH_CAP_DAY"] });
    expect(checkPlatformCap(rules, { todayWithThisDeal: foreign })).toMatchObject({ outcome: "deny", reasons: ["CURRENCY_MISMATCH"] });
  });
});

describe("deal limits", () => {
  it("allows an ordinary deal and records what was asked and which rules answered", () => {
    const inputs = deal();
    expect(checkDealLimits(rules, inputs)).toEqual({ kind: "deal_limits", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs });
  });

  it("allows a deal exactly at a limit", () => {
    expect(checkDealLimits(rules, deal({ held: birr(100_000n) })).outcome).toBe("allow");
    expect(checkDealLimits(rules, deal({ held: birr(100n) })).outcome).toBe("allow");
  });

  it("refuses a deal below the smallest deal", () => {
    expect(checkDealLimits(rules, deal({ held: santim(9_999n) })).reasons).toEqual([{ code: "BELOW_MINIMUM" }]);
  });

  it("refuses a side that is not verified, and says which side", () => {
    const d = checkDealLimits(rules, deal({ buyer: fresh("L0") }));
    expect(d.outcome).toBe("deny");
    expect(d.reasons).toEqual([{ code: "LEVEL_CANNOT_TRANSACT", side: "buyer" }]);
    expect(checkDealLimits(rules, deal({ seller: fresh("L0") })).reasons).toEqual([{ code: "LEVEL_CANNOT_TRANSACT", side: "seller" }]);
  });

  it("applies each side's own level", () => {
    const d = checkDealLimits(rules, deal({ held: birr(150_000n), buyer: fresh("L2"), seller: fresh("L1") }));
    expect(d.reasons).toEqual([{ code: "OVER_DEAL_LIMIT", side: "seller" }]);
  });

  it("counts what each side already used today and this month", () => {
    const busyToday = { level: "L1" as const, today: birr(180_000n), thisMonth: birr(180_000n) };
    expect(checkDealLimits(rules, deal({ buyer: busyToday })).reasons).toEqual([{ code: "OVER_DAILY_LIMIT", side: "buyer" }]);
    const busyMonth = { level: "L1" as const, today: birr(0n), thisMonth: birr(990_000n) };
    expect(checkDealLimits(rules, deal({ seller: busyMonth })).reasons).toEqual([{ code: "OVER_MONTHLY_LIMIT", side: "seller" }]);
  });

  it("applies a tighter ceiling for a category that has one", () => {
    const capped = variant((r) => {
      r.limits.categoryMaxDeal.vehicle = 5_000_000n;
    });
    expect(checkDealLimits(capped, deal({ category: "vehicle" })).reasons).toEqual([{ code: "OVER_CATEGORY_LIMIT" }]);
    expect(checkDealLimits(capped, deal({ category: "vehicle", held: birr(50_000n) })).outcome).toBe("allow");
    expect(checkDealLimits(capped, deal({ category: "other" })).outcome).toBe("allow");
  });

  it("applies the platform-wide launch caps to everyone", () => {
    const big = checkDealLimits(rules, deal({ held: birr(250_000n), buyer: fresh("B2"), seller: fresh("B2") }));
    expect(big.reasons).toEqual([{ code: "OVER_LAUNCH_CAP_DEAL" }]);
    const busyDay = checkDealLimits(rules, deal({ platformToday: birr(1_990_000n) }));
    expect(busyDay.reasons).toEqual([{ code: "OVER_LAUNCH_CAP_DAY" }]);
  });

  it("lists every broken limit at once", () => {
    const d = checkDealLimits(rules, deal({ held: birr(300_000n), buyer: fresh("L0") }));
    expect(d.reasons).toEqual([
      { code: "LEVEL_CANNOT_TRANSACT", side: "buyer" },
      { code: "OVER_DEAL_LIMIT", side: "seller" },
      { code: "OVER_DAILY_LIMIT", side: "seller" },
      { code: "OVER_LAUNCH_CAP_DEAL" },
    ]);
  });

  it("refuses another currency anywhere in the inputs", () => {
    for (const inputs of [deal({ held: foreign }), deal({ platformToday: foreign }), deal({ buyer: { level: "L1", today: foreign, thisMonth: birr(0n) } })]) {
      expect(checkDealLimits(rules, inputs).reasons).toEqual([{ code: "CURRENCY_MISMATCH" }]);
    }
  });

  it("treats a total it cannot add up as over the limit", () => {
    const d = checkDealLimits(rules, deal({ platformToday: santim(MAX_AMOUNT) }));
    expect(d.reasons).toEqual([{ code: "OVER_LAUNCH_CAP_DAY" }]);
  });

  it("an allowed deal is always inside every limit, and an unverified side is never allowed", () => {
    const amount = fc.bigInt({ min: 0n, max: 3n * 10n ** 8n });
    const party = fc.record({ level: fc.constantFrom(...LEVELS), today: amount.map(santim), thisMonth: amount.map(santim) });
    const inputs = fc.record({
      held: amount.map(santim),
      category: fc.constantFrom(...CATEGORIES),
      buyer: party,
      seller: party,
      platformToday: amount.map(santim),
    });
    fc.assert(
      fc.property(inputs, (i) => {
        const d = checkDealLimits(rules, i);
        expect(d.outcome === "allow").toBe(d.reasons.length === 0);
        if (d.outcome !== "allow") return;
        expect(i.held.amount >= rules.limits.minDeal).toBe(true);
        expect(i.held.amount <= rules.launchCaps.perDeal).toBe(true);
        expect(i.platformToday.amount + i.held.amount <= rules.launchCaps.perDay).toBe(true);
        for (const side of [i.buyer, i.seller]) {
          const limits = rules.limits.byLevel[side.level];
          expect(side.level).not.toBe("L0");
          expect(i.held.amount <= limits.maxDeal).toBe(true);
          expect(side.today.amount + i.held.amount <= limits.daily).toBe(true);
          expect(side.thisMonth.amount + i.held.amount <= limits.monthly).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("payout review", () => {
  it("lets a small payout go at once", () => {
    const inputs = { amount: birr(9_655n), flagged: false };
    expect(reviewPayout(rules, inputs)).toEqual({ kind: "payout_review", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs, delayHours: 0 });
  });

  it("delays a payout above the delay threshold, and not one exactly at it", () => {
    const delayed = reviewPayout(rules, { amount: birr(60_000n), flagged: false });
    expect(delayed.outcome).toBe("allow");
    expect(delayed.reasons).toEqual(["OVER_DELAY_THRESHOLD"]);
    expect(delayed.delayHours).toBe(24);
    expect(reviewPayout(rules, { amount: birr(50_000n), flagged: false }).delayHours).toBe(0);
  });

  it("sends a payout above the approval threshold to a person", () => {
    const d = reviewPayout(rules, { amount: birr(150_000n), flagged: false });
    expect(d.outcome).toBe("review");
    expect(d.reasons).toEqual(["OVER_APPROVAL_THRESHOLD", "OVER_DELAY_THRESHOLD"]);
    expect(d.delayHours).toBe(24);
    expect(reviewPayout(rules, { amount: birr(100_000n), flagged: false }).outcome).toBe("allow");
  });

  it("sends another currency to a person", () => {
    const d = reviewPayout(rules, { amount: { amount: 1n, currency: "USD" as Currency }, flagged: false });
    expect(d.outcome).toBe("review");
    expect(d.reasons).toEqual(["CURRENCY_MISMATCH"]);
  });

  it("a flagged payout always goes to a person, whatever the amount", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 12n }), (amount) => {
        const d = reviewPayout(rules, { amount: santim(amount), flagged: true });
        expect(d.outcome).toBe("review");
        expect(d.reasons).toContain("FLAGGED");
      }),
    );
  });

  it("an unflagged payout is automatic exactly when it is at or under the approval threshold", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 9n }), (amount) => {
        const d = reviewPayout(rules, { amount: santim(amount), flagged: false });
        expect(d.outcome === "allow").toBe(amount <= rules.review.payoutApprovalAbove);
        expect(d.delayHours > 0).toBe(amount > rules.review.payoutDelayAbove);
      }),
    );
  });
});

describe("the end of the checking time", () => {
  const ready = (change: Partial<InspectionElapsedInputs> = {}): InspectionElapsedInputs => ({
    category: "phone_electronics",
    deal: "INSPECTING",
    holding: "FUNDED",
    inspectionEndsAt: 1_000,
    now: 1_000,
    flagged: false,
    ...change,
  });

  it("accepts automatically when the time is up, nothing is disputed and the category allows it", () => {
    const inputs = ready();
    expect(decideInspectionElapsed(rules, inputs)).toEqual({ kind: "inspection_elapsed", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs });
  });

  it("refuses one millisecond early", () => {
    const d = decideInspectionElapsed(rules, ready({ now: 999 }));
    expect(d.outcome).toBe("deny");
    expect(d.reasons).toEqual(["TOO_EARLY"]);
  });

  it("refuses when the deal is not being checked or the money is not simply held", () => {
    expect(decideInspectionElapsed(rules, ready({ deal: "DISPUTED" })).reasons).toEqual(["NOT_INSPECTING"]);
    const frozen = decideInspectionElapsed(rules, ready({ holding: "FROZEN" }));
    expect(frozen.outcome).toBe("deny");
    expect(frozen.reasons).toEqual(["HOLDING_NOT_FUNDED"]);
  });

  it("sends a category without automatic release to a person", () => {
    const d = decideInspectionElapsed(rules, ready({ category: "vehicle" }));
    expect(d.outcome).toBe("review");
    expect(d.reasons).toEqual(["AUTO_RELEASE_OFF"]);
  });

  it("sends a flagged case to a person", () => {
    const d = decideInspectionElapsed(rules, ready({ flagged: true }));
    expect(d.outcome).toBe("review");
    expect(d.reasons).toEqual(["FLAGGED"]);
  });

  it("a refusal wins over a referral, and both are recorded", () => {
    const d = decideInspectionElapsed(rules, ready({ category: "vehicle", now: 5 }));
    expect(d.outcome).toBe("deny");
    expect(d.reasons).toEqual(["TOO_EARLY", "AUTO_RELEASE_OFF"]);
  });

  it("allows only when every condition holds, and the deal can then take the move", () => {
    const inputs = fc.record({
      category: fc.constantFrom(...CATEGORIES),
      deal: fc.constantFrom(...dealMachine.states),
      holding: fc.constantFrom(...holdingMachine.states),
      inspectionEndsAt: fc.integer({ min: 0, max: 100 }),
      now: fc.integer({ min: 0, max: 100 }),
      flagged: fc.boolean(),
    });
    fc.assert(
      fc.property(inputs, (i) => {
        const d = decideInspectionElapsed(rules, i);
        const all = i.deal === "INSPECTING" && i.holding === "FUNDED" && i.now >= i.inspectionEndsAt && rules.timers.autoRelease[i.category] && !i.flagged;
        expect(d.outcome === "allow").toBe(all);
        if (d.outcome === "allow") expect(transition(dealMachine, i.deal, "inspection_elapsed", "system").ok).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});

describe("the handover code", () => {
  const atHandover = { deal: "ACTIVE", holding: "FUNDED", flagged: false } as const;

  it("accepts at once when the rule set says so", () => {
    const d = decideHandover(rules, atHandover);
    expect(d).toEqual({ kind: "handover_code", ruleSetVersion: 1, outcome: "allow", reasons: [], inputs: atHandover, event: "handover_accept" });
  });

  it("starts the checking time instead when the rule set says so", () => {
    const cautious = variant((r) => {
      r.timers.handoverReleasesAtOnce = false;
    });
    expect(decideHandover(cautious, atHandover).event).toBe("deliver");
    expect(decideHandover(cautious, atHandover).reasons).toEqual([]);
  });

  it("starts the checking time instead when the case is flagged", () => {
    const d = decideHandover(rules, { ...atHandover, flagged: true });
    expect(d.outcome).toBe("allow");
    expect(d.event).toBe("deliver");
    expect(d.reasons).toEqual(["FLAGGED_SO_INSPECT"]);
  });

  it("refuses when the deal is not active or the money is not held", () => {
    expect(decideHandover(rules, { ...atHandover, deal: "AGREED" })).toMatchObject({ outcome: "deny", reasons: ["NOT_ACTIVE"], event: null });
    expect(decideHandover(rules, { ...atHandover, holding: "FROZEN" })).toMatchObject({ outcome: "deny", reasons: ["HOLDING_NOT_FUNDED"], event: null });
    expect(decideHandover(rules, { deal: "DRAFT", holding: "UNFUNDED", flagged: false }).reasons).toEqual(["NOT_ACTIVE", "HOLDING_NOT_FUNDED"]);
  });

  it("only ever names a move the deal machine allows the system to make from ACTIVE", () => {
    for (const flagged of [true, false]) {
      for (const atOnce of [true, false]) {
        const d = decideHandover(
          variant((r) => {
            r.timers.handoverReleasesAtOnce = atOnce;
          }),
          { ...atHandover, flagged },
        );
        expect(d.event).not.toBeNull();
        if (d.event !== null) expect(transition(dealMachine, "ACTIVE", d.event, "system").ok).toBe(true);
      }
    }
  });
});

describe("timers", () => {
  it("adds whole hours to an instant", () => {
    expect(HOUR_MS).toBe(60 * 60 * 1000);
    expect(hoursAfter(1_000, 2)).toBe(1_000 + 7_200_000);
  });

  it("gives each deadline from the rule set", () => {
    expect(acceptanceDeadline(rules, 0)).toBe(72 * HOUR_MS);
    expect(fundingDeadline(rules, 0)).toBe(48 * HOUR_MS);
    expect(negotiationDeadline(rules, 10)).toBe(10 + 72 * HOUR_MS);
    expect(appealDeadline(rules, 10)).toBe(10 + 48 * HOUR_MS);
  });

  it("has no appeal deadline when the rule set allows no appeal", () => {
    expect(
      appealDeadline(
        variant((r) => {
          r.dispute.appealAllowed = false;
        }),
        10,
      ),
    ).toBeNull();
  });

  it("bounds the checking time the two sides may agree", () => {
    for (const hours of [1, 48, 168]) expect(inspectionHoursAllowed(rules, hours)).toBe(true);
    for (const hours of [0, 169, 1.5, -3, Number.NaN]) expect(inspectionHoursAllowed(rules, hours)).toBe(false);
  });
});

describe("storing a decision", () => {
  it("turns a decision record into plain JSON with amounts as strings", () => {
    const decision = checkDealLimits(rules, deal({ buyer: fresh("L0") }));
    const stored = toStorable(decision);
    expect(JSON.parse(JSON.stringify(stored))).toEqual({
      kind: "deal_limits",
      ruleSetVersion: 1,
      outcome: "deny",
      reasons: [{ code: "LEVEL_CANNOT_TRANSACT", side: "buyer" }],
      inputs: {
        held: { amount: "5800000", currency: "ETB" },
        category: "phone_electronics",
        buyer: { level: "L0", today: { amount: "0", currency: "ETB" }, thisMonth: { amount: "0", currency: "ETB" } },
        seller: { level: "L1", today: { amount: "0", currency: "ETB" }, thisMonth: { amount: "0", currency: "ETB" } },
        platformToday: { amount: "0", currency: "ETB" },
      },
    });
  });

  it("keeps everything that is not an amount as it is", () => {
    expect(toStorable({ a: null, b: true, c: 3, d: "x", e: [1n, { f: 2n }] })).toEqual({ a: null, b: true, c: 3, d: "x", e: ["1", { f: "2" }] });
    expect(toStorable(undefined)).toBeUndefined();
  });
});
