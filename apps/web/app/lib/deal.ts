import { birr, bothCalendars } from "./format.js";
import type { Lang } from "./i18n.js";
import { labelOf, MESSAGES } from "./messages.js";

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
  /** For the seller only: their payout, if the money was released. */
  readonly payout: PayoutView | null;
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

type Side = "buyer" | "seller";

/** The reasons each side may give for a dispute (docs/03, section 8.1), in each language. */
export const DISPUTE_REASONS_BY_LANG: Readonly<Record<Lang, Readonly<Record<Side, readonly { readonly code: string; readonly label: string }[]>>>> = {
  en: {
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
  },
  am: {
    buyer: [
      { code: "NOT_DELIVERED", label: "አልደረሰም" },
      { code: "NOT_AS_DESCRIBED", label: "እንደተገለጸው አይደለም" },
      { code: "DAMAGED", label: "ተበላሽቶ ደረሰ" },
      { code: "NOT_WORKING", label: "አይሰራም" },
      { code: "OTHER", label: "ሌላ ነገር" },
    ],
    seller: [
      { code: "BUYER_NOT_CONFIRMING", label: "ገዢው ዕቃውን ተቀብሏል፣ ግን አያረጋግጥም" },
      { code: "OTHER", label: "ሌላ ነገር" },
    ],
  },
};

export const DISPUTE_REASONS = DISPUTE_REASONS_BY_LANG.en;

export function disputeReasonLabel(code: string, lang: Lang = "en"): string {
  const reasons = DISPUTE_REASONS_BY_LANG[lang];
  return [...reasons.buyer, ...reasons.seller].find((reason) => reason.code === code)?.label ?? code;
}

export const DISPUTE_REASON_LABEL: Readonly<Record<string, string>> = Object.fromEntries(
  [...DISPUTE_REASONS.buyer, ...DISPUTE_REASONS.seller].map((reason) => [reason.code, reason.label]),
);

/** The terms a dispute or a decision can be about, besides the acceptance points. */
export const DISPUTE_TERMS_LABEL: Readonly<Record<Lang, Readonly<Record<string, string>>>> = {
  en: { item: "What is sold", condition: "Its condition", included: "What comes with it", delivery: "The delivery" },
  am: { item: "የሚሸጠው", condition: "ሁኔታው", included: "አብሮ የሚመጣው", delivery: "ማድረሱ" },
};

export const DISPUTE_TERM_LABEL = DISPUTE_TERMS_LABEL.en;

export const DECISION_REASONS_LABEL: Readonly<Record<Lang, Readonly<Record<string, string>>>> = {
  en: {
    NOT_DELIVERED: "It was not delivered as agreed",
    NOT_AS_AGREED: "It is not as agreed",
    AS_AGREED: "It is as agreed",
    NO_EVIDENCE: "There is no evidence for the complaint",
    OTHER: "Other reasons, in the note",
  },
  am: {
    NOT_DELIVERED: "እንደተስማሙት አልደረሰም",
    NOT_AS_AGREED: "እንደተስማሙት አይደለም",
    AS_AGREED: "እንደተስማሙት ነው",
    NO_EVIDENCE: "ለቅሬታው ማስረጃ የለም",
    OTHER: "ሌሎች ምክንያቶች፣ በማስታወሻው ውስጥ",
  },
};

export const DECISION_REASON_LABEL = DECISION_REASONS_LABEL.en;

/** What a dispute or decision is about, in the words of the agreed terms. */
export function aboutText(deal: DealView, about: About, lang: Lang = "en"): string {
  if ("point" in about) {
    const text = deal.terms.document.acceptancePoints[about.point];
    return lang === "am"
      ? `የተስማሙበት ነጥብ ${about.point + 1}፦ ${text ?? "(በእነዚህ ውሎች ውስጥ የለም)"}`
      : `Agreed point ${about.point + 1}: ${text ?? "(not in these terms)"}`;
  }
  return labelOf(DISPUTE_TERMS_LABEL[lang], about.term);
}

/** An outcome in plain words, with the amount. */
export function outcomeText(deal: DealView, outcome: string, lang: Lang = "en"): string {
  const back = birr(deal.terms.quote.buyerPays);
  const released = birr(deal.terms.quote.sellerReceives);
  if (lang === "am") return outcome === "REFUND" ? `የተያዘው ገንዘብ በሙሉ (${back}) ወደ ገዢው ይመለሳል` : `ገንዘቡ ለሻጩ ይለቀቃል (ከአገልግሎት ክፍያው በኋላ ${released})`;
  return outcome === "REFUND" ? `Everything held (${back}) goes back to the buyer` : `The money is released to the seller (${released} after the fee)`;
}

/** The English labels, for code not yet given the reader's language. The words for each language are in messages.ts. */
export const CATEGORY_LABEL = MESSAGES.en.terms.category;
export const DELIVERY_LABEL = MESSAGES.en.terms.delivery;
export const RETURN_LABEL = MESSAGES.en.terms.returnRule;
export const FEE_PAYER_LABEL = MESSAGES.en.terms.feePayer;
export const SUGGESTED_POINTS = MESSAGES.en.terms.suggestedPoints;

/**
 * The deal in plain words, from fixed sentence templates, so the same terms always give the same words
 * (docs/08, section 3). Written for the person reading it, in their language.
 */
export function plainWords(deal: DealView, lang: Lang = "en"): string {
  const d = deal.terms.document;
  const q = deal.terms.quote;
  const you = deal.yourSide;
  const other = you === "buyer" ? deal.sellerId : deal.buyerId;
  const deadline = bothCalendars(d.delivery.deadline, lang);
  if (lang === "am") {
    const who = you === "buyer" ? `${d.item.title} ከ${other} ይገዛሉ` : `${d.item.title} ለ${other} ይሸጣሉ`;
    const pays = you === "buyer" ? `${birr(q.buyerPays)} ይከፍላሉ` : `ገዢው ${birr(q.buyerPays)} ይከፍላል`;
    const gets = you === "seller" ? `እርስዎ ${birr(q.sellerReceives)} ይቀበላሉ` : `ሻጩ ${birr(q.sellerReceives)} ይቀበላል`;
    const returns = d.returnRule === "return_for_refund" ? "ማንኛውም ነጥብ ካልተሟላ ዕቃው ሊመለስና ሙሉ ገንዘቡ ሊመለስ ይችላል።" : "መመለስ የለም፤ ችግር እንደ ክርክር ይወሰናል።";
    return `${who}። ${pays}፤ ዕቃው እስከ ${deadline.ethiopian} (${deadline.gregorian}) እስኪደርስና ገዢው ለመፈተሽ ${d.inspectionHours} ሰዓት እስኪያገኝ ድረስ ገንዘቡ ተይዞ ይቆያል። ከዚያ ${gets}። ${returns}`;
  }
  const who = you === "buyer" ? `You buy ${d.item.title} from ${other}` : `You sell ${d.item.title} to ${other}`;
  const pays = you === "buyer" ? `You pay ${birr(q.buyerPays)}` : `The buyer pays ${birr(q.buyerPays)}`;
  const gets = you === "seller" ? `you receive ${birr(q.sellerReceives)}` : `the seller receives ${birr(q.sellerReceives)}`;
  const returns =
    d.returnRule === "return_for_refund"
      ? "If any point fails, the item can go back for a full refund."
      : "There are no returns; a problem is decided as a dispute.";
  return `${who}. ${pays}, which is held until the item is delivered by ${deadline.gregorian} and the buyer has had ${d.inspectionHours} hours to check it. Then ${gets}. ${returns}`;
}

const STEP_LABEL: Readonly<Record<Lang, readonly string[]>> = {
  en: ["Terms agreed by both sides", "Buyer pays; money held", "Seller delivers", "Buyer checks the item", "Money released to the seller", "Seller paid"],
  am: ["ሁለቱም ወገኖች ውሉን ተስማሙ", "ገዢው ይከፍላል፤ ገንዘቡ ይያዛል", "ሻጩ ያደርሳል", "ገዢው ዕቃውን ይፈትሻል", "ገንዘቡ ለሻጩ ይለቀቃል", "ሻጩ ተከፍሏል"],
};

const STEP_STATES = ["PROPOSED", "AGREED", "ACTIVE", "INSPECTING", "ACCEPTED", "COMPLETED"] as const;

/** Where the deal is, as steps for the timeline, in the reader's language. */
export function steps(lang: Lang = "en"): readonly { readonly state: (typeof STEP_STATES)[number]; readonly label: string }[] {
  return STEP_STATES.map((state, index) => ({ state, label: STEP_LABEL[lang][index] ?? state }));
}

export const STEPS = steps("en");

export function stepOf(state: string, step: string): "done" | "current" | "todo" {
  const order = ["PROPOSED", "AGREED", "ACTIVE", "DELIVERED", "INSPECTING", "ACCEPTED", "COMPLETED"];
  const at = order.indexOf(state === "DELIVERED" ? "INSPECTING" : state);
  const here = order.indexOf(step);
  if (at < 0) return "todo";
  if (here < at) return "done";
  return here === at ? (state === "COMPLETED" ? "done" : "current") : "todo";
}

export interface PayoutView {
  readonly state: string;
  readonly amount: MoneyView;
  /** When it may go at the earliest (large payouts wait a while). */
  readonly notBefore: number;
  /** Until when nothing goes out because a device was trusted or a passkey added on the seller's account lately. */
  readonly newDeviceUntil: number | null;
  /** A person must act before it goes further. */
  readonly withStaff: boolean;
  /** Every payout is paused for now. */
  readonly paused: boolean;
}

export type PayoutNote =
  | { readonly key: "paid" | "onItsWay" | "checking" | "withStaff" | "staffChecking" | "sending" | "paused" }
  | { readonly key: "newDevice" | "newDeviceThenCheck" | "later"; readonly at: number };

/**
 * What the seller is told about their payout, most important first: paid; with our staff (stopped, held, or anything a
 * person must decide); on its way once handed to the provider; a wait after a new device on their account (docs/04,
 * threat 3), named with the latest time it may go and whether staff check it after; a wait every large payout has; a
 * check by staff; all payouts paused; being sent. Nothing claims more than is true (review of #86).
 */
export function payoutNote(payout: PayoutView, now: number): PayoutNote {
  if (payout.state === "CONFIRMED") return { key: "paid" };
  if (payout.state === "NEEDS_ATTENTION") return { key: "withStaff" };
  // Stopped or held while it may already be with the provider: checked by staff, never "safe with us" (review of #87).
  if (payout.withStaff) return { key: payout.state === "SUBMITTED" ? "staffChecking" : "withStaff" };
  if (payout.state === "SUBMITTED") return { key: "onItsWay" };
  const later = Math.max(payout.notBefore, payout.newDeviceUntil ?? 0);
  if (payout.newDeviceUntil !== null && payout.newDeviceUntil > now)
    return { key: payout.state === "AWAITING_APPROVAL" ? "newDeviceThenCheck" : "newDevice", at: later };
  if (payout.state === "AWAITING_APPROVAL") return { key: "checking" };
  if (payout.notBefore > now) return { key: "later", at: payout.notBefore };
  if (payout.paused) return { key: "paused" };
  return { key: "sending" };
}

/**
 * Whether to warn the seller that a device was trusted or a passkey added on their account lately, whatever else the
 * page says about their payout: if it was not them, they must tell us at once (docs/04, threat 3; review of #87).
 */
export function newDeviceWarning(payout: PayoutView, note: PayoutNote, now: number): boolean {
  return (
    payout.state !== "CONFIRMED" &&
    payout.newDeviceUntil !== null &&
    payout.newDeviceUntil > now &&
    note.key !== "newDevice" &&
    note.key !== "newDeviceThenCheck"
  );
}

const SIMULATOR_CHECKOUT = "https://pay.simulator.invalid/";

/** The hosts of the providers' own checkout pages: the API checks the same, this is a second guard (review of #124). */
export const PROVIDER_CHECKOUT_HOSTS: readonly string[] = ["checkout.chapa.co"];

/**
 * The provider's own checkout page to send the buyer to, or null for the simulator's (paid on this page), a bad address
 * or one on any other host.
 */
export function providerCheckout(address: string | null): string | null {
  if (address === null || address.startsWith(SIMULATOR_CHECKOUT)) return null;
  try {
    const url = new URL(address);
    return url.protocol === "https:" && url.port === "" && url.username === "" && PROVIDER_CHECKOUT_HOSTS.includes(url.hostname) ? address : null;
  } catch {
    return null;
  }
}
