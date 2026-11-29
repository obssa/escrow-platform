import { err, isZero, type Money, ok, type Result, subtract } from "@escrow/domain";
import { accounts } from "./accounts.js";
import { credit, debit, type Entry, entryProblems, type Posting } from "./entry.js";

/**
 * The entry for each business event. See the table in docs/03-domain-and-money.md, section 2.2.
 *
 * Each function only builds the entry. Nothing is written until it is passed to `post`.
 * The idempotency key comes from the id of the event itself, so the same event can never be written twice.
 * A collected payment has one key whether it funds a deal or is owed back, so it can never be counted both ways.
 */

export interface InvalidEntry {
  readonly code: "INVALID_ENTRY";
  readonly problems: readonly string[];
}

function build(idempotencyKey: string, event: string, reference: string, postings: readonly Posting[]): Result<Entry, InvalidEntry> {
  // A line of zero (for example no provider charge) is left out. Every other mistake is reported.
  const entry: Entry = { idempotencyKey, event, reference, postings: postings.filter((p) => !isZero(p.amount)) };
  const problems = entryProblems(entry);
  return problems.length > 0 ? err({ code: "INVALID_ENTRY", problems }) : ok(entry);
}

/**
 * A payment by the buyer was confirmed by the provider. The whole amount paid becomes held for the deal.
 * The provider keeps its charge, so less than that arrives; the difference is our expense.
 */
export function fundingConfirmed(p: {
  readonly paymentId: string;
  readonly holdingId: string;
  readonly provider: string;
  readonly paid: Money;
  readonly providerCharge: Money;
}): Result<Entry, InvalidEntry> {
  const arrived = subtract(p.paid, p.providerCharge);
  if (!arrived.ok) return err({ code: "INVALID_ENTRY", problems: ["the provider charge does not fit inside the payment"] });
  return build(`payment_collected:${p.paymentId}`, "funding_confirmed", p.holdingId, [
    debit(accounts.providerBalance(p.provider), arrived.value),
    debit(accounts.providerCharges, p.providerCharge),
    credit(accounts.dealHeld(p.holdingId), p.paid),
  ]);
}

/**
 * The held money is released: the seller is owed their part, and our fee and its VAT are earned.
 * The three parts must add up to the amount taken out of holding, which the fee breakdown (`quote`) guarantees.
 */
export function releaseDecided(p: {
  readonly holdingId: string;
  readonly held: Money;
  readonly sellerReceives: Money;
  readonly fee: Money;
  readonly vat: Money;
}): Result<Entry, InvalidEntry> {
  return build(`release:${p.holdingId}`, "release_decided", p.holdingId, [
    debit(accounts.dealHeld(p.holdingId), p.held),
    credit(accounts.sellerPayable(p.holdingId), p.sellerReceives),
    credit(accounts.feeRevenue, p.fee),
    credit(accounts.vatPayable, p.vat),
  ]);
}

interface PayoutStep {
  readonly holdingId: string;
  readonly payoutId: string;
  /** 1 for the first try, 2 for the first retry, and so on. */
  readonly attempt: number;
  readonly amount: Money;
}

/** A payout to the seller was handed to the provider. */
export function payoutSubmitted(p: PayoutStep): Result<Entry, InvalidEntry> {
  return build(`payout_submitted:${p.payoutId}:${p.attempt}`, "payout_submitted", p.holdingId, [
    debit(accounts.sellerPayable(p.holdingId), p.amount),
    credit(accounts.payoutInTransit(p.payoutId), p.amount),
  ]);
}

/** The provider reported that the payout did not go through. The money is owed to the seller again. */
export function payoutFailed(p: PayoutStep): Result<Entry, InvalidEntry> {
  return build(`payout_failed:${p.payoutId}:${p.attempt}`, "payout_failed", p.holdingId, [
    debit(accounts.payoutInTransit(p.payoutId), p.amount),
    credit(accounts.sellerPayable(p.holdingId), p.amount),
  ]);
}

interface TransferConfirmed {
  readonly holdingId: string;
  readonly provider: string;
  readonly amount: Money;
  /** What the provider charged us for the transfer. Zero when it charges nothing. */
  readonly providerCharge: Money;
}

/** The provider confirmed the payout. The money has left the provider. */
export function payoutConfirmed(p: TransferConfirmed & { readonly payoutId: string }): Result<Entry, InvalidEntry> {
  return build(`payout_confirmed:${p.payoutId}`, "payout_confirmed", p.holdingId, [
    debit(accounts.payoutInTransit(p.payoutId), p.amount),
    credit(accounts.providerBalance(p.provider), p.amount),
    debit(accounts.providerCharges, p.providerCharge),
    credit(accounts.providerBalance(p.provider), p.providerCharge),
  ]);
}

interface RefundStep {
  readonly holdingId: string;
  readonly refundId: string;
  /** 1 for the first try, 2 for the first retry, and so on. */
  readonly attempt: number;
  readonly amount: Money;
}

/** A refund to the buyer was decided and handed to the provider. */
export function refundSubmitted(p: RefundStep): Result<Entry, InvalidEntry> {
  return build(`refund_submitted:${p.refundId}:${p.attempt}`, "refund_submitted", p.holdingId, [
    debit(accounts.dealHeld(p.holdingId), p.amount),
    credit(accounts.refundInTransit(p.refundId), p.amount),
  ]);
}

/** The provider reported that the refund did not go through. The money is held for the deal again. */
export function refundFailed(p: RefundStep): Result<Entry, InvalidEntry> {
  return build(`refund_failed:${p.refundId}:${p.attempt}`, "refund_failed", p.holdingId, [
    debit(accounts.refundInTransit(p.refundId), p.amount),
    credit(accounts.dealHeld(p.holdingId), p.amount),
  ]);
}

/** The provider confirmed the refund. The money has left the provider. */
export function refundConfirmed(p: TransferConfirmed & { readonly refundId: string }): Result<Entry, InvalidEntry> {
  return build(`refund_confirmed:${p.refundId}`, "refund_confirmed", p.holdingId, [
    debit(accounts.refundInTransit(p.refundId), p.amount),
    credit(accounts.providerBalance(p.provider), p.amount),
    debit(accounts.providerCharges, p.providerCharge),
    credit(accounts.providerBalance(p.provider), p.providerCharge),
  ]);
}

/**
 * Part of a refund kept to cover the provider's charge, when the rule set makes the buyer bear it
 * (`refundAmounts` in the domain). The kept amount leaves holding and repays our expense. Written
 * with the refund, so the holding reaches zero once the rest has been refunded.
 */
export function refundChargeKept(p: { readonly holdingId: string; readonly refundId: string; readonly amount: Money }): Result<Entry, InvalidEntry> {
  return build(`refund_charge_kept:${p.refundId}`, "refund_charge_kept", p.holdingId, [
    debit(accounts.dealHeld(p.holdingId), p.amount),
    credit(accounts.providerCharges, p.amount),
  ]);
}

/** We moved our own money to the provider to cover its charges. */
export function bufferToppedUp(p: { readonly transferId: string; readonly provider: string; readonly amount: Money }): Result<Entry, InvalidEntry> {
  return build(`buffer_top_up:${p.transferId}`, "buffer_topped_up", "", [
    debit(accounts.providerBalance(p.provider), p.amount),
    credit(accounts.operatingBuffer(p.provider), p.amount),
  ]);
}

/**
 * A customer payment was collected but cannot be used for its deal: the amount was wrong, or the
 * deal was no longer waiting for money. Everything paid is owed back to the customer, in an account of
 * its own for this payment; the provider's charge is our expense.
 */
export function unmatchedPayment(p: {
  readonly paymentId: string;
  readonly provider: string;
  readonly paid: Money;
  readonly providerCharge: Money;
}): Result<Entry, InvalidEntry> {
  const arrived = subtract(p.paid, p.providerCharge);
  if (!arrived.ok) return err({ code: "INVALID_ENTRY", problems: ["the provider charge does not fit inside the payment"] });
  return build(`payment_collected:${p.paymentId}`, "unmatched_payment", p.paymentId, [
    debit(accounts.providerBalance(p.provider), arrived.value),
    debit(accounts.providerCharges, p.providerCharge),
    credit(accounts.owedBack(p.paymentId), p.paid),
  ]);
}

/**
 * Both sides agreed to cancel a paid deal: the money held for it is owed back to the payment that funded it, and is
 * then returned by the same steps as any money owed back (`returnSubmitted` and the rest). One per holding.
 */
export function heldOwedBack(p: { readonly holdingId: string; readonly paymentId: string; readonly amount: Money }): Result<Entry, InvalidEntry> {
  return build(`held_owed_back:${p.holdingId}`, "held_owed_back", p.holdingId, [
    debit(accounts.dealHeld(p.holdingId), p.amount),
    credit(accounts.owedBack(p.paymentId), p.amount),
  ]);
}

interface ReturnStep {
  /** The payment the money is given back to. */
  readonly paymentId: string;
  readonly refundId: string;
  /** 1 for the first try, 2 for the first retry, and so on. */
  readonly attempt: number;
  readonly amount: Money;
}

/**
 * Money owed back from an unmatched payment is handed to the provider to return to the payer.
 * It shares the refund keys, so one refund can never be both a refund and a return.
 */
export function returnSubmitted(p: ReturnStep): Result<Entry, InvalidEntry> {
  return build(`refund_submitted:${p.refundId}:${p.attempt}`, "return_submitted", p.paymentId, [
    debit(accounts.owedBack(p.paymentId), p.amount),
    credit(accounts.refundInTransit(p.refundId), p.amount),
  ]);
}

/** The provider reported that the return did not go through. The money is owed back again. */
export function returnFailed(p: ReturnStep): Result<Entry, InvalidEntry> {
  return build(`refund_failed:${p.refundId}:${p.attempt}`, "return_failed", p.paymentId, [
    debit(accounts.refundInTransit(p.refundId), p.amount),
    credit(accounts.owedBack(p.paymentId), p.amount),
  ]);
}

/** The provider confirmed the return. The money has left the provider. */
export function returnConfirmed(
  p: Omit<TransferConfirmed, "holdingId"> & { readonly paymentId: string; readonly refundId: string },
): Result<Entry, InvalidEntry> {
  return build(`refund_confirmed:${p.refundId}`, "return_confirmed", p.paymentId, [
    debit(accounts.refundInTransit(p.refundId), p.amount),
    credit(accounts.providerBalance(p.provider), p.amount),
    debit(accounts.providerCharges, p.providerCharge),
    credit(accounts.providerBalance(p.provider), p.providerCharge),
  ]);
}

/** Money arrived at the provider that does not match any deal. It is owed back to whoever sent it. */
export function unmatchedReceipt(p: { readonly receiptId: string; readonly provider: string; readonly amount: Money }): Result<Entry, InvalidEntry> {
  return build(`unmatched_receipt:${p.receiptId}`, "unmatched_receipt", "", [
    debit(accounts.providerBalance(p.provider), p.amount),
    credit(accounts.unallocatedReceipts, p.amount),
  ]);
}
