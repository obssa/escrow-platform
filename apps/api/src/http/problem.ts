import type { Json } from "../platform/idempotency.js";

/**
 * Errors as RFC 9457 problem details. See docs/02-architecture.md, section 8.
 *
 * Every refusal the system can give has a stable `code` that client software can act on, an HTTP
 * status, and a short title for people. Nothing else is ever sent: no stack traces, no SQL, no
 * internal messages.
 */

const STATUS: Readonly<Record<string, readonly [status: number, title: string]>> = {
  // The request itself
  INVALID_REQUEST: [400, "The request is not in the expected form"],
  IDEMPOTENCY_KEY_INVALID: [400, "An Idempotency-Key header of 1 to 200 printable characters is required"],
  UNAUTHENTICATED: [401, "Sign-in is required"],
  DEVICE_UNKNOWN: [401, "This device is not trusted. Sign in with your phone number"],
  INVALID_PHONE: [422, "That is not an Ethiopian mobile number"],
  TOO_MANY_CODES: [429, "Too many codes were asked for this number. Wait a few minutes"],
  SMS_UNAVAILABLE: [503, "The code could not be sent just now. Try again in a minute"],
  CODE_WRONG: [422, "That code is not right"],
  CODE_EXPIRED: [410, "That code has expired or been used up. Ask for a new one"],
  PROOF_INVALID: [409, "Prove your phone number again: the code was used or is too old"],
  WEAK_PIN: [422, "Choose a PIN of six digits that is not easy to guess"],
  PIN_WRONG: [422, "That PIN is not right"],
  PIN_LOCKED: [423, "Too many wrong PINs. Wait, then try again"],
  PIN_BLOCKED: [423, "Your PIN is blocked after too many wrong tries"],
  NO_SESSION: [409, "This needs a real sign-in, not the test one"],
  STEP_UP_NEEDED: [403, "Give your PIN again to do this"],
  PASSKEY_REFUSED: [401, "That passkey could not be checked"],
  CHALLENGE_EXPIRED: [410, "That took too long or was already used. Try again"],
  INVITE_INVALID: [410, "That invitation was used, has expired or is not right. Ask for a new one"],
  CODE_NEEDED: [428, "Type the confirmation code that the person who approved this gave you"],
  INVITE_PENDING: [409, "This invitation is waiting for a second person to approve it. Try the link again later"],
  TOO_MANY_REQUESTS: [429, "Too many tries from this address. Wait a few minutes"],
  MISCONFIGURED: [503, "This service is set up wrongly and cannot do this now. The operator has been told"],
  CALLBACK_REJECTED: [401, "The callback could not be verified"],
  FORBIDDEN: [403, "You are not allowed to do this"],
  NOT_LOCAL: [403, "This local sandbox answers only requests made on its own computer"],
  BACK_OFFICE_ONLY: [403, "This answers only the back office"],
  SAME_PERSON: [403, "Someone other than the person who put this forward must approve it"],
  OWN_CHANGE: [403, "Nobody changes or decides their own access. Another administrator must"],
  INVITED_BY_THEM: [403, "Nobody approves for whoever invited them, or for anyone they invited"],
  ONLY_THE_BUYER_PAYS: [403, "Only the buyer can pay for this deal"],
  ONLY_THE_SELLER_DELIVERS: [403, "Only the seller can mark this deal delivered"],
  ONLY_THE_BUYER_ACCEPTS: [403, "Only the buyer can accept the delivery"],
  ONLY_THE_BUYER_GETS_THE_CODE: [403, "Only the buyer can get the handover code"],
  ONLY_THE_SELLER_ENTERS_THE_CODE: [403, "Only the seller can enter the handover code"],
  ONLY_THE_OTHER_SIDE_ANSWERS: [403, "Only the other side can answer this"],
  ONLY_THE_MAKER_WITHDRAWS: [403, "Only the side that made the offer can withdraw it"],
  ONLY_THE_ASKER_WITHDRAWS: [403, "Only the side that asked can withdraw a request to cancel"],
  NOT_FOUND: [404, "Not found"],
  OFFER_NOT_FOUND: [404, "No such offer in this deal's dispute"],
  REQUEST_NOT_FOUND: [404, "No such request to cancel on this deal"],
  UNSUPPORTED_MEDIA_TYPE: [415, "Send the request body as application/json"],
  PAYLOAD_TOO_LARGE: [413, "The request body is too large"],
  NOT_FOR_API_KEYS: [403, "This route does not take an API key"],
  TELEGRAM_UNAVAILABLE: [503, "Telegram is not set up on this service yet"],
  TOO_MANY_LINK_CODES: [429, "Too many Telegram links were asked for. Wait ten minutes"],
  TELEGRAM_DATA_INVALID: [401, "Telegram's data could not be checked, or is more than an hour old; open the app from the bot again"],
  TELEGRAM_NOT_LINKED: [403, "This Telegram account is not linked to an account here"],
  WEBHOOKS_UNAVAILABLE: [503, "Webhooks are not set up on this service yet"],
  WEBHOOK_ADDRESS_REFUSED: [422, "That address cannot receive webhooks: it must be https, by name, and reach the public internet"],
  WEBHOOK_LIMIT: [422, "The organisation has as many webhook endpoints as it may: switch one off first"],
  STATEMENT_TOO_LARGE: [422, "That period has too many rows for one export: choose a shorter one"],

  // The request is well formed but cannot be carried out as things stand
  CHANGE_OPEN: [409, "A change for this person is already waiting for approval"],
  CHANGE_CLOSED: [409, "This was already decided, or waited too long. Put it forward again if it is still needed"],
  CHANGE_STALE: [409, "Things changed since this was put forward. Put it forward again if it is still needed"],
  IDEMPOTENCY_KEY_REUSED: [409, "This Idempotency-Key was already used for a different request"],
  WRONG_STATE: [409, "The deal is not in a state that allows this"],
  WRONG_PAYOUT_STATE: [409, "The payout is not in a state that allows this"],
  WRONG_REFUND_STATE: [409, "The refund is not in a state that allows this"],
  HELD: [409, "It is held: the provider said an earlier attempt was made. Reconcile it, then lift the hold"],
  NOT_HELD: [409, "It is not held"],
  PROVIDER_DOES_NOT_CONFIRM: [409, "The payment provider does not confirm the earlier attempt was made"],
  LATER_ATTEMPT_MAY_BE_MADE: [409, "The attempt sent after it may be made too. Reconcile it with the provider first"],
  REQUEST_MAY_STILL_ARRIVE: [409, "A request to the payment provider may still be on its way. Try again in a few minutes"],
  CHANGED_MEANWHILE: [409, "It changed while this request was being handled. Look again, then retry"],
  NOT_UNKNOWN: [409, "Only a payout or refund still sent, with its outcome unknown, can be ruled never made"],
  RULING_OPEN: [409, "A ruling on this payout or refund already waits for a second person"],
  PROVIDER_HAD_IT: [409, "The payment provider once said it holds this. Only its reported failure shows it was not made"],
  TOO_EARLY: [409, "Its outcome has been unknown for less than a day. The payment provider may still answer"],
  PROVIDER_ANSWERED: [409, "The payment provider answered about it, and that answer is being handled. Look again"],
  PROVIDER_STILL_HAS_IT: [409, "The payment provider may still make the earlier attempt. Reconcile it with the provider first"],
  ALREADY_MEMBER: [409, "You are already a member of this organisation"],
  LAST_OWNER: [409, "An organisation always keeps at least one owner. Make someone else an owner first"],
  STAFF_STEP_UP_NEEDED: [403, "Confirm it is you with your passkey first"],
  VIEW_REASON_NEEDED: [400, "Say why you are opening it first: give a reason from the list"],
  PROVIDER_HAS_NO_RECORD: [409, "The payment provider said the earlier attempt was made and now has no record of it. Reconcile it with the provider first"],
  ALREADY_ACCEPTED: [409, "You have already accepted this version of the terms"],
  POINTS_NOT_CONFIRMED: [409, "Every key point must be confirmed before the terms can be accepted"],
  ACCEPTANCE_WINDOW_CLOSED: [409, "The time to accept these terms has passed"],
  TERMS_CHANGED: [409, "The terms have changed since you read them. Read the new version first"],
  FUNDING_WINDOW_CLOSED: [409, "The time to pay for this deal has passed"],
  FUNDING_PAUSED: [409, "Paying is paused for a while. Nothing was taken; try again later"],
  NOT_IN_PERSON: [409, "This deal was not agreed as an in-person handover"],
  NO_CODE_ISSUED: [409, "The buyer has not asked for a handover code yet"],
  HANDOVER_LOCKED: [409, "Too many wrong codes. The buyer can ask for a new one"],
  NEEDS_BOTH_SIDES: [409, "The money is held: cancelling now needs both sides to agree"],
  OTHER_SIDE_ASKED: [409, "The other side has already asked to cancel: answer their request"],
  MONEY_NOT_SIMPLY_HELD: [409, "Part of the money is not simply held, so it cannot be cancelled this way"],
  NOT_DISPUTABLE: [409, "This deal cannot be disputed now: the money is not held, or a dispute is already open"],
  ONLY_THE_BUYER_NOW: [403, "While the buyer checks the item, only the buyer can open a dispute"],
  CHECKING_TIME_OVER: [409, "The time to check the item is over, and the money is released to the seller by itself"],
  MONEY_NOT_HELD: [409, "Part of the money is not simply held"],
  REASON_NOT_FOR_YOUR_SIDE: [422, "That reason is not one your side can give"],
  UNKNOWN_POINT: [422, "That is not one of the agreed points"],
  NO_DISPUTE_TO_SETTLE: [409, "This deal has no dispute in its time to agree"],
  NEGOTIATION_OVER: [409, "The time to agree is over: a case handler decides now"],
  NO_DECISION_TO_APPEAL: [409, "There is no decision on this deal to appeal"],
  NOT_APPEALABLE: [409, "This decision can no longer be appealed"],
  APPEAL_TIME_OVER: [409, "The time to appeal is over"],
  APPEALS_NOT_ALLOWED: [409, "Decisions on this deal cannot be appealed"],
  NOT_APPEALED: [409, "This dispute is not waiting for a decision on an appeal"],
  NOT_IN_REVIEW: [409, "This dispute is not waiting for a decision"],
  NOT_NEGOTIATING: [409, "The dispute is no longer in its time to agree"],
  MONEY_NOT_FROZEN: [409, "The money is not frozen by this dispute"],
  OFFER_CLOSED: [409, "This offer is no longer open"],
  STILL_OPEN: [409, "What this item is about is still open: use the tool that settles it"],
  NOT_RETRYABLE: [409, "Only work the worker set aside can be retried"],
  ALREADY_HANDLED: [409, "This work item was handled already"],
  REQUEST_CLOSED: [409, "This request to cancel is no longer open"],
  NOT_CANCELLABLE: [409, "This deal can no longer be cancelled"],
  PAYMENT_JUST_STARTED: [409, "A payment was just started. Try again in a moment"],
  USE_THE_HANDOVER_CODE: [409, "This deal is handed over in person: it is delivered when the buyer gives the code"],
  HANDOVER_CODES_EXHAUSTED: [409, "Too many handover codes were asked for on this deal. We will look at it"],
  TEST_ACTION_REFUSED: [409, "The simulated provider refused this"],

  // The content is refused
  INVALID_TERMS: [422, "The terms are not valid"],
  UNKNOWN_KEY_POINT: [422, "That is not one of the key points"],
  SAME_PARTY: [422, "The buyer and the seller must be different people"],
  COUNTERPARTY_IS_ORGANISATION: [422, "A business is reached through its payment link, not named as the other side"],
  ORGANISATION_SELLS_ONLY: [422, "A business can only be the seller in a deal"],
  NOT_FOR_ORGANISATIONS: [400, "This cannot be done for a business"],
  ORGANISATIONS_TEST_ONLY: [409, "Businesses can be made only in test mode for now"],
  LINK_DISABLED: [409, "This payment link is switched off and cannot be changed"],
  LINK_UNAVAILABLE: [409, "This payment link is not taking new deals"],
  QUOTE_CHANGED: [409, "What you would pay has changed since you read it. Read it again first"],
  LINK_TERMS_FIXED: [409, "A deal made from a payment link keeps the link's terms. If they do not suit you, cancel it before paying"],
  UNPAID_DEAL_OPEN: [409, "You already have a deal from this link that is not paid yet. Pay or cancel that one first"],
  UNKNOWN_PARTY: [422, "The other party could not be found"],
  OVER_LIMITS: [422, "The deal is over a limit"],
  QUOTE_REFUSED: [422, "The price does not work with the fee"],
  SAME_TERMS: [422, "The new terms are the same as the current ones"],
  EMPTY_FINGERPRINT: [422, "The terms are empty"],

  // Our side
  PROVIDER_REFUSED: [502, "The payment provider refused the request"],
  PROVIDER_ANSWER_MISMATCH: [502, "The payment provider's answer does not match what we sent"],
  RULES_UNAVAILABLE: [503, "The service is not ready to take this request"],
  PROVIDER_UNANSWERED: [503, "The payment provider could not say whether the buyer has paid. Try again"],
  PROVIDER_UNAVAILABLE: [503, "The payment provider did not answer. Try again"],
  NOT_READY: [503, "The service is not ready"],
  LIVE_UNAVAILABLE: [503, "Live updates are not available here. Read the deal again to see changes"],
  LIVE_BUSY: [503, "Too many live updates are open on this server. Read the deal again to see changes"],
  TOO_MANY_LIVE: [429, "Too many pages are open for live updates. Close one, or read the deal again to see changes"],
  INTERNAL: [500, "Something went wrong on our side"],
};

export interface Problem {
  readonly status: number;
  readonly body: { readonly [key: string]: Json };
}

/** Details that are safe and useful to send back with a refusal. Anything else in an error is dropped. */
const DETAILS = ["problems", "checks", "reasons", "missing", "state", "side", "reason", "issues", "version", "triesLeft", "until", "dealId"] as const;

export function problem(error: { readonly code: string } & Readonly<Record<string, unknown>>): Problem {
  const [status, title] = STATUS[error.code] ?? (STATUS["INTERNAL"] as readonly [number, string]);
  const code = error.code in STATUS ? error.code : "INTERNAL";
  const details: Record<string, Json> = {};
  if (code !== "INTERNAL") for (const name of DETAILS) if (error[name] !== undefined) details[name] = error[name] as Json;
  return { status, body: { type: `urn:escrow:problem:${code.toLowerCase()}`, title, status, code, ...details } };
}

/** Thrown inside a request to stop it with a problem response. */
export class Refusal extends Error {
  readonly error: { readonly code: string } & Readonly<Record<string, unknown>>;

  constructor(code: string, details: Readonly<Record<string, unknown>> = {}) {
    super(code);
    this.error = { ...details, code };
  }
}
