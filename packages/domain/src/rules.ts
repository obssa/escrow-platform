import type { Side } from "./agreement.js";
import { feeOn, vatOn } from "./fees.js";
import { BASIS_POINTS, type Currency, isCurrency, MAX_AMOUNT } from "./money.js";
import { err, ok, type Result } from "./result.js";

/**
 * Rule sets. See docs/03-domain-and-money.md, section 5.
 *
 * Limits, fees and timers are data, not code. A rule set is one versioned table of them.
 * A deal records the version it was created under and keeps it for its whole life, so a
 * later change of fees or limits never changes a deal that both sides already accepted.
 *
 * All amounts are whole santim. All durations are whole hours. All instants are milliseconds
 * since 1 January 1970 UTC, passed in by the caller: this package never reads a clock.
 */

/** Verification levels, docs/03 section 6. */
export const LEVELS = ["L0", "L1", "L2", "B1", "B2"] as const;
export type Level = (typeof LEVELS)[number];

/** Deal categories. The same list as the terms templates in docs/08. */
export const CATEGORIES = ["phone_electronics", "vehicle", "service_stages", "bulk_supply", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export const FEE_PAYERS = ["buyer", "seller", "split"] as const;
export type FeePayer = (typeof FEE_PAYERS)[number];

/** One band of the fee table: this rate applies to the part of the price up to `upTo`. */
export interface FeeBand {
  /** Upper edge of the band in santim, or null for "everything above the previous band". */
  readonly upTo: bigint | null;
  readonly basisPoints: bigint;
}

export interface FeeRules {
  /** Graduated: each band's rate applies only to the part of the price inside that band. */
  readonly bands: readonly FeeBand[];
  readonly minimum: bigint;
  readonly maximum: bigint | null;
  /** VAT charged on top of our fee. */
  readonly vatBasisPoints: bigint;
  /** When the fee is shared and is an odd number of santim, this side pays the extra santim. */
  readonly oddSantimTo: Side;
}

export interface LevelLimits {
  /** Largest single deal. Zero means this level cannot move money at all. */
  readonly maxDeal: bigint;
  readonly daily: bigint;
  readonly monthly: bigint;
}

export interface LimitRules {
  readonly minDeal: bigint;
  readonly byLevel: Readonly<Record<Level, LevelLimits>>;
  /** A tighter ceiling for some categories, on top of the level limit. */
  readonly categoryMaxDeal: Readonly<Partial<Record<Category, bigint>>>;
}

export interface TimerRules {
  /** How long the other side has to accept a proposal. */
  readonly acceptanceHours: number;
  /** How long the buyer has to pay after both accepted. */
  readonly fundingHours: number;
  /**
   * After the time to pay has ended, how long a payment the provider still shows as in progress may take before
   * the deal expires anyway. A buyer who paid just in time must not lose the deal to a slow status. [Verify] how
   * long the provider's checkout stays open after its expiry time.
   */
  readonly paymentGraceMinutes: number;
  /** Bounds for the checking time the two sides may agree. */
  readonly inspection: { readonly minHours: number; readonly defaultHours: number; readonly maxHours: number };
  /** Whether money may be released by itself when the checking time ends with no dispute. */
  readonly autoRelease: Readonly<Record<Category, boolean>>;
  /** True: a correct handover code releases at once. False: it starts the checking time. */
  readonly handoverReleasesAtOnce: boolean;
}

export interface ReviewRules {
  /** A payout above this amount waits for a person's approval. */
  readonly payoutApprovalAbove: bigint;
  /** A payout above this amount waits `payoutDelayHours` before it is sent. */
  readonly payoutDelayAbove: bigint;
  readonly payoutDelayHours: number;
  /**
   * After the person to be paid trusts a new device or adds a passkey, no payout to them is sent for this many hours
   * (docs/04, threat 3: account takeover by SIM swap). How long is the owner's to sign off with the rule set.
   */
  readonly newDeviceHoldHours: number;
}

/** Hard ceilings for the whole platform while it is new. */
export interface LaunchCaps {
  readonly perDeal: bigint;
  readonly perDay: bigint;
}

export interface DisputeRules {
  readonly negotiationHours: number;
  readonly appealAllowed: boolean;
  readonly appealHours: number;
}

export interface RefundRules {
  /** Who bears the payment provider's charge when a deal is refunded. Whether "buyer" is lawful is a question for counsel. */
  readonly providerChargeBorneBy: "platform" | "buyer";
}

export interface SignOff {
  /** The staff member who approved this rule set for real money. */
  readonly by: string;
  readonly at: number;
}

export interface RuleSet {
  readonly version: number;
  readonly currency: Currency;
  /** The first instant at which new deals use this version. */
  readonly effectiveFrom: number;
  /** Null until an operator has approved it. An unapproved rule set can never be used with real money. */
  readonly signedOff: SignOff | null;
  readonly note: string;
  readonly fees: FeeRules;
  readonly limits: LimitRules;
  readonly timers: TimerRules;
  readonly review: ReviewRules;
  readonly launchCaps: LaunchCaps;
  readonly dispute: DisputeRules;
  readonly refund: RefundRules;
}

const birr = (amount: bigint): bigint => amount * 100n;

/**
 * Placeholder values so the system can run in test mode. Every number here is an illustration,
 * not a decided fee or a legal limit, and it is not signed off, so it cannot be used live.
 */
export const PLACEHOLDER_RULE_SET: RuleSet = {
  version: 1,
  currency: "ETB",
  effectiveFrom: 0,
  signedOff: null,
  note: "Placeholder values for test mode. Not decided fees or legal limits.",
  fees: {
    bands: [
      { upTo: birr(100_000n), basisPoints: 150n },
      { upTo: birr(1_000_000n), basisPoints: 100n },
      { upTo: null, basisPoints: 50n },
    ],
    minimum: birr(20n),
    maximum: birr(25_000n),
    vatBasisPoints: 1_500n,
    oddSantimTo: "buyer",
  },
  limits: {
    minDeal: birr(100n),
    byLevel: {
      L0: { maxDeal: 0n, daily: 0n, monthly: 0n },
      L1: { maxDeal: birr(100_000n), daily: birr(200_000n), monthly: birr(1_000_000n) },
      L2: { maxDeal: birr(1_000_000n), daily: birr(2_000_000n), monthly: birr(10_000_000n) },
      B1: { maxDeal: birr(2_000_000n), daily: birr(5_000_000n), monthly: birr(50_000_000n) },
      B2: { maxDeal: birr(20_000_000n), daily: birr(50_000_000n), monthly: birr(500_000_000n) },
    },
    categoryMaxDeal: {},
  },
  timers: {
    acceptanceHours: 72,
    fundingHours: 48,
    paymentGraceMinutes: 30,
    inspection: { minHours: 1, defaultHours: 48, maxHours: 168 },
    autoRelease: { phone_electronics: true, vehicle: false, service_stages: false, bulk_supply: true, other: true },
    handoverReleasesAtOnce: true,
  },
  review: {
    payoutApprovalAbove: birr(100_000n),
    payoutDelayAbove: birr(50_000n),
    payoutDelayHours: 24,
    newDeviceHoldHours: 24,
  },
  launchCaps: { perDeal: birr(200_000n), perDay: birr(2_000_000n) },
  dispute: { negotiationHours: 72, appealAllowed: true, appealHours: 48 },
  refund: { providerChargeBorneBy: "platform" },
};

const isAmount = (value: bigint): boolean => value >= 0n && value <= MAX_AMOUNT;
const isRate = (value: bigint): boolean => value >= 0n && value <= BASIS_POINTS;
const isHours = (value: number): boolean => Number.isInteger(value) && value > 0;
const isInstant = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** Mistakes in a rule set. An empty list means it is sound. A rule set with mistakes is never used. */
export function ruleSetProblems(rules: RuleSet): string[] {
  const found: string[] = [];
  const amount = (name: string, value: bigint) => {
    if (!isAmount(value)) found.push(`${name} is not a valid amount`);
  };
  const hours = (name: string, value: number) => {
    if (!isHours(value)) found.push(`${name} must be a whole number of hours above zero`);
  };

  if (!Number.isInteger(rules.version) || rules.version < 1) found.push("version must be a whole number from 1");
  if (!isCurrency(rules.currency)) found.push("currency is not known");
  if (!isInstant(rules.effectiveFrom)) found.push("effectiveFrom is not a valid instant");
  if (rules.signedOff !== null) {
    if (rules.signedOff.by.trim() === "") found.push("sign-off has no name");
    if (!isInstant(rules.signedOff.at)) found.push("sign-off has no valid time");
  }

  // Fees
  const { fees } = rules;
  if (fees.bands.length === 0) found.push("fee table has no bands");
  let previousEdge = 0n;
  fees.bands.forEach((band, index) => {
    const last = index === fees.bands.length - 1;
    if (!isRate(band.basisPoints)) found.push(`fee band ${index + 1} has a rate outside 0% to 100%`);
    if (last && band.upTo !== null) found.push("the last fee band must have no upper edge");
    if (!last && band.upTo === null) found.push(`fee band ${index + 1} has no upper edge but is not the last`);
    if (band.upTo !== null) {
      if (!isAmount(band.upTo) || band.upTo <= previousEdge) found.push(`fee band ${index + 1} does not start above the band before it`);
      previousEdge = band.upTo;
    }
  });
  amount("minimum fee", fees.minimum);
  if (fees.maximum !== null) {
    amount("maximum fee", fees.maximum);
    if (fees.maximum < fees.minimum) found.push("maximum fee is below the minimum fee");
  }
  if (!isRate(fees.vatBasisPoints)) found.push("VAT rate is outside 0% to 100%");

  // Limits
  const { limits } = rules;
  amount("smallest deal", limits.minDeal);
  if (limits.minDeal === 0n) found.push("smallest deal must be above zero");
  for (const level of LEVELS) {
    const l = limits.byLevel[level];
    amount(`${level} largest deal`, l.maxDeal);
    amount(`${level} daily limit`, l.daily);
    amount(`${level} monthly limit`, l.monthly);
    if (l.maxDeal > l.daily || l.daily > l.monthly) found.push(`${level} limits must rise from deal to day to month`);
  }
  const l0 = limits.byLevel.L0;
  if (l0.maxDeal !== 0n || l0.daily !== 0n || l0.monthly !== 0n) found.push("L0 must not be able to move money");
  for (const category of CATEGORIES) {
    const cap = limits.categoryMaxDeal[category];
    if (cap !== undefined && (!isAmount(cap) || cap < limits.minDeal)) found.push(`${category} ceiling is below the smallest deal`);
  }

  // Timers
  const { timers } = rules;
  hours("acceptance window", timers.acceptanceHours);
  hours("funding window", timers.fundingHours);
  if (!Number.isInteger(timers.paymentGraceMinutes) || timers.paymentGraceMinutes < 1 || timers.paymentGraceMinutes > 240) {
    found.push("payment grace must be a whole number of minutes from 1 to 240");
  }
  hours("shortest checking time", timers.inspection.minHours);
  hours("default checking time", timers.inspection.defaultHours);
  hours("longest checking time", timers.inspection.maxHours);
  if (timers.inspection.minHours > timers.inspection.defaultHours || timers.inspection.defaultHours > timers.inspection.maxHours) {
    found.push("checking time must rise from shortest to default to longest");
  }

  // Review thresholds and launch caps
  amount("payout approval threshold", rules.review.payoutApprovalAbove);
  amount("payout delay threshold", rules.review.payoutDelayAbove);
  hours("payout delay", rules.review.payoutDelayHours);
  hours("payout hold after a new device", rules.review.newDeviceHoldHours);
  amount("launch cap per deal", rules.launchCaps.perDeal);
  amount("launch cap per day", rules.launchCaps.perDay);
  if (rules.launchCaps.perDeal < limits.minDeal) found.push("launch cap per deal is below the smallest deal");
  if (rules.launchCaps.perDeal > rules.launchCaps.perDay) found.push("launch cap per deal is above the cap per day");

  // Disputes
  hours("negotiation time", rules.dispute.negotiationHours);
  hours("appeal time", rules.dispute.appealHours);

  // The smallest deal must still leave the seller something when the seller pays the whole fee.
  if (found.length === 0) {
    const fee = feeOn(fees, { amount: limits.minDeal, currency: rules.currency });
    const charge = fee.amount + vatOn(fees, fee).amount;
    if (charge >= limits.minDeal) found.push("fee and VAT on the smallest deal take the whole price");
  }
  return found;
}

/** Mistakes in the list of versions as a whole: each version once, and later versions start later. */
export function historyProblems(history: readonly RuleSet[]): string[] {
  const found: string[] = [];
  const sorted = [...history].sort((a, b) => a.version - b.version);
  let previous: RuleSet | undefined;
  for (const rules of sorted) {
    for (const problem of ruleSetProblems(rules)) found.push(`version ${rules.version}: ${problem}`);
    if (previous !== undefined) {
      if (previous.version === rules.version) found.push(`version ${rules.version} appears twice`);
      else if (rules.effectiveFrom <= previous.effectiveFrom) found.push(`version ${rules.version} does not start after version ${previous.version}`);
    }
    previous = rules;
  }
  return found;
}

/** Test mode may use placeholder rules. Live mode moves real money and needs a signed-off rule set. */
export type Mode = "test" | "live";

export type RuleSetError =
  | { readonly code: "NO_RULE_SET" }
  | { readonly code: "NOT_SIGNED_OFF"; readonly version: number }
  | { readonly code: "INVALID_RULE_SET"; readonly version: number; readonly problems: readonly string[] };

function usable(rules: RuleSet, mode: Mode): Result<RuleSet, RuleSetError> {
  const problems = ruleSetProblems(rules);
  if (problems.length > 0) return err({ code: "INVALID_RULE_SET", version: rules.version, problems });
  if (mode === "live" && rules.signedOff === null) return err({ code: "NOT_SIGNED_OFF", version: rules.version });
  return ok(rules);
}

/**
 * The rule set a new deal created at `at` must use: the newest version already in force.
 * Fails rather than falling back to an older version when that one is unsound or, in live mode, not signed off.
 */
export function ruleSetAt(history: readonly RuleSet[], at: number, mode: Mode): Result<RuleSet, RuleSetError> {
  let current: RuleSet | undefined;
  for (const rules of history) {
    if (rules.effectiveFrom <= at && (current === undefined || rules.version > current.version)) current = rules;
  }
  if (current === undefined) return err({ code: "NO_RULE_SET" });
  return usable(current, mode);
}

/** The rule set an existing deal was created under. */
export function ruleSetVersion(history: readonly RuleSet[], version: number, mode: Mode): Result<RuleSet, RuleSetError> {
  const rules = history.find((r) => r.version === version);
  if (rules === undefined) return err({ code: "NO_RULE_SET" });
  return usable(rules, mode);
}
