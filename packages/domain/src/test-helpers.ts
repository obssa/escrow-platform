import type { Money } from "./money.js";
import { PLACEHOLDER_RULE_SET, type RuleSet } from "./rules.js";

/** Shared by the test files only. Not exported from the package. */

export type Mutable<T> = T extends bigint | number | string | boolean | null | undefined ? T : { -readonly [K in keyof T]: Mutable<T[K]> };

/** A copy of the placeholder rule set with some values changed. */
export function variant(change: (draft: Mutable<RuleSet>) => void): RuleSet {
  const draft = structuredClone(PLACEHOLDER_RULE_SET) as Mutable<RuleSet>;
  change(draft);
  return draft;
}

export const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });
export const birr = (amount: bigint): Money => santim(amount * 100n);
