import { err, ok, type Result } from "./result.js";

/**
 * Money.
 *
 * Every amount in the system is a whole number of santim (1/100 birr) held in a bigint.
 * There is no floating point anywhere. An amount is never negative: owing is modelled by
 * who holds the money in the ledger, not by a minus sign.
 *
 * This module is the only place where amounts are added, subtracted, split or rounded.
 */

export const CURRENCIES = ["ETB"] as const;
export type Currency = (typeof CURRENCIES)[number];

/** Santim per birr. */
export const MINOR_PER_MAJOR = 100n;

/** 100% expressed in basis points. */
export const BASIS_POINTS = 10_000n;

/** Largest amount accepted from outside input: 1 trillion birr. A guard against nonsense, not a business limit. */
export const MAX_AMOUNT = 100_000_000_000_000n;

export interface Money {
  /** Whole santim, zero or more. */
  readonly amount: bigint;
  readonly currency: Currency;
}

export type MoneyError =
  | { readonly code: "NEGATIVE_AMOUNT" }
  | { readonly code: "AMOUNT_TOO_LARGE" }
  | { readonly code: "UNKNOWN_CURRENCY"; readonly currency: string }
  | { readonly code: "CURRENCY_MISMATCH" }
  | { readonly code: "INSUFFICIENT" }
  | { readonly code: "INVALID_WEIGHTS" }
  | { readonly code: "INVALID_RATE" }
  | { readonly code: "INVALID_FORMAT"; readonly input: string };

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && (CURRENCIES as readonly string[]).includes(value);
}

/** Creates an amount from whole santim. */
export function money(amount: bigint, currency: Currency = "ETB"): Result<Money, MoneyError> {
  if (!isCurrency(currency)) return err({ code: "UNKNOWN_CURRENCY", currency: String(currency) });
  if (amount < 0n) return err({ code: "NEGATIVE_AMOUNT" });
  if (amount > MAX_AMOUNT) return err({ code: "AMOUNT_TOO_LARGE" });
  return ok({ amount, currency });
}

export function zero(currency: Currency = "ETB"): Money {
  return { amount: 0n, currency };
}

export function isZero(m: Money): boolean {
  return m.amount === 0n;
}

export function add(a: Money, b: Money): Result<Money, MoneyError> {
  if (a.currency !== b.currency) return err({ code: "CURRENCY_MISMATCH" });
  return money(a.amount + b.amount, a.currency);
}

/** a minus b. Fails rather than going below zero. */
export function subtract(a: Money, b: Money): Result<Money, MoneyError> {
  if (a.currency !== b.currency) return err({ code: "CURRENCY_MISMATCH" });
  if (b.amount > a.amount) return err({ code: "INSUFFICIENT" });
  return ok({ amount: a.amount - b.amount, currency: a.currency });
}

/** -1 when a is smaller, 0 when equal, 1 when a is larger. */
export function compare(a: Money, b: Money): Result<-1 | 0 | 1, MoneyError> {
  if (a.currency !== b.currency) return err({ code: "CURRENCY_MISMATCH" });
  if (a.amount === b.amount) return ok(0);
  return ok(a.amount < b.amount ? -1 : 1);
}

export function sum(items: readonly Money[], currency: Currency = "ETB"): Result<Money, MoneyError> {
  let total = 0n;
  for (const item of items) {
    if (item.currency !== currency) return err({ code: "CURRENCY_MISMATCH" });
    total += item.amount;
  }
  return money(total, currency);
}

/**
 * Splits an amount by weights so that the parts always add up to the whole.
 *
 * Largest-remainder method: each part gets its exact share rounded down, then the santim left
 * over go one each to the parts that lost the most by rounding. Ties go to the earlier part,
 * so the result depends only on the inputs. A part with weight zero always gets zero.
 */
export function allocate(total: Money, weights: readonly bigint[]): Result<Money[], MoneyError> {
  if (weights.length === 0 || weights.some((w) => w < 0n)) return err({ code: "INVALID_WEIGHTS" });
  const weightSum = weights.reduce((acc, w) => acc + w, 0n);
  if (weightSum === 0n) return err({ code: "INVALID_WEIGHTS" });

  const shares = weights.map((weight, index) => {
    const product = total.amount * weight;
    return { index, base: product / weightSum, remainder: product % weightSum };
  });

  let leftover = total.amount - shares.reduce((acc, s) => acc + s.base, 0n);
  const byLoss = [...shares].sort((a, b) => {
    if (a.remainder === b.remainder) return a.index - b.index;
    return a.remainder > b.remainder ? -1 : 1;
  });
  const getsExtra = new Set<number>();
  for (const share of byLoss) {
    if (leftover === 0n) break;
    getsExtra.add(share.index);
    leftover -= 1n;
  }

  return ok(shares.map((s) => ({ amount: s.base + (getsExtra.has(s.index) ? 1n : 0n), currency: total.currency })));
}

/**
 * A share of an amount given in basis points (1 bp = 0.01%), rounded half up to the santim.
 * Used for fees and VAT. The rate must be between 0 and 100%.
 */
export function takeBasisPoints(m: Money, basisPoints: bigint): Result<Money, MoneyError> {
  if (basisPoints < 0n || basisPoints > BASIS_POINTS) return err({ code: "INVALID_RATE" });
  const amount = (m.amount * basisPoints + BASIS_POINTS / 2n) / BASIS_POINTS;
  return ok({ amount, currency: m.currency });
}

const DECIMAL = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

/**
 * Reads a birr amount typed by a person, such as "58000", "58,000" or "58,000.50".
 * Strict on purpose: no signs, no spaces inside, at most two decimals, commas only as thousands separators.
 */
export function parseDecimal(input: string, currency: Currency = "ETB"): Result<Money, MoneyError> {
  const text = input.trim();
  if (text.length > 24 || !DECIMAL.test(text)) return err({ code: "INVALID_FORMAT", input });
  const plain = text.replaceAll(",", "");
  const dot = plain.indexOf(".");
  const whole = dot < 0 ? plain : plain.slice(0, dot);
  const fraction = dot < 0 ? "" : plain.slice(dot + 1);
  const amount = BigInt(whole) * MINOR_PER_MAJOR + BigInt(fraction.padEnd(2, "0"));
  return money(amount, currency);
}

/** "ETB 58,000.00". For display and receipts. */
export function formatMoney(m: Money): string {
  const whole = (m.amount / MINOR_PER_MAJOR).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (m.amount % MINOR_PER_MAJOR).toString().padStart(2, "0");
  return `${m.currency} ${whole}.${fraction}`;
}

/** The shape used in JSON and in the API: the amount travels as a string because JSON has no bigint. */
export interface MoneyJson {
  readonly amount: string;
  readonly currency: string;
}

export function toJson(m: Money): MoneyJson {
  return { amount: m.amount.toString(), currency: m.currency };
}

export function fromJson(value: unknown): Result<Money, MoneyError> {
  if (typeof value !== "object" || value === null) return err({ code: "INVALID_FORMAT", input: String(value) });
  const { amount, currency } = value as { amount?: unknown; currency?: unknown };
  if (typeof amount !== "string" || !/^\d{1,18}$/.test(amount)) return err({ code: "INVALID_FORMAT", input: String(amount) });
  if (!isCurrency(currency)) return err({ code: "UNKNOWN_CURRENCY", currency: String(currency) });
  return money(BigInt(amount), currency);
}
