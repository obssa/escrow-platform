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

/** Mistakes in a set of terms. An empty list means they may be proposed. */
export function termsProblems(terms: Terms, rules: RuleSet, now: number): string[] {
  const found: string[] = [];
  if (!(CATEGORIES as readonly string[]).includes(terms.category)) found.push("category is not known");
  if (!within(terms.item.title, LIMITS.title)) found.push("item title must be 1 to 120 characters");
  if (!within(terms.item.condition, LIMITS.condition)) found.push("item condition must be 1 to 60 characters");
  if (terms.item.included.length > LIMITS.included) found.push("included items must be at most 300 characters");
  if (!price(terms).ok) found.push("price is not a valid amount");
  if (!(FEE_PAYERS as readonly string[]).includes(terms.feePayer)) found.push("fee payer is not known");
  if (!(DELIVERY_METHODS as readonly string[]).includes(terms.delivery.method)) found.push("delivery method is not known");
  if (!Number.isSafeInteger(terms.delivery.deadline) || terms.delivery.deadline <= now) found.push("delivery deadline must be in the future");
  if (!inspectionHoursAllowed(rules, terms.inspectionHours)) {
    found.push(`checking time must be ${rules.timers.inspection.minHours} to ${rules.timers.inspection.maxHours} whole hours`);
  }
  if (terms.acceptancePoints.length < LIMITS.minPoints || terms.acceptancePoints.length > LIMITS.maxPoints)
    found.push("there must be 1 to 12 acceptance points");
  if (terms.acceptancePoints.some((point) => !within(point, LIMITS.point))) found.push("each acceptance point must be 1 to 140 characters");
  if (new Set(terms.acceptancePoints.map((point) => point.trim().toLowerCase())).size !== terms.acceptancePoints.length) {
    found.push("acceptance points must not repeat");
  }
  if (!(RETURN_RULES as readonly string[]).includes(terms.returnRule)) found.push("return rule is not known");
  return found;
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
