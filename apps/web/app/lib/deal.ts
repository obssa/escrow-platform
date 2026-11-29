import { birr, bothCalendars } from "./format.js";

/** A deal as the API returns it to one of its two sides (docs/02, section 8.1). */
export interface MoneyView {
  readonly amount: string;
  readonly currency: string;
}

export interface TermsDocument {
  readonly category: string;
  readonly item: { readonly title: string; readonly condition: string; readonly included: string };
  readonly price: MoneyView;
  readonly feePayer: "buyer" | "seller" | "split";
  readonly delivery: { readonly method: string; readonly deadline: number };
  readonly inspectionHours: number;
  readonly acceptancePoints: readonly string[];
  readonly returnRule: string;
}

export interface DealView {
  readonly id: string;
  readonly state: string;
  readonly yourSide: "buyer" | "seller";
  readonly buyerId: string;
  readonly sellerId: string;
  readonly terms: {
    readonly version: number;
    readonly fingerprint: string;
    readonly document: TermsDocument;
    readonly quote: {
      readonly price: MoneyView;
      readonly fee: MoneyView;
      readonly vat: MoneyView;
      readonly buyerPays: MoneyView;
      readonly sellerReceives: MoneyView;
    };
  };
  readonly agreement: {
    readonly buyer: { readonly confirmed: readonly string[]; readonly accepted: boolean };
    readonly seller: { readonly confirmed: readonly string[]; readonly accepted: boolean };
    readonly yourMissingPoints: readonly string[];
    readonly agreed: boolean;
  };
  readonly acceptanceDeadline: number;
  readonly fundingDeadline: number | null;
  readonly inspectionEndsAt: number | null;
  readonly holding: { readonly id: string; readonly state: string; readonly amount: MoneyView } | null;
  /** One side's open request to cancel a paid deal, waiting for the other side. */
  readonly cancelRequest: { readonly id: string; readonly askedBy: "buyer" | "seller"; readonly askedAt: number } | null;
  /** Money going back to the buyer for this deal, and whether all of it has been returned. */
  readonly moneyBack: { readonly amount: MoneyView; readonly returned: boolean } | null;
  /** The deal's latest dispute, if any. */
  readonly dispute: DisputeView | null;
}

export type About = { readonly point: number } | { readonly term: string };

export interface DisputeView {
  readonly id: string;
  readonly state: string;
  readonly openedBy: "buyer" | "seller";
  readonly reason: string;
  readonly termsVersion: number;
  readonly about: About;
  readonly statement: string;
  readonly negotiationEndsAt: number;
  readonly offer: { readonly id: string; readonly kind: "RELEASE" | "REFUND"; readonly madeBy: "buyer" | "seller"; readonly madeAt: number } | null;
  readonly decision: {
    readonly outcome: "RELEASE" | "REFUND";
    readonly about: About;
    readonly reason: string;
    readonly note: string;
    readonly appealUntil: number;
  } | null;
  readonly appeal: {
    readonly by: "buyer" | "seller";
    readonly at: number;
    readonly statement: string;
    readonly final: { readonly outcome: "RELEASE" | "REFUND"; readonly about: About; readonly reason: string; readonly note: string } | null;
  } | null;
}

/** The reasons each side may give for a dispute (docs/03, section 8.1). */
export const DISPUTE_REASONS: Readonly<Record<"buyer" | "seller", readonly { readonly code: string; readonly label: string }[]>> = {
  buyer: [
    { code: "NOT_DELIVERED", label: "It was not delivered" },
    { code: "NOT_AS_DESCRIBED", label: "It is not as described" },
    { code: "DAMAGED", label: "It arrived damaged" },
    { code: "NOT_WORKING", label: "It does not work" },
    { code: "OTHER", label: "Something else" },
  ],
  seller: [
    { code: "BUYER_NOT_CONFIRMING", label: "The buyer has the item but will not confirm it" },
    { code: "OTHER", label: "Something else" },
  ],
};

export const DISPUTE_REASON_LABEL: Readonly<Record<string, string>> = Object.fromEntries(
  [...DISPUTE_REASONS.buyer, ...DISPUTE_REASONS.seller].map((reason) => [reason.code, reason.label]),
);

/** The terms a dispute or a decision can be about, besides the acceptance points. */
export const DISPUTE_TERM_LABEL: Readonly<Record<string, string>> = {
  item: "What is sold",
  condition: "Its condition",
  included: "What comes with it",
  delivery: "The delivery",
};

export const DECISION_REASON_LABEL: Readonly<Record<string, string>> = {
  NOT_DELIVERED: "It was not delivered as agreed",
  NOT_AS_AGREED: "It is not as agreed",
  AS_AGREED: "It is as agreed",
  NO_EVIDENCE: "There is no evidence for the complaint",
  OTHER: "Other reasons, in the note",
};

/** What a dispute or decision is about, in the words of the agreed terms. */
export function aboutText(deal: DealView, about: About): string {
  if ("point" in about) return `Agreed point ${about.point + 1}: ${deal.terms.document.acceptancePoints[about.point] ?? "(not in these terms)"}`;
  return DISPUTE_TERM_LABEL[about.term] ?? about.term;
}

/** An outcome in plain words, with the amount. */
export function outcomeText(deal: DealView, outcome: string): string {
  return outcome === "REFUND"
    ? `Everything held (${birr(deal.terms.quote.buyerPays)}) goes back to the buyer`
    : `The money is released to the seller (${birr(deal.terms.quote.sellerReceives)} after the fee)`;
}

export const CATEGORY_LABEL: Readonly<Record<string, string>> = {
  phone_electronics: "Phone or electronics",
  vehicle: "Vehicle",
  service_stages: "Service in stages",
  bulk_supply: "Bulk supply",
  other: "Something else",
};

export const DELIVERY_LABEL: Readonly<Record<string, string>> = {
  in_person_code: "Handed over in person",
  shipped: "Sent by courier or post",
  digital: "Delivered online",
};

export const RETURN_LABEL: Readonly<Record<string, string>> = {
  return_for_refund: "If a point fails, the item can be returned for a full refund",
  no_returns: "No returns; a problem is decided as a dispute",
};

export const FEE_PAYER_LABEL: Readonly<Record<string, string>> = {
  buyer: "The buyer pays the fee",
  seller: "The seller pays the fee",
  split: "The fee is shared equally",
};

/** Suggested points to check, per kind of deal (docs/08, templates). The writer can change them. */
export const SUGGESTED_POINTS: Readonly<Record<string, readonly string[]>> = {
  phone_electronics: ["It is the model described", "It switches on and works", "The screen has no cracks", "It is not locked to another account"],
  vehicle: ["The papers are in the seller's name", "The chassis number matches the papers", "It starts and drives"],
  service_stages: ["The work described is finished", "It matches what was agreed"],
  bulk_supply: ["The quantity is as agreed", "The quality matches the sample"],
  other: ["It is as described"],
};

/**
 * The deal in plain words, from fixed sentence templates, so the same terms always give the same words
 * (docs/08, section 3). Written for the person reading it.
 */
export function plainWords(deal: DealView): string {
  const d = deal.terms.document;
  const q = deal.terms.quote;
  const you = deal.yourSide;
  const other = you === "buyer" ? deal.sellerId : deal.buyerId;
  const deadline = bothCalendars(d.delivery.deadline).gregorian;
  const who = you === "buyer" ? `You buy ${d.item.title} from ${other}` : `You sell ${d.item.title} to ${other}`;
  const pays = you === "buyer" ? `You pay ${birr(q.buyerPays)}` : `The buyer pays ${birr(q.buyerPays)}`;
  const gets = you === "seller" ? `you receive ${birr(q.sellerReceives)}` : `the seller receives ${birr(q.sellerReceives)}`;
  const returns =
    d.returnRule === "return_for_refund"
      ? "If any point fails, the item can go back for a full refund."
      : "There are no returns; a problem is decided as a dispute.";
  return `${who}. ${pays}, which is held until the item is delivered by ${deadline} and the buyer has had ${d.inspectionHours} hours to check it. Then ${gets}. ${returns}`;
}

/** Where the deal is, as steps for the timeline. */
export const STEPS = [
  { state: "PROPOSED", label: "Terms agreed by both sides" },
  { state: "AGREED", label: "Buyer pays; money held" },
  { state: "ACTIVE", label: "Seller delivers" },
  { state: "INSPECTING", label: "Buyer checks the item" },
  { state: "ACCEPTED", label: "Money released to the seller" },
  { state: "COMPLETED", label: "Seller paid" },
] as const;

export function stepOf(state: string, step: string): "done" | "current" | "todo" {
  const order = ["PROPOSED", "AGREED", "ACTIVE", "DELIVERED", "INSPECTING", "ACCEPTED", "COMPLETED"];
  const at = order.indexOf(state === "DELIVERED" ? "INSPECTING" : state);
  const here = order.indexOf(step);
  if (at < 0) return "todo";
  if (here < at) return "done";
  return here === at ? (state === "COMPLETED" ? "done" : "current") : "todo";
}
