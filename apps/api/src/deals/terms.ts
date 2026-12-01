import {
  CATEGORIES,
  type Category,
  FEE_PAYERS,
  type FeePayer,
  fromJson,
  inspectionHoursAllowed,
  type Money,
  type MoneyJson,
  type Result,
  type RuleSet,
  type TermsCheckCode,
} from "@escrow/domain";
import { type Json, requestHash } from "../platform/idempotency.js";

/**
 * The structured terms of a deal. See docs/08-agreement-and-terms.md, section 2.
 *
 * Terms are data with a few labelled text fields, not free text. Both sides are shown text
 * generated from this data, and both accept the fingerprint of exactly this document.
 */

export const DELIVERY_METHODS = ["in_person_code", "shipped", "digital"] as const;
export type DeliveryMethod = (typeof DELIVERY_METHODS)[number];

export const RETURN_RULES = ["return_for_refund", "no_returns"] as const;
export type ReturnRule = (typeof RETURN_RULES)[number];

export interface Terms {
  readonly category: Category;
  readonly item: {
    /** Exactly what is sold: model, size, colour. */
    readonly title: string;
    readonly condition: string;
    /** Accessories and documents that come with it. May be empty. */
    readonly included: string;
  };
  readonly price: MoneyJson;
  readonly feePayer: FeePayer;
  readonly delivery: {
    readonly method: DeliveryMethod;
    /** The instant by which the seller must deliver. */
    readonly deadline: number;
  };
  /** How long the buyer has to check the item after delivery. */
  readonly inspectionHours: number;
  /** Short statements the buyer will check: "The item is acceptable when all of these are true". */
  readonly acceptancePoints: readonly string[];
  readonly returnRule: ReturnRule;
}

export const LIMITS = { title: 120, condition: 60, included: 300, point: 140, minPoints: 1, maxPoints: 12 } as const;

const within = (text: string, max: number): boolean => text.trim().length >= 1 && text.length <= max;

/**
 * A mistake in a set of terms, as a code a client can word in any language (docs/05, section 6), with the numbers its
 * words need. The English `text` stays for clients that show it as it is.
 */
export type TermsCheck = { readonly code: TermsCheckCode; readonly text: string; readonly min?: number; readonly max?: number };

/** Mistakes in a set of terms, as codes. An empty list means they may be proposed. */
export function termsChecks(terms: Terms, rules: RuleSet, now: number): TermsCheck[] {
  const found: TermsCheck[] = [];
  const add = (code: TermsCheckCode, text: string, numbers: { readonly min?: number; readonly max?: number } = {}) => found.push({ code, text, ...numbers });
  if (!(CATEGORIES as readonly string[]).includes(terms.category)) add("CATEGORY_UNKNOWN", "category is not known");
  if (!within(terms.item.title, LIMITS.title)) add("TITLE_LENGTH", "item title must be 1 to 120 characters", { min: 1, max: LIMITS.title });
  if (!within(terms.item.condition, LIMITS.condition)) add("CONDITION_LENGTH", "item condition must be 1 to 60 characters", { min: 1, max: LIMITS.condition });
  if (terms.item.included.length > LIMITS.included) add("INCLUDED_LENGTH", "included items must be at most 300 characters", { max: LIMITS.included });
  if (!price(terms).ok) add("PRICE_INVALID", "price is not a valid amount");
  if (!(FEE_PAYERS as readonly string[]).includes(terms.feePayer)) add("FEE_PAYER_UNKNOWN", "fee payer is not known");
  if (!(DELIVERY_METHODS as readonly string[]).includes(terms.delivery.method)) add("DELIVERY_METHOD_UNKNOWN", "delivery method is not known");
  if (!Number.isSafeInteger(terms.delivery.deadline) || terms.delivery.deadline <= now) add("DEADLINE_PAST", "delivery deadline must be in the future");
  if (!inspectionHoursAllowed(rules, terms.inspectionHours)) {
    const { minHours, maxHours } = rules.timers.inspection;
    add("CHECKING_TIME", `checking time must be ${minHours} to ${maxHours} whole hours`, { min: minHours, max: maxHours });
  }
  if (terms.acceptancePoints.length < LIMITS.minPoints || terms.acceptancePoints.length > LIMITS.maxPoints)
    add("POINTS_COUNT", "there must be 1 to 12 acceptance points", { min: LIMITS.minPoints, max: LIMITS.maxPoints });
  if (terms.acceptancePoints.some((point) => !within(point, LIMITS.point)))
    add("POINT_LENGTH", "each acceptance point must be 1 to 140 characters", { min: 1, max: LIMITS.point });
  if (new Set(terms.acceptancePoints.map((point) => point.trim().toLowerCase())).size !== terms.acceptancePoints.length) {
    add("POINTS_REPEAT", "acceptance points must not repeat");
  }
  if (!(RETURN_RULES as readonly string[]).includes(terms.returnRule)) add("RETURN_RULE_UNKNOWN", "return rule is not known");
  return found;
}

/** Mistakes in a set of terms, in English. An empty list means they may be proposed. */
export function termsProblems(terms: Terms, rules: RuleSet, now: number): string[] {
  return termsChecks(terms, rules, now).map((check) => check.text);
}

/** The price as an amount. */
export function price(terms: Terms): Result<Money, unknown> {
  return fromJson(terms.price);
}

/** The terms with their fields in a fixed order and nothing extra, ready to be stored and fingerprinted. */
export function canonicalTerms(terms: Terms): Json {
  return {
    category: terms.category,
    item: { title: terms.item.title, condition: terms.item.condition, included: terms.item.included },
    price: { amount: terms.price.amount, currency: terms.price.currency },
    feePayer: terms.feePayer,
    delivery: { method: terms.delivery.method, deadline: terms.delivery.deadline },
    inspectionHours: terms.inspectionHours,
    acceptancePoints: [...terms.acceptancePoints],
    returnRule: terms.returnRule,
  };
}

/** SHA-256 of the canonical terms. Two documents have the same fingerprint only when every term is the same. */
export function fingerprint(terms: Terms): string {
  return requestHash(canonicalTerms(terms));
}
