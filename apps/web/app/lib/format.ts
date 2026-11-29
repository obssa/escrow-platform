import { formatMoney, fromJson } from "@escrow/domain";

/** "ETB 58,000.00" from an API amount (whole santim as a string). Shows a dash for anything unreadable rather than a wrong number. */
export function birr(value: { readonly amount: string; readonly currency: string } | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const money = fromJson(value);
  return money.ok ? formatMoney(money.value) : "—";
}

const gregorian = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});
const ethiopian = new Intl.DateTimeFormat("en-GB-u-ca-ethiopic", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Addis_Ababa" });

/** A date in both calendars, as every date must be shown (docs/05, principle 10). Addis Ababa time. */
export function bothCalendars(at: number): { readonly gregorian: string; readonly ethiopian: string } {
  const date = new Date(at);
  // The era name ("AM", Amete Mihret) is left out: next to a time it reads as "morning".
  const ethiopianDate = ethiopian
    .formatToParts(date)
    .filter((part) => part.type !== "era")
    .map((part) => part.value)
    .join("")
    .trim();
  return { gregorian: gregorian.format(date), ethiopian: ethiopianDate };
}

export type Tone = "held" | "ok" | "danger" | "info" | "muted";

/** One wording per deal state, the same on every screen (docs/05, status chip). */
export const DEAL_STATUS: Readonly<Record<string, { readonly label: string; readonly tone: Tone }>> = {
  DRAFT: { label: "Draft", tone: "muted" },
  PROPOSED: { label: "Waiting for agreement", tone: "info" },
  AGREED: { label: "Agreed, waiting for payment", tone: "info" },
  ACTIVE: { label: "Money held", tone: "held" },
  DELIVERED: { label: "Delivered", tone: "held" },
  INSPECTING: { label: "Buyer is checking", tone: "held" },
  RETURNING: { label: "Being returned", tone: "held" },
  DISPUTED: { label: "Problem reported, money frozen", tone: "danger" },
  ACCEPTED: { label: "Money released", tone: "ok" },
  COMPLETED: { label: "Completed", tone: "ok" },
  CANCELLED: { label: "Cancelled", tone: "muted" },
  EXPIRED: { label: "Expired", tone: "muted" },
};

export function status(state: string): { readonly label: string; readonly tone: Tone } {
  return DEAL_STATUS[state] ?? { label: state, tone: "muted" };
}

/** The six key points and what confirming each one means (docs/08, section 5). */
export const KEY_POINT_TEXT: Readonly<Record<string, { readonly title: string; readonly detail: string }>> = {
  price: { title: "The price", detail: "I know what the buyer pays and what the seller receives after fees." },
  item: { title: "The item", detail: "I know exactly what must be delivered and that it must pass every point the buyer will check." },
  deadline: { title: "The deadline", detail: "I know the delivery deadline and what happens if it is missed." },
  release: { title: "When money is released", detail: "I know when and how the money is released, including when it is released automatically." },
  problem: { title: "If there is a problem", detail: "I know that reporting a problem freezes the money until it is decided." },
  safety: { title: "Staying safe", detail: "I will hand over only after the deal shows Money held, and I will never pay outside this service." },
};

/** Plain-language messages for each refusal code the API can give. */
export function problemMessage(code: string): string {
  const messages: Readonly<Record<string, string>> = {
    POINTS_NOT_CONFIRMED: "Confirm every key point before accepting.",
    ACCEPTANCE_WINDOW_CLOSED: "The time to accept these terms has passed.",
    FUNDING_WINDOW_CLOSED: "The time to pay for this deal has passed.",
    INVALID_TERMS: "Some of the terms need fixing.",
    OVER_LIMITS: "This deal is over a limit.",
    UNKNOWN_PARTY: "We could not find the other person. Check the name.",
    SAME_PARTY: "You cannot make a deal with yourself.",
    QUOTE_REFUSED: "After the fee, the seller would receive nothing. Raise the price.",
    WRONG_STATE: "This deal has moved on. The page now shows where it is.",
    PROVIDER_UNAVAILABLE: "The payment service did not answer. Try again in a moment.",
    API_UNAVAILABLE: "The service could not be reached. Try again in a moment.",
    IDEMPOTENCY_KEY_REUSED: "This form was already used. Reload the page and try again.",
    INVALID_REQUEST: "Some of the details are not in the expected form.",
    TERMS_CHANGED: "The terms changed since you opened this page. Read them again before you confirm.",
    ONLY_THE_BUYER_PAYS: "Only the buyer can pay for this deal.",
    ONLY_THE_SELLER_DELIVERS: "Only the seller can mark the deal delivered.",
    ONLY_THE_BUYER_ACCEPTS: "Only the buyer can accept the delivery.",
    UNAUTHENTICATED: "Sign in again.",
    NOT_FOUND: "This deal could not be found.",
    NEEDS_BOTH_SIDES: "The money is already held. Ask the other side to agree to cancel.",
    MONEY_NOT_SIMPLY_HELD: "Part of the money is under review, so the deal cannot be cancelled this way.",
    NOT_CANCELLABLE: "This deal can no longer be cancelled.",
    PROVIDER_UNANSWERED: "We could not check with the payment provider whether the buyer has paid. Try again in a minute.",
    PAYMENT_JUST_STARTED: "A payment was just started. Try again in a moment.",
    OTHER_SIDE_ASKED: "The other side has already asked to cancel. Answer their request above.",
    REQUEST_CLOSED: "This request to cancel is no longer open.",
    REQUEST_NOT_FOUND: "This request to cancel could not be found.",
    ONLY_THE_OTHER_SIDE_ANSWERS: "Only the other side can answer this request.",
    ONLY_THE_ASKER_WITHDRAWS: "Only the side that asked can withdraw this request.",
    HANDOVER_LOCKED: "Too many wrong codes. The buyer needs to get a new code.",
    HANDOVER_CODES_EXHAUSTED: "Too many codes were asked for on this deal. We will look at it and contact you.",
    NO_CODE_ISSUED: "The buyer has not got a handover code yet.",
    USE_THE_HANDOVER_CODE: "This deal is handed over in person: enter the buyer's code instead.",
    NOT_IN_PERSON: "This deal is not handed over in person.",
    ONLY_THE_BUYER_GETS_THE_CODE: "Only the buyer can get the handover code.",
    ONLY_THE_SELLER_ENTERS_THE_CODE: "Only the seller can enter the handover code.",
    // Disputes: say what changed, never "try again", so nobody answers something they have not read.
    OFFER_CLOSED: "That offer changed or was withdrawn. Read what is on offer now before you answer.",
    OFFER_NOT_FOUND: "That offer is no longer open. Read what is on offer now before you answer.",
    ONLY_THE_MAKER_WITHDRAWS: "Only the side that made the offer can withdraw it.",
    NO_DISPUTE_TO_SETTLE: "The time to agree is over. A case handler is deciding.",
    NEGOTIATION_OVER: "The time to agree is over. A case handler is deciding.",
    NOT_NEGOTIATING: "The time to agree is over. A case handler is deciding.",
    MONEY_NOT_FROZEN: "The money is no longer held for this dispute. The page now shows where it is.",
    NOT_DISPUTABLE: "This deal cannot be disputed now: it is not paid, it is settled, or a dispute is already open.",
    ONLY_THE_BUYER_NOW: "While the buyer checks the item, only the buyer can report a problem.",
    CHECKING_TIME_OVER: "The time to check the item is over, and the money is released to the seller by itself.",
    MONEY_NOT_HELD: "Part of the money is not simply held, so a problem cannot be reported this way.",
    REASON_NOT_FOR_YOUR_SIDE: "Choose one of the reasons offered to you.",
    UNKNOWN_POINT: "Choose one of the agreed points.",
    NO_DECISION_TO_APPEAL: "There is no decision to appeal yet.",
    NOT_APPEALABLE: "This decision can no longer be appealed.",
    APPEAL_TIME_OVER: "The time to appeal is over. The decision is being carried out.",
    APPEALS_NOT_ALLOWED: "Decisions on this deal cannot be appealed.",
    // Agreeing and paying.
    ALREADY_ACCEPTED: "You have already accepted these terms.",
    UNKNOWN_KEY_POINT: "That key point is not one of the six.",
    SAME_TERMS: "These are the terms already agreed. Change something first.",
    PROVIDER_REFUSED: "The payment service refused. Try another way to pay, or try later.",
    RULES_UNAVAILABLE: "The service is not ready for this right now. Try again in a few minutes.",
    NOT_READY: "The service is starting. Try again in a moment.",
    FORBIDDEN: "You are not allowed to do this.",
    IDEMPOTENCY_KEY_INVALID: "This form is out of date. Reload the page and try again.",
    TEST_ACTION_REFUSED: "The test payment service refused this.",
  };
  return messages[code] ?? "Something went wrong. Try again.";
}

/** Plain-language messages for each limit a deal can break. */
export function limitMessage(reason: { readonly code: string; readonly side?: string }): string {
  const who = reason.side === "buyer" ? "The buyer" : reason.side === "seller" ? "The seller" : "This deal";
  const messages: Readonly<Record<string, string>> = {
    BELOW_MINIMUM: "The price is below the smallest deal allowed.",
    OVER_CATEGORY_LIMIT: "The price is above the limit for this kind of item.",
    LEVEL_CANNOT_TRANSACT: `${who} has not verified their identity yet.`,
    OVER_DEAL_LIMIT: `${who} cannot make a deal this large at their verification level.`,
    OVER_DAILY_LIMIT: `${who} has reached their limit for today.`,
    OVER_MONTHLY_LIMIT: `${who} has reached their limit for this month.`,
    OVER_LAUNCH_CAP_DEAL: "While the service is new, deals this large are not accepted yet.",
    OVER_LAUNCH_CAP_DAY: "While the service is new, the daily total for everyone has been reached. Try again tomorrow.",
  };
  return messages[reason.code] ?? "This deal is over a limit.";
}
