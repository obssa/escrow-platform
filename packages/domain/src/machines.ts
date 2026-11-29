import { type Actor, defineMachine } from "./machine.js";

/**
 * The five state machines of the platform. See docs/03-domain-and-money.md, section 3.
 * Each row reads: from this state, on this event, go to that state, when triggered by one of these actors.
 */

const parties: readonly Actor[] = ["buyer", "seller"];
const system: readonly Actor[] = ["system"];
const operator: readonly Actor[] = ["operator"];
const decision: readonly Actor[] = ["operator", "system"]; // system only when both parties accepted an offer

/** The deal: what the two sides agreed and how far delivery has got. */
export const dealMachine = defineMachine({
  name: "deal",
  states: ["DRAFT", "PROPOSED", "AGREED", "ACTIVE", "DELIVERED", "INSPECTING", "RETURNING", "DISPUTED", "ACCEPTED", "COMPLETED", "CANCELLED", "EXPIRED"],
  initial: "DRAFT",
  terminal: ["COMPLETED", "CANCELLED", "EXPIRED"],
  rows: [
    ["DRAFT", "send", "PROPOSED", parties],
    ["DRAFT", "cancel", "CANCELLED", parties],

    // Inside PROPOSED the agreement module tracks versions and acceptances; see agreement.ts.
    ["PROPOSED", "both_accepted", "AGREED", system],
    ["PROPOSED", "cancel", "CANCELLED", parties],
    ["PROPOSED", "acceptance_elapsed", "EXPIRED", system],

    ["AGREED", "change_terms", "PROPOSED", parties],
    ["AGREED", "funded", "ACTIVE", system],
    ["AGREED", "funding_elapsed", "EXPIRED", system],
    ["AGREED", "cancel", "CANCELLED", parties],

    ["ACTIVE", "deliver", "DELIVERED", ["seller", "system"]],
    ["ACTIVE", "handover_accept", "ACCEPTED", system], // correct handover code where the rule set releases at once
    ["ACTIVE", "mutual_cancel", "CANCELLED", system],
    ["ACTIVE", "cancel_late_delivery", "CANCELLED", ["buyer"]],
    ["ACTIVE", "open_dispute", "DISPUTED", parties],

    ["DELIVERED", "start_inspection", "INSPECTING", system],
    ["DELIVERED", "open_dispute", "DISPUTED", parties],

    ["INSPECTING", "accept", "ACCEPTED", ["buyer"]],
    ["INSPECTING", "inspection_elapsed", "ACCEPTED", system],
    ["INSPECTING", "agree_return", "RETURNING", system],
    // While checking, the buyer; once the checking time is over with no release by itself, either side (decideOpenDispute).
    ["INSPECTING", "open_dispute", "DISPUTED", parties],

    ["RETURNING", "return_received", "CANCELLED", ["seller"]],
    ["RETURNING", "open_dispute", "DISPUTED", parties],

    ["DISPUTED", "decide_for_seller", "ACCEPTED", decision],
    ["DISPUTED", "decide_for_buyer", "CANCELLED", decision],
    ["DISPUTED", "split_settled", "COMPLETED", system],

    ["ACCEPTED", "all_released", "COMPLETED", system],
  ],
});

/** A holding: one unit of held money inside a deal. */
export const holdingMachine = defineMachine({
  name: "holding",
  states: ["UNFUNDED", "PART_FUNDED", "FUNDED", "FROZEN", "RELEASE_PENDING", "REFUND_PENDING", "SPLIT_PENDING", "RELEASED", "REFUNDED", "SETTLED", "CLOSED"],
  initial: "UNFUNDED",
  terminal: ["RELEASED", "REFUNDED", "SETTLED", "CLOSED"],
  rows: [
    ["UNFUNDED", "part_payment", "PART_FUNDED", system],
    ["UNFUNDED", "full_payment", "FUNDED", system],
    ["UNFUNDED", "close", "CLOSED", system], // the deal ended before any money arrived

    ["PART_FUNDED", "part_payment", "PART_FUNDED", system],
    ["PART_FUNDED", "full_payment", "FUNDED", system],
    ["PART_FUNDED", "funding_elapsed", "REFUND_PENDING", system],

    ["FUNDED", "freeze", "FROZEN", decision],
    ["FUNDED", "decide_release", "RELEASE_PENDING", system],
    ["FUNDED", "decide_refund", "REFUND_PENDING", system],

    // A frozen holding leaves only by a recorded decision.
    ["FROZEN", "unfreeze", "FUNDED", decision],
    ["FROZEN", "decide_release", "RELEASE_PENDING", decision],
    ["FROZEN", "decide_refund", "REFUND_PENDING", decision],
    ["FROZEN", "decide_split", "SPLIT_PENDING", decision],

    ["RELEASE_PENDING", "payout_confirmed", "RELEASED", system],
    ["REFUND_PENDING", "refund_confirmed", "REFUNDED", system],
    ["SPLIT_PENDING", "split_confirmed", "SETTLED", system],
  ],
});

/** One attempt by a buyer to pay through a provider. */
export const paymentMachine = defineMachine({
  name: "payment",
  states: ["CREATED", "PENDING", "SUCCEEDED", "FAILED", "EXPIRED"],
  initial: "CREATED",
  terminal: ["SUCCEEDED"],
  rows: [
    ["CREATED", "submit", "PENDING", system],
    ["CREATED", "expire", "EXPIRED", system],
    ["PENDING", "confirm", "SUCCEEDED", system], // the provider verify call confirmed it
    ["PENDING", "fail", "FAILED", system],
    ["PENDING", "expire", "EXPIRED", system],
    // The provider reports success for an attempt we had closed. The money is real, so it is recorded
    // (as owed back, because the deal no longer waits for it) rather than dropped.
    ["FAILED", "late_success", "SUCCEEDED", system],
    ["EXPIRED", "late_success", "SUCCEEDED", system],
  ],
});

/** A transfer of money out: a payout to a seller or a refund to a buyer. */
export const payoutMachine = defineMachine({
  name: "payout",
  states: ["QUEUED", "AWAITING_APPROVAL", "APPROVED", "SUBMITTED", "FAILED", "NEEDS_ATTENTION", "CONFIRMED"],
  initial: "QUEUED",
  terminal: ["CONFIRMED"],
  rows: [
    ["QUEUED", "submit", "SUBMITTED", system],
    ["QUEUED", "require_approval", "AWAITING_APPROVAL", system],
    // It cannot be sent as it is (for example there is no account to pay into). A person fixes the cause and requeues it.
    ["QUEUED", "park", "NEEDS_ATTENTION", system],
    ["AWAITING_APPROVAL", "approve", "APPROVED", operator],
    ["AWAITING_APPROVAL", "reject", "NEEDS_ATTENTION", operator],
    // Held while it waited for approval (the provider said an earlier attempt was made): a person must look first.
    ["AWAITING_APPROVAL", "park", "NEEDS_ATTENTION", system],
    ["APPROVED", "submit", "SUBMITTED", system],
    ["APPROVED", "park", "NEEDS_ATTENTION", system],
    ["SUBMITTED", "confirm", "CONFIRMED", system],
    ["SUBMITTED", "fail", "FAILED", system],
    ["FAILED", "retry", "SUBMITTED", system], // same reference, so the provider pays at most once
    ["FAILED", "give_up", "NEEDS_ATTENTION", system],
    ["NEEDS_ATTENTION", "requeue", "QUEUED", operator],
  ],
});

/** A dispute between the two sides of a deal. */
export const disputeMachine = defineMachine({
  name: "dispute",
  states: ["OPEN", "NEGOTIATING", "IN_REVIEW", "DECIDED", "APPEALED", "REFERRED_EXTERNAL", "FINAL", "CLOSED", "WITHDRAWN"],
  initial: "OPEN",
  terminal: ["CLOSED", "WITHDRAWN"],
  rows: [
    ["OPEN", "start_negotiation", "NEGOTIATING", system],
    ["OPEN", "withdraw", "WITHDRAWN", parties],
    ["NEGOTIATING", "offer_accepted", "DECIDED", system],
    ["NEGOTIATING", "withdraw", "WITHDRAWN", parties],
    ["NEGOTIATING", "negotiation_elapsed", "IN_REVIEW", system],
    ["IN_REVIEW", "decide", "DECIDED", operator],
    ["IN_REVIEW", "refer_external", "REFERRED_EXTERNAL", operator],
    ["DECIDED", "appeal", "APPEALED", parties],
    ["DECIDED", "close", "CLOSED", system],
    ["APPEALED", "final_decision", "FINAL", operator],
    ["REFERRED_EXTERNAL", "external_outcome", "FINAL", operator],
    ["FINAL", "close", "CLOSED", system],
  ],
});

export type DealState = (typeof dealMachine.states)[number];
export type DealEvent = (typeof dealMachine.transitions)[number]["event"];
export type HoldingState = (typeof holdingMachine.states)[number];
export type HoldingEvent = (typeof holdingMachine.transitions)[number]["event"];
export type PaymentState = (typeof paymentMachine.states)[number];
export type PaymentEvent = (typeof paymentMachine.transitions)[number]["event"];
export type PayoutState = (typeof payoutMachine.states)[number];
export type PayoutEvent = (typeof payoutMachine.transitions)[number]["event"];
export type DisputeState = (typeof disputeMachine.states)[number];
export type DisputeEvent = (typeof disputeMachine.transitions)[number]["event"];

/* ---- Rules that connect the machines (docs/03, section 3.6) ---- */

/** A deal may become ACTIVE only when every holding it needs is fully funded. */
export function dealMayActivate(requiredHoldings: readonly HoldingState[]): boolean {
  return requiredHoldings.length > 0 && requiredHoldings.every((h) => h === "FUNDED");
}

/** A holding may be released on the buyer's acceptance only when the deal is accepted and the money is held and not frozen. */
export function releaseAllowed(deal: DealState, holding: HoldingState): boolean {
  return deal === "ACCEPTED" && holding === "FUNDED";
}

/** Opening a dispute freezes held money. Money already leaving or gone is not touched. */
export function holdingAfterDisputeOpened(holding: HoldingState): HoldingState {
  return holding === "FUNDED" ? "FROZEN" : holding;
}

/** A dispute may be opened only while the deal is in a state that has an open_dispute move. */
export function disputeMayOpen(deal: DealState): boolean {
  return dealMachine.transitions.some((t) => t.from === deal && t.event === "open_dispute");
}
