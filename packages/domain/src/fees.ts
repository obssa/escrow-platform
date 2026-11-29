import type { Side } from "./agreement.js";
import { add, isZero, type Money, subtract, takeBasisPoints, zero } from "./money.js";
import { err, ok, type Result, unwrap } from "./result.js";
import type { FeePayer, FeeRules, RuleSet } from "./rules.js";

/**
 * Fees, VAT and the money breakdown both sides see before they accept. See docs/03, section 5.1.
 *
 * Every function here expects a sound rule set (one with no `ruleSetProblems`). The functions that
 * hand out rule sets, `ruleSetAt` and `ruleSetVersion`, never return an unsound one. Given an unsound
 * rule set these functions throw rather than produce a wrong amount.
 */

/**
 * Our fee on a price, before VAT.
 *
 * The table is graduated: each band's rate applies only to the part of the price inside that band,
 * each part is rounded half up to the santim, and the parts are added. A larger price therefore
 * never has a smaller fee. The minimum and maximum are applied last.
 */
export function feeOn(fees: FeeRules, price: Money): Money {
  const of = (amount: bigint): Money => ({ amount, currency: price.currency });
  let fee = zero(price.currency);
  let lower = 0n;
  for (const band of fees.bands) {
    const upper = band.upTo === null || band.upTo > price.amount ? price.amount : band.upTo;
    const part = unwrap(subtract(of(upper), of(lower)));
    fee = unwrap(add(fee, unwrap(takeBasisPoints(part, band.basisPoints))));
    lower = upper;
  }
  if (fee.amount < fees.minimum) fee = of(fees.minimum);
  if (fees.maximum !== null && fee.amount > fees.maximum) fee = of(fees.maximum);
  return fee;
}

/** VAT on a fee, rounded half up to the santim. */
export function vatOn(fees: FeeRules, fee: Money): Money {
  return unwrap(takeBasisPoints(fee, fees.vatBasisPoints));
}

/** What one side is charged: its share of the fee, and the VAT on that share. */
export interface PartyCharge {
  readonly fee: Money;
  readonly vat: Money;
  readonly total: Money;
}

/** The money part of the terms. Shown to both sides before they accept and fixed once they do. */
export interface Quote {
  readonly ruleSetVersion: number;
  readonly feePayer: FeePayer;
  readonly price: Money;
  /** Our whole fee, before VAT. */
  readonly fee: Money;
  /** All VAT on the fee. */
  readonly vat: Money;
  readonly buyer: PartyCharge;
  readonly seller: PartyCharge;
  /** Price plus the buyer's charge. This is the amount held. */
  readonly buyerPays: Money;
  /** Price minus the seller's charge. This is the amount paid out on release. */
  readonly sellerReceives: Money;
}

export type QuoteError =
  | { readonly code: "CURRENCY_MISMATCH" }
  | { readonly code: "ZERO_PRICE" }
  | { readonly code: "FEE_EXCEEDS_PRICE" }
  | { readonly code: "AMOUNT_TOO_LARGE" };

function charge(fees: FeeRules, fee: Money): Result<PartyCharge, QuoteError> {
  const vat = vatOn(fees, fee);
  const total = add(fee, vat);
  if (!total.ok) return err({ code: "AMOUNT_TOO_LARGE" });
  return ok({ fee, vat, total: total.value });
}

/** Each side's share of the fee. When shared, an odd santim goes to the side the rule set names. */
function shares(fee: Money, feePayer: FeePayer, oddSantimTo: Side): { readonly buyer: Money; readonly seller: Money } {
  const nothing = zero(fee.currency);
  if (feePayer === "buyer") return { buyer: fee, seller: nothing };
  if (feePayer === "seller") return { buyer: nothing, seller: fee };
  const larger = unwrap(takeBasisPoints(fee, 5_000n)); // half, rounded up
  const smaller = unwrap(subtract(fee, larger));
  return oddSantimTo === "buyer" ? { buyer: larger, seller: smaller } : { buyer: smaller, seller: larger };
}

/**
 * The full money breakdown for a price.
 *
 * VAT is worked out on each side's own share of the fee, so each side's receipt is correct by itself.
 * Always true of the result: buyerPays = sellerReceives + fee + vat.
 */
export function quote(rules: RuleSet, price: Money, feePayer: FeePayer): Result<Quote, QuoteError> {
  if (price.currency !== rules.currency) return err({ code: "CURRENCY_MISMATCH" });
  if (isZero(price)) return err({ code: "ZERO_PRICE" });

  const fee = feeOn(rules.fees, price);
  const share = shares(fee, feePayer, rules.fees.oddSantimTo);
  const buyer = charge(rules.fees, share.buyer);
  if (!buyer.ok) return buyer;
  const seller = charge(rules.fees, share.seller);
  if (!seller.ok) return seller;

  const sellerReceives = subtract(price, seller.value.total);
  if (!sellerReceives.ok || isZero(sellerReceives.value)) return err({ code: "FEE_EXCEEDS_PRICE" });
  const buyerPays = add(price, buyer.value.total);
  if (!buyerPays.ok) return err({ code: "AMOUNT_TOO_LARGE" });

  return ok({
    ruleSetVersion: rules.version,
    feePayer,
    price,
    fee,
    vat: unwrap(add(buyer.value.vat, seller.value.vat)),
    buyer: buyer.value,
    seller: seller.value,
    buyerPays: buyerPays.value,
    sellerReceives: sellerReceives.value,
  });
}

export interface RefundAmounts {
  /** Sent back to the buyer. */
  readonly toBuyer: Money;
  /** Kept to cover the payment provider's charge. Zero when the platform bears it. */
  readonly kept: Money;
}

/**
 * How a held amount is refunded. The provider does not return its own charge on a refund,
 * and the rule set says who bears it. Always true of the result: toBuyer + kept = held.
 */
export function refundAmounts(rules: RuleSet, held: Money, providerCharge: Money): Result<RefundAmounts, { readonly code: "CURRENCY_MISMATCH" }> {
  if (held.currency !== rules.currency || providerCharge.currency !== rules.currency) return err({ code: "CURRENCY_MISMATCH" });
  if (rules.refund.providerChargeBorneBy === "platform") return ok({ toBuyer: held, kept: zero(held.currency) });
  const kept = providerCharge.amount > held.amount ? held : providerCharge;
  return ok({ toBuyer: unwrap(subtract(held, kept)), kept });
}
