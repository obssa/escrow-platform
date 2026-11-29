import type { Side } from "./agreement.js";
import { refundAmounts } from "./fees.js";
import type { DealEvent, DealState, DisputeState, HoldingState } from "./machines.js";
import { add, type Money } from "./money.js";
import type { Category, Level, RuleSet } from "./rules.js";

/**
 * Decisions. See docs/03-domain-and-money.md, sections 4 and 5.2.
 *
 * Every automatic action is first decided here by a pure function of its inputs and a rule set,
 * and the answer is a decision record: what was asked, what was known, which rule set version
 * answered, and why. The record is stored, so staff can later see why anything happened.
 *
 * A decision never moves money by itself. The caller acts on "allow", refuses on "deny",
 * and puts "review" in front of a person. A flag from risk checks, a name mismatch or
 * screening always gives "review" at best: it can stop an automatic action, never cause one.
 */

/** allow: go ahead automatically. deny: refuse. review: a person must decide. */
export type Outcome = "allow" | "deny" | "review";

export interface Decision<K extends string, I, R> {
  readonly kind: K;
  readonly ruleSetVersion: number;
  readonly outcome: Outcome;
  /** Why. Empty only when the outcome is "allow". */
  readonly reasons: readonly R[];
  readonly inputs: I;
}

/* ---- May this deal be created? ---- */

export interface PartyUsage {
  readonly level: Level;
  /** Total of this party's other deals counted today, before this one. */
  readonly today: Money;
  /** Total of this party's other deals counted this month, before this one. */
  readonly thisMonth: Money;
}

export interface DealLimitInputs {
  /** The amount the deal will hold: what the buyer pays in, fee and VAT included when the buyer pays them. Limits bound money at risk, so they count this, not the price. */
  readonly held: Money;
  readonly category: Category;
  readonly buyer: PartyUsage;
  readonly seller: PartyUsage;
  /** Total of all deals on the platform counted today, before this one. */
  readonly platformToday: Money;
}

export type LimitReason =
  | { readonly code: "CURRENCY_MISMATCH" }
  | { readonly code: "BELOW_MINIMUM" }
  | { readonly code: "OVER_CATEGORY_LIMIT" }
  | { readonly code: "LEVEL_CANNOT_TRANSACT"; readonly side: Side }
  | { readonly code: "OVER_DEAL_LIMIT"; readonly side: Side }
  | { readonly code: "OVER_DAILY_LIMIT"; readonly side: Side }
  | { readonly code: "OVER_MONTHLY_LIMIT"; readonly side: Side }
  | { readonly code: "OVER_LAUNCH_CAP_DEAL" }
  | { readonly code: "OVER_LAUNCH_CAP_DAY" };

export type DealLimitDecision = Decision<"deal_limits", DealLimitInputs, LimitReason>;

/** True when what was already used plus this amount goes over the limit. An unreadable total counts as over. */
function exceeds(used: Money, held: Money, limit: bigint): boolean {
  const total = add(used, held);
  return !total.ok || total.value.amount > limit;
}

/** Checks a new deal against every limit and lists every limit it breaks, so the screen can explain all of them at once. */
export function checkDealLimits(rules: RuleSet, inputs: DealLimitInputs): DealLimitDecision {
  const { held, category, platformToday } = inputs;
  const decide = (reasons: readonly LimitReason[]): DealLimitDecision => ({
    kind: "deal_limits",
    ruleSetVersion: rules.version,
    outcome: reasons.length === 0 ? "allow" : "deny",
    reasons,
    inputs,
  });

  const amounts = [held, platformToday, inputs.buyer.today, inputs.buyer.thisMonth, inputs.seller.today, inputs.seller.thisMonth];
  if (amounts.some((m) => m.currency !== rules.currency)) return decide([{ code: "CURRENCY_MISMATCH" }]);

  const reasons: LimitReason[] = [];
  if (held.amount < rules.limits.minDeal) reasons.push({ code: "BELOW_MINIMUM" });
  const categoryCap = rules.limits.categoryMaxDeal[category];
  if (categoryCap !== undefined && held.amount > categoryCap) reasons.push({ code: "OVER_CATEGORY_LIMIT" });

  for (const side of ["buyer", "seller"] as const) {
    const party = inputs[side];
    const limits = rules.limits.byLevel[party.level];
    if (limits.maxDeal === 0n) {
      reasons.push({ code: "LEVEL_CANNOT_TRANSACT", side });
      continue;
    }
    if (held.amount > limits.maxDeal) reasons.push({ code: "OVER_DEAL_LIMIT", side });
    if (exceeds(party.today, held, limits.daily)) reasons.push({ code: "OVER_DAILY_LIMIT", side });
    if (exceeds(party.thisMonth, held, limits.monthly)) reasons.push({ code: "OVER_MONTHLY_LIMIT", side });
  }

  if (held.amount > rules.launchCaps.perDeal) reasons.push({ code: "OVER_LAUNCH_CAP_DEAL" });
  if (exceeds(platformToday, held, rules.launchCaps.perDay)) reasons.push({ code: "OVER_LAUNCH_CAP_DAY" });
  return decide(reasons);
}

/* ---- Is the platform still within its daily cap, this deal included? ---- */

export interface PlatformCapInputs {
  /** Every deal counted today on the platform, this one included, counted under the platform's lock just before commit. */
  readonly todayWithThisDeal: Money;
}

export type PlatformCapDecision = Decision<"platform_daily_cap", PlatformCapInputs, "CURRENCY_MISMATCH" | "OVER_LAUNCH_CAP_DAY">;

/**
 * The exact check of the platform-wide daily cap. `checkDealLimits` checks it too, early and without the
 * platform's lock, so it can refuse a deal that is clearly over; this is the check that decides.
 */
export function checkPlatformCap(rules: RuleSet, inputs: PlatformCapInputs): PlatformCapDecision {
  const { todayWithThisDeal } = inputs;
  let reasons: PlatformCapDecision["reasons"] = [];
  if (todayWithThisDeal.currency !== rules.currency) reasons = ["CURRENCY_MISMATCH"];
  else if (todayWithThisDeal.amount > rules.launchCaps.perDay) reasons = ["OVER_LAUNCH_CAP_DAY"];
  return { kind: "platform_daily_cap", ruleSetVersion: rules.version, outcome: reasons.length === 0 ? "allow" : "deny", reasons, inputs };
}

/* ---- May this payout be sent without a person? ---- */

export interface PayoutReviewInputs {
  readonly amount: Money;
  /** True when a risk rule, a name mismatch or screening has flagged the payout or the person. */
  readonly flagged: boolean;
}

export type PayoutReason = "CURRENCY_MISMATCH" | "FLAGGED" | "OVER_APPROVAL_THRESHOLD" | "OVER_DELAY_THRESHOLD";

export interface PayoutDecision extends Decision<"payout_review", PayoutReviewInputs, PayoutReason> {
  /** Hours to wait before sending. Zero when no delay applies. */
  readonly delayHours: number;
}

/**
 * allow: the payout may be submitted, after `delayHours`.
 * review: it must wait for a person's approval (the payout machine's AWAITING_APPROVAL).
 */
export function reviewPayout(rules: RuleSet, inputs: PayoutReviewInputs): PayoutDecision {
  const { amount, flagged } = inputs;
  const reasons: PayoutReason[] = [];
  if (amount.currency !== rules.currency) reasons.push("CURRENCY_MISMATCH");
  if (flagged) reasons.push("FLAGGED");
  if (amount.amount > rules.review.payoutApprovalAbove) reasons.push("OVER_APPROVAL_THRESHOLD");
  const needsPerson = reasons.length > 0;

  const delayed = amount.amount > rules.review.payoutDelayAbove;
  if (delayed) reasons.push("OVER_DELAY_THRESHOLD");

  return {
    kind: "payout_review",
    ruleSetVersion: rules.version,
    outcome: needsPerson ? "review" : "allow",
    reasons,
    inputs,
    delayHours: delayed ? rules.review.payoutDelayHours : 0,
  };
}

/* ---- The checking time ended. May the deal be accepted automatically? ---- */

export interface InspectionElapsedInputs {
  readonly category: Category;
  readonly deal: DealState;
  readonly holding: HoldingState;
  readonly inspectionEndsAt: number;
  readonly now: number;
  readonly flagged: boolean;
}

export type InspectionReason = "NOT_INSPECTING" | "HOLDING_NOT_FUNDED" | "TOO_EARLY" | "AUTO_RELEASE_OFF" | "FLAGGED";

export type InspectionDecision = Decision<"inspection_elapsed", InspectionElapsedInputs, InspectionReason>;

/**
 * allow: the deal may take `inspection_elapsed` and its money may be released.
 * deny: it is not time, or the deal or its money is not in the right state (for example frozen by a dispute).
 * review: the time is up, but this category or this case needs a person.
 */
export function decideInspectionElapsed(rules: RuleSet, inputs: InspectionElapsedInputs): InspectionDecision {
  const refusals: InspectionReason[] = [];
  if (inputs.deal !== "INSPECTING") refusals.push("NOT_INSPECTING");
  if (inputs.holding !== "FUNDED") refusals.push("HOLDING_NOT_FUNDED");
  if (inputs.now < inputs.inspectionEndsAt) refusals.push("TOO_EARLY");

  const doubts: InspectionReason[] = [];
  if (!rules.timers.autoRelease[inputs.category]) doubts.push("AUTO_RELEASE_OFF");
  if (inputs.flagged) doubts.push("FLAGGED");

  let outcome: Outcome = "allow";
  if (doubts.length > 0) outcome = "review";
  if (refusals.length > 0) outcome = "deny";
  return { kind: "inspection_elapsed", ruleSetVersion: rules.version, outcome, reasons: [...refusals, ...doubts], inputs };
}

/* ---- The correct handover code was entered. What happens next? ---- */

export interface HandoverInputs {
  readonly deal: DealState;
  readonly holding: HoldingState;
  readonly flagged: boolean;
}

export type HandoverReason = "NOT_ACTIVE" | "HOLDING_NOT_FUNDED" | "FLAGGED_SO_INSPECT";

export interface HandoverDecision extends Decision<"handover_code", HandoverInputs, HandoverReason> {
  /** The deal event to apply: accept at once, or mark delivered and start the checking time. Null when denied. */
  readonly event: Extract<DealEvent, "handover_accept" | "deliver"> | null;
}

/** A correct code releases at once only when the rule set says so and nothing is flagged. Otherwise the checking time starts. */
export function decideHandover(rules: RuleSet, inputs: HandoverInputs): HandoverDecision {
  const base = { kind: "handover_code", ruleSetVersion: rules.version, inputs } as const;
  const refusals: HandoverReason[] = [];
  if (inputs.deal !== "ACTIVE") refusals.push("NOT_ACTIVE");
  if (inputs.holding !== "FUNDED") refusals.push("HOLDING_NOT_FUNDED");
  if (refusals.length > 0) return { ...base, outcome: "deny", reasons: refusals, event: null };

  if (!rules.timers.handoverReleasesAtOnce) return { ...base, outcome: "allow", reasons: [], event: "deliver" };
  if (inputs.flagged) return { ...base, outcome: "allow", reasons: ["FLAGGED_SO_INSPECT"], event: "deliver" };
  return { ...base, outcome: "allow", reasons: [], event: "handover_accept" };
}

/* ---- Has the time to accept, or to pay, run out? ---- */

export interface ExpiryInputs {
  readonly deal: DealState;
  /** The end of the time to accept (a proposal) or to pay (an agreed deal). Null when there is none. */
  readonly deadline: number | null;
  readonly now: number;
  /**
   * For an agreed deal: what the provider said, just before, about the deal's payments still in progress.
   * "none": there are none, or every one is now settled. "pending": the provider still shows one as in progress.
   * "unanswered": the provider could not be asked about one.
   */
  readonly openPayments: "none" | "pending" | "unanswered";
}

export type ExpiryReason = "NOT_WAITING" | "NOT_YET_DUE" | "PAYMENT_MAY_STILL_ARRIVE" | "PROVIDER_UNANSWERED";

export interface ExpiryDecision extends Decision<"deal_expiry", ExpiryInputs, ExpiryReason> {
  /** The deal's state machine event to apply when the outcome is "allow". */
  readonly event: "acceptance_elapsed" | "funding_elapsed" | null;
}

/**
 * A proposal nobody accepted in time, or an agreed deal nobody paid in time, expires. An agreed deal never
 * expires while the provider cannot say whether the buyer paid, nor within the grace time while a payment is
 * still in progress: a buyer who paid just in time keeps the deal. A payment that succeeds after the deal has
 * expired is sent back automatically.
 */
export function decideExpiry(rules: RuleSet, inputs: ExpiryInputs): ExpiryDecision {
  const event = inputs.deal === "PROPOSED" ? "acceptance_elapsed" : inputs.deal === "AGREED" ? "funding_elapsed" : null;
  const decide = (reason: ExpiryReason | null): ExpiryDecision => ({
    kind: "deal_expiry",
    ruleSetVersion: rules.version,
    outcome: reason === null ? "allow" : "deny",
    reasons: reason === null ? [] : [reason],
    inputs,
    event: reason === null ? event : null,
  });
  if (event === null) return decide("NOT_WAITING");
  if (inputs.deadline === null || inputs.now <= inputs.deadline) return decide("NOT_YET_DUE");
  if (event === "funding_elapsed") {
    if (inputs.openPayments === "unanswered") return decide("PROVIDER_UNANSWERED");
    if (inputs.openPayments === "pending" && inputs.now <= inputs.deadline + rules.timers.paymentGraceMinutes * 60_000)
      return decide("PAYMENT_MAY_STILL_ARRIVE");
  }
  return decide(null);
}

/* ---- May one side cancel a deal before it is paid? ---- */

export interface CancelInputs {
  readonly deal: DealState;
  readonly side: "buyer" | "seller";
  /** As for expiry: what the provider said, just before, about the deal's payments still in progress. */
  readonly openPayments: "none" | "pending" | "unanswered";
}

export type CancelReason =
  /** The money is held: cancelling now needs both sides (cancelling by agreement), or a dispute. */
  | "NEEDS_BOTH_SIDES"
  /** Delivered, finished, or already closed. */
  | "NOT_CANCELLABLE"
  /** The provider could not say whether the buyer has paid. Asked again on the next try. */
  | "PROVIDER_UNANSWERED";

export interface CancelDecision extends Decision<"deal_cancel", CancelInputs, CancelReason> {
  /** The deal's state machine event to apply when the outcome is "allow". */
  readonly event: "cancel" | null;
}

/**
 * Either side may cancel a deal until it is paid (docs/03, section 4.5). Nothing is held, so nothing moves. The
 * provider is asked about every payment still in progress first: a buyer who has paid gets the deal, not a refund.
 * One the provider still shows as in progress is closed on our side and watched, and if it is paid after all the
 * money goes back automatically, as for an expired deal. While the provider cannot say, the deal is not cancelled.
 */
export function decideCancel(rules: RuleSet, inputs: CancelInputs): CancelDecision {
  const decide = (reason: CancelReason | null): CancelDecision => ({
    kind: "deal_cancel",
    ruleSetVersion: rules.version,
    outcome: reason === null ? "allow" : "deny",
    reasons: reason === null ? [] : [reason],
    inputs,
    event: reason === null ? "cancel" : null,
  });
  if (inputs.deal === "ACTIVE") return decide("NEEDS_BOTH_SIDES");
  if (inputs.deal !== "PROPOSED" && inputs.deal !== "AGREED") return decide("NOT_CANCELLABLE");
  if (inputs.deal === "AGREED" && inputs.openPayments === "unanswered") return decide("PROVIDER_UNANSWERED");
  return decide(null);
}

/* ---- May this side open a dispute now? ---- */

export interface OpenDisputeInputs {
  readonly deal: DealState;
  readonly side: Side;
  readonly now: number;
  /** When the buyer's checking time ends, while the buyer checks the item. */
  readonly inspectionEndsAt: number | null;
  /** Whether the money is released by itself when the checking time ends, for this deal's category. */
  readonly autoRelease: boolean;
  /** Every holding of the deal that is not closed. */
  readonly holdings: readonly HoldingState[];
}

export type OpenDisputeReason =
  /** Not paid yet, already settled, or already in a dispute. */
  | "NOT_DISPUTABLE"
  /** While the buyer checks the item, only the buyer may open a dispute. */
  | "ONLY_THE_BUYER_NOW"
  /** The checking time is over and the money is released by itself. */
  | "CHECKING_TIME_OVER"
  /** Part of the money is not simply held. */
  | "MONEY_NOT_HELD";

export interface OpenDisputeDecision extends Decision<"open_dispute", OpenDisputeInputs, OpenDisputeReason> {
  readonly event: "open_dispute" | null;
  /** When the two sides' time to agree ends, and a case handler takes over. Null when denied. */
  readonly negotiationEndsAt: number | null;
}

const DISPUTABLE: readonly DealState[] = ["ACTIVE", "DELIVERED", "INSPECTING", "RETURNING"];

/**
 * A dispute may be opened while the money is held and not yet released (docs/03, section 8): by either side while the
 * seller delivers, and by the buyer alone while checking the item. When the checking time ends, the money is released
 * by itself where the rule set says so; where it does not (it waits for the buyer or a person), either side may then
 * open a dispute, so the money never waits with no way forward (review of #42). Opening it freezes the
 * money, which then moves only by an offer both sides accept or by a recorded decision.
 */
export function decideOpenDispute(rules: RuleSet, inputs: OpenDisputeInputs): OpenDisputeDecision {
  const reasons: OpenDisputeReason[] = [];
  if (!DISPUTABLE.includes(inputs.deal)) reasons.push("NOT_DISPUTABLE");
  const checkingOver = inputs.inspectionEndsAt === null || inputs.now >= inputs.inspectionEndsAt;
  if (inputs.deal === "INSPECTING" && !checkingOver && inputs.side !== "buyer") reasons.push("ONLY_THE_BUYER_NOW");
  if (inputs.deal === "INSPECTING" && checkingOver && inputs.autoRelease) reasons.push("CHECKING_TIME_OVER");
  if (inputs.holdings.length === 0 || inputs.holdings.some((holding) => holding !== "FUNDED")) reasons.push("MONEY_NOT_HELD");
  const allowed = reasons.length === 0;
  return {
    kind: "open_dispute",
    ruleSetVersion: rules.version,
    outcome: allowed ? "allow" : "deny",
    reasons,
    inputs,
    event: allowed ? "open_dispute" : null,
    negotiationEndsAt: allowed ? hoursAfter(inputs.now, rules.dispute.negotiationHours) : null,
  };
}

/* ---- Both sides accepted an offer that settles a dispute. What happens to the money? ---- */

export type OfferKind = "RELEASE" | "REFUND";

export interface AcceptOfferInputs {
  readonly offer: OfferKind;
  readonly deal: DealState;
  readonly dispute: DisputeState;
  readonly now: number;
  readonly negotiationEndsAt: number;
  /** Every holding of the deal that is not closed. */
  readonly holdings: readonly HoldingState[];
  /** What is held, and what the provider kept when the buyer paid (it does not give it back on a refund). */
  readonly held: Money;
  readonly collectionCharge: Money;
}

export type AcceptOfferReason =
  /** The dispute is no longer in its time to agree (a person is reviewing it, or it is settled). */
  | "NOT_NEGOTIATING"
  /** The time to agree is over: a case handler decides now. */
  | "NEGOTIATION_OVER"
  /** The money is not frozen by this dispute. */
  | "MONEY_NOT_FROZEN"
  | "CURRENCY_MISMATCH";

export interface AcceptOfferDecision extends Decision<"dispute_offer", AcceptOfferInputs, AcceptOfferReason> {
  /** The deal's event: the seller is paid (release) or the buyer gets the money back (refund). Null when denied. */
  readonly event: "decide_for_seller" | "decide_for_buyer" | null;
  /** For a refund: what goes back to the buyer, and what is kept for the provider's charge. */
  readonly refund: { readonly toBuyer: Money; readonly kept: Money } | null;
}

/**
 * Both sides accepted an offer while the dispute is in its time to agree (docs/03, section 8): it is carried out at once,
 * as a decision both parties made. A release pays the seller as if the buyer had accepted the item (fee and all); a
 * refund gives the money held back to the buyer, the provider's charge borne as the rule set says (`refundAmounts`).
 */
export function decideAcceptOffer(rules: RuleSet, inputs: AcceptOfferInputs): AcceptOfferDecision {
  const reasons: AcceptOfferReason[] = [];
  if (inputs.dispute !== "NEGOTIATING" || inputs.deal !== "DISPUTED") reasons.push("NOT_NEGOTIATING");
  if (inputs.now >= inputs.negotiationEndsAt) reasons.push("NEGOTIATION_OVER");
  if (inputs.holdings.length === 0 || inputs.holdings.some((holding) => holding !== "FROZEN")) reasons.push("MONEY_NOT_FROZEN");
  const amounts = refundAmounts(rules, inputs.held, inputs.collectionCharge);
  if (!amounts.ok) reasons.push("CURRENCY_MISMATCH");
  const base = { kind: "dispute_offer", ruleSetVersion: rules.version, inputs } as const;
  if (reasons.length > 0 || !amounts.ok) return { ...base, outcome: "deny", reasons, event: null, refund: null };
  return inputs.offer === "RELEASE"
    ? { ...base, outcome: "allow", reasons: [], event: "decide_for_seller", refund: null }
    : { ...base, outcome: "allow", reasons: [], event: "decide_for_buyer", refund: amounts.value };
}

/* ---- A case handler decides a dispute. When is it carried out? ---- */

export interface CaseInputs {
  readonly dispute: DisputeState;
  readonly deal: DealState;
  readonly now: number;
  /** Every holding of the deal that is not closed. */
  readonly holdings: readonly HoldingState[];
}

export type CaseReason =
  /** The dispute is not waiting for a case handler (still in its time to agree, or already decided). */
  "NOT_IN_REVIEW" | "MONEY_NOT_FROZEN";

export interface CaseDecision extends Decision<"dispute_case", CaseInputs, CaseReason> {
  /** Until when either side may appeal; the money stays frozen until then. Equal to `now` when the rule set allows no appeal. Null when denied. */
  readonly appealUntil: number | null;
}

/**
 * A case handler may record a decision on a dispute that is in review, while its money is frozen (docs/03, section 8).
 * The money moves only once the decision can no longer be appealed: at the end of the appeal time the rule set gives,
 * or at once when it allows none.
 */
export function decideCase(rules: RuleSet, inputs: CaseInputs): CaseDecision {
  const reasons: CaseReason[] = [];
  if (inputs.dispute !== "IN_REVIEW" || inputs.deal !== "DISPUTED") reasons.push("NOT_IN_REVIEW");
  if (inputs.holdings.length === 0 || inputs.holdings.some((holding) => holding !== "FROZEN")) reasons.push("MONEY_NOT_FROZEN");
  const allowed = reasons.length === 0;
  const appealUntil = rules.dispute.appealAllowed ? hoursAfter(inputs.now, rules.dispute.appealHours) : inputs.now;
  return {
    kind: "dispute_case",
    ruleSetVersion: rules.version,
    outcome: allowed ? "allow" : "deny",
    reasons,
    inputs,
    appealUntil: allowed ? appealUntil : null,
  };
}

export interface CarryOutInputs {
  readonly dispute: DisputeState;
  readonly now: number;
  readonly appealUntil: number;
  readonly holdings: readonly HoldingState[];
}

export type CarryOutReason = "NOT_DECIDED" | "APPEAL_TIME_LEFT" | "MONEY_NOT_FROZEN";

/** A decided dispute is carried out once its appeal time is over, on money still frozen by it. */
export function decideCarryOut(rules: RuleSet, inputs: CarryOutInputs): Decision<"dispute_carry_out", CarryOutInputs, CarryOutReason> {
  const reasons: CarryOutReason[] = [];
  if (inputs.dispute !== "DECIDED") reasons.push("NOT_DECIDED");
  if (inputs.now < inputs.appealUntil) reasons.push("APPEAL_TIME_LEFT");
  if (inputs.holdings.length === 0 || inputs.holdings.some((holding) => holding !== "FROZEN")) reasons.push("MONEY_NOT_FROZEN");
  return { kind: "dispute_carry_out", ruleSetVersion: rules.version, outcome: reasons.length === 0 ? "allow" : "deny", reasons, inputs };
}

/* ---- One side appeals a case handler's decision. Who decides it finally? ---- */

export interface AppealInputs {
  readonly dispute: DisputeState;
  readonly now: number;
  readonly appealUntil: number;
}

export type AppealReason = "APPEALS_NOT_ALLOWED" | "NOT_APPEALABLE" | "APPEAL_TIME_OVER";

/**
 * Either side may appeal a case handler's decision before its appeal time ends, where the rule set allows appeals
 * (docs/03, section 8). The decision is then not carried out; a different case handler decides finally.
 */
export function decideAppeal(rules: RuleSet, inputs: AppealInputs): Decision<"dispute_appeal", AppealInputs, AppealReason> {
  const reasons: AppealReason[] = [];
  if (!rules.dispute.appealAllowed) reasons.push("APPEALS_NOT_ALLOWED");
  if (inputs.dispute !== "DECIDED") reasons.push("NOT_APPEALABLE");
  if (inputs.now >= inputs.appealUntil) reasons.push("APPEAL_TIME_OVER");
  return { kind: "dispute_appeal", ruleSetVersion: rules.version, outcome: reasons.length === 0 ? "allow" : "deny", reasons, inputs };
}

export interface FinalInputs {
  readonly dispute: DisputeState;
  readonly holdings: readonly HoldingState[];
  /** Who made the decision appealed against, and who is deciding now. */
  readonly firstDecidedBy: string;
  readonly decidedBy: string;
}

export type FinalReason = "NOT_APPEALED" | "MONEY_NOT_FROZEN" | "SAME_PERSON";

/** An appeal is decided by a case handler other than the one who made the decision appealed against. It is final. */
export function decideFinal(rules: RuleSet, inputs: FinalInputs): Decision<"dispute_final", FinalInputs, FinalReason> {
  const reasons: FinalReason[] = [];
  if (inputs.dispute !== "APPEALED") reasons.push("NOT_APPEALED");
  if (inputs.holdings.length === 0 || inputs.holdings.some((holding) => holding !== "FROZEN")) reasons.push("MONEY_NOT_FROZEN");
  if (inputs.firstDecidedBy === inputs.decidedBy) reasons.push("SAME_PERSON");
  return { kind: "dispute_final", ruleSetVersion: rules.version, outcome: reasons.length === 0 ? "allow" : "deny", reasons, inputs };
}

/* ---- Both sides agree to cancel a paid deal. How much goes back? ---- */

export interface MutualCancelInputs {
  readonly deal: DealState;
  /** What is held for the deal. */
  readonly held: Money;
  /** What the provider kept when the buyer paid. It does not give it back on a refund. */
  readonly collectionCharge: Money;
}

export type MutualCancelReason =
  /** The deal moved on (delivered, accepted with the handover code, disputed) before the other side agreed. */
  "NOT_ACTIVE" | "CURRENCY_MISMATCH";

export interface MutualCancelDecision extends Decision<"mutual_cancel", MutualCancelInputs, MutualCancelReason> {
  /** Owed back to the buyer, and kept to cover the provider's charge (zero when the platform bears it). Null when denied. */
  readonly amounts: { readonly toBuyer: Money; readonly kept: Money } | null;
}

/**
 * Both sides agreed to cancel a deal whose money is held (docs/03, section 4.5). The money goes back to the buyer; the
 * rule set says who bears the provider's charge (`refundAmounts`). Only while the money is simply held: once the deal
 * has moved on, a problem is a return or a dispute.
 */
export function decideMutualCancel(rules: RuleSet, inputs: MutualCancelInputs): MutualCancelDecision {
  const deny = (reason: MutualCancelReason): MutualCancelDecision => ({
    kind: "mutual_cancel",
    ruleSetVersion: rules.version,
    outcome: "deny",
    reasons: [reason],
    inputs,
    amounts: null,
  });
  if (inputs.deal !== "ACTIVE") return deny("NOT_ACTIVE");
  const amounts = refundAmounts(rules, inputs.held, inputs.collectionCharge);
  if (!amounts.ok) return deny("CURRENCY_MISMATCH");
  return { kind: "mutual_cancel", ruleSetVersion: rules.version, outcome: "allow", reasons: [], inputs, amounts: amounts.value };
}

/* ---- Money that could not be used for its deal. How much goes back? ---- */

export type ReturnReason = "AMOUNT_MISMATCH" | "DEAL_NOT_WAITING_FOR_MONEY" | "LATE_SUCCESS";

export interface ReturnInputs {
  /** What the person paid, as the provider confirmed it. */
  readonly paid: Money;
  /** What the provider kept from it. */
  readonly providerCharge: Money;
  readonly reason: ReturnReason;
}

export interface ReturnDecision extends Decision<"unmatched_return", ReturnInputs, never> {
  /** What goes back to the person who paid. */
  readonly toPayer: Money;
}

/**
 * Everything paid goes back, and the platform bears the provider's charge: the person did not get a deal,
 * and keeping part of the money would need a disclosed rule approved by counsel (docs/03, section 4.3).
 * Always "allow": giving back money that could not be used never waits for a person.
 */
export function decideUnmatchedReturn(ruleSetVersion: number, inputs: ReturnInputs): ReturnDecision {
  return { kind: "unmatched_return", ruleSetVersion, outcome: "allow", reasons: [], inputs, toPayer: inputs.paid };
}

/* ---- Timers ---- */

export const HOUR_MS = 3_600_000;

export function hoursAfter(at: number, hours: number): number {
  return at + hours * HOUR_MS;
}

/** Whether the two sides may agree this checking time. */
export function inspectionHoursAllowed(rules: RuleSet, hours: number): boolean {
  return Number.isInteger(hours) && hours >= rules.timers.inspection.minHours && hours <= rules.timers.inspection.maxHours;
}

/** When a proposal sent at `proposedAt` expires if not accepted by both. */
export function acceptanceDeadline(rules: RuleSet, proposedAt: number): number {
  return hoursAfter(proposedAt, rules.timers.acceptanceHours);
}

/** When an agreed deal expires if the buyer has not paid in full. */
export function fundingDeadline(rules: RuleSet, agreedAt: number): number {
  return hoursAfter(agreedAt, rules.timers.fundingHours);
}

/** When a dispute opened at `openedAt` goes to a case handler if the two sides have not settled. */
export function negotiationDeadline(rules: RuleSet, openedAt: number): number {
  return hoursAfter(openedAt, rules.dispute.negotiationHours);
}

/** When the right to appeal a decision made at `decidedAt` ends, or null when the rule set allows no appeal. */
export function appealDeadline(rules: RuleSet, decidedAt: number): number | null {
  return rules.dispute.appealAllowed ? hoursAfter(decidedAt, rules.dispute.appealHours) : null;
}

/* ---- Storing a decision ---- */

/** A JSON-safe copy of a decision record. Santim amounts become decimal strings, because JSON has no bigint. */
export function toStorable(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toStorable);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toStorable(inner)]));
  }
  return value;
}
