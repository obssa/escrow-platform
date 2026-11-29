import type { Money } from "@escrow/domain";
import type { CallbackError, Headers, PaymentProvider, ProviderError, TransferStatus, VerifiedCallback } from "./provider.js";

/**
 * The rules for believing a payment provider. See docs/02-architecture.md, section 7.
 *
 * 1. A callback is only a hint. Its signature must be valid, and even then nothing is read from
 *    it except which reference to look at.
 * 2. What happened is always read from the provider itself with a verify call.
 * 3. What the provider says must match what we asked for: the same reference, currency and amount.
 *    Anything else is a mismatch and goes to a person; it never becomes "funded" or "paid".
 * 4. When the provider cannot be reached the answer is "try again", never a guess.
 *
 * The same check is used when a callback arrives and when the scheduled poll looks for
 * payments whose callback never came.
 */

export interface Expected {
  /** Our reference for the payment, payout or refund. */
  readonly reference: string;
  readonly amount: Money;
}

export type CollectionOutcome =
  /** The customer paid exactly what was asked. This is the only outcome that may mark a holding as funded. */
  | { readonly outcome: "funded"; readonly paid: Money; readonly providerCharge: Money; readonly providerReference: string }
  | { readonly outcome: "not_yet" }
  | { readonly outcome: "failed"; readonly state: "failed" | "expired" }
  /** Money arrived but not what was asked for. A person decides; meanwhile it is recorded as an unmatched receipt. */
  | { readonly outcome: "mismatch"; readonly reason: "AMOUNT" | "CURRENCY" | "REFERENCE"; readonly paid: Money; readonly providerCharge: Money }
  /** The provider reports a success that cannot be right: nothing paid, or a charge larger than the payment. Nothing is recorded; a person looks. */
  | { readonly outcome: "invalid"; readonly reason: "NOTHING_PAID" | "CHARGE_EXCEEDS_PAYMENT" }
  | { readonly outcome: "retry"; readonly error: ProviderError };

/** Asks the provider about one payment and decides what it means. */
export async function confirmCollection(provider: PaymentProvider, expected: Expected): Promise<CollectionOutcome> {
  const verified = await provider.verifyCollection(expected.reference);
  if (!verified.ok) return { outcome: "retry", error: verified.error };
  const status = verified.value;

  if (status.state === "pending") return { outcome: "not_yet" };
  if (status.state === "failed" || status.state === "expired") return { outcome: "failed", state: status.state };

  const mismatch = (reason: "AMOUNT" | "CURRENCY" | "REFERENCE"): CollectionOutcome => ({
    outcome: "mismatch",
    reason,
    paid: status.paid,
    providerCharge: status.charge,
  });
  if (status.reference !== expected.reference) return mismatch("REFERENCE");
  if (status.paid.currency !== expected.amount.currency) return mismatch("CURRENCY");
  if (status.paid.amount <= 0n) return { outcome: "invalid", reason: "NOTHING_PAID" };
  if (status.charge.amount < 0n || status.charge.currency !== status.paid.currency || status.charge.amount > status.paid.amount) {
    return { outcome: "invalid", reason: "CHARGE_EXCEEDS_PAYMENT" };
  }
  if (status.paid.amount !== expected.amount.amount) return mismatch("AMOUNT");
  return { outcome: "funded", paid: status.paid, providerCharge: status.charge, providerReference: status.providerReference };
}

export type TransferOutcome =
  /** The money left the provider. This is the only outcome that may mark a payout or refund as confirmed. */
  | { readonly outcome: "confirmed"; readonly amount: Money; readonly providerCharge: Money; readonly providerReference: string }
  | { readonly outcome: "not_yet" }
  | { readonly outcome: "failed"; readonly reason: string }
  /** CHARGE: the provider reports a charge below zero or in another currency, which cannot be right. */
  | { readonly outcome: "mismatch"; readonly reason: "AMOUNT" | "CURRENCY" | "REFERENCE" | "CHARGE" }
  | { readonly outcome: "retry"; readonly error: ProviderError };

/** Asks the provider about one payout or refund and decides what it means. */
export async function confirmTransfer(provider: PaymentProvider, kind: "transfer" | "refund", expected: Expected): Promise<TransferOutcome> {
  const verified = kind === "transfer" ? await provider.verifyTransfer(expected.reference) : await provider.verifyRefund(expected.reference);
  if (!verified.ok) return { outcome: "retry", error: verified.error };
  const status: TransferStatus = verified.value;

  if (status.reference !== expected.reference) return { outcome: "mismatch", reason: "REFERENCE" };
  if (status.amount.currency !== expected.amount.currency) return { outcome: "mismatch", reason: "CURRENCY" };
  if (status.amount.amount !== expected.amount.amount) return { outcome: "mismatch", reason: "AMOUNT" };
  // Refused before it can reach the ledger, where it would stop the entry and leave the transfer stuck.
  if (status.charge.currency !== expected.amount.currency || status.charge.amount < 0n) return { outcome: "mismatch", reason: "CHARGE" };

  if (status.state === "pending") return { outcome: "not_yet" };
  if (status.state === "failed") return { outcome: "failed", reason: status.failureReason ?? "no reason given" };
  return { outcome: "confirmed", amount: status.amount, providerCharge: status.charge, providerReference: status.providerReference };
}

export type CallbackOutcome =
  /** Forged or unreadable. Logged and dropped; it tells us nothing. */
  | { readonly outcome: "rejected"; readonly error: CallbackError }
  /** Genuine. The caller now looks up what it expects for this reference and calls the matching confirm function. */
  | { readonly outcome: "accepted"; readonly callback: VerifiedCallback };

/** Checks a callback's signature on the raw bytes. A genuine callback still proves nothing about amounts. */
export function receiveCallback(provider: PaymentProvider, rawBody: Uint8Array, headers: Headers): CallbackOutcome {
  const parsed = provider.parseCallback(rawBody, headers);
  return parsed.ok ? { outcome: "accepted", callback: parsed.value } : { outcome: "rejected", error: parsed.error };
}
