import { err, type Result } from "@escrow/domain";
import type { PaymentProvider, ProviderError } from "./provider.js";

/**
 * A circuit breaker in front of a payment provider (docs/02, section 9: every outside call has a circuit breaker).
 *
 * After `failures` calls in a row that end with no answer (`UNAVAILABLE`, or a thrown error), the provider is taken to
 * be down: for `openMs` every call answers `UNAVAILABLE` at once, without reaching it. Then one call is let through as
 * a trial; an answer closes the breaker, another failure opens it again for `openMs`. Calls made while the trial is out
 * answer `UNAVAILABLE` too.
 *
 * Why this is safe for money: `UNAVAILABLE` already means "the outcome is unknown; ask again with the same reference",
 * and every caller treats it so. A call the breaker never made is one whose outcome is truly "nothing happened", which is
 * the harmless end of unknown: nothing is booked as paid or as failed on it, and the same reference is used next time.
 * What it changes is time: in an outage a worker's round no longer waits out a time limit on every payout, refund and
 * payment in hand, so the steps after them in the round (the books, the audit log, the bot) still run.
 *
 * A definite answer, even a refusal (`REJECTED`, `NOT_FOUND`...), is an answer: the provider is up.
 */

export interface BreakerOptions {
  /** How many calls in a row with no answer open the breaker. */
  readonly failures: number;
  /** How long it stays open before one trial call is let through. */
  readonly openMs: number;
  readonly now: () => number;
  /** Told each time the breaker opens (true) or closes (false). */
  readonly onChange?: (open: boolean) => void;
}

/** What the breaker uses by default: five in a row, then half a minute. */
export const BREAKER_DEFAULTS = { failures: 5, openMs: 30_000 } as const;

const UNAVAILABLE = { code: "UNAVAILABLE" } as const;

export function guarded(provider: PaymentProvider, options: BreakerOptions): PaymentProvider {
  let inARow = 0;
  /** Until when calls are refused; null while closed. */
  let openUntil: number | null = null;
  let trialOut = false;

  const change = (open: boolean): void => options.onChange?.(open);

  const settle = (answered: boolean, trial: boolean): void => {
    if (trial) trialOut = false;
    if (answered) {
      inARow = 0;
      if (openUntil !== null) {
        openUntil = null;
        change(false);
      }
      return;
    }
    inARow += 1;
    if (trial || (openUntil === null && inARow >= options.failures)) {
      const opening = openUntil === null;
      openUntil = options.now() + options.openMs;
      if (opening) change(true);
    }
  };

  const call = async <T>(work: () => Promise<Result<T, ProviderError>>): Promise<Result<T, ProviderError>> => {
    let trial = false;
    if (openUntil !== null) {
      if (trialOut || options.now() < openUntil) return err(UNAVAILABLE);
      trialOut = true;
      trial = true;
    }
    let result: Result<T, ProviderError>;
    try {
      result = await work();
    } catch (error) {
      settle(false, trial);
      throw error;
    }
    settle(result.ok || result.error.code !== "UNAVAILABLE", trial);
    return result;
  };

  const resolveAccountName = provider.resolveAccountName?.bind(provider);
  return {
    code: provider.code,
    createCollection: (input) => call(() => provider.createCollection(input)),
    verifyCollection: (reference) => call(() => provider.verifyCollection(reference)),
    // Checking a callback's signature is local work, never a call.
    parseCallback: (rawBody, headers) => provider.parseCallback(rawBody, headers),
    createTransfer: (input) => call(() => provider.createTransfer(input)),
    verifyTransfer: (reference) => call(() => provider.verifyTransfer(reference)),
    createRefund: (input) => call(() => provider.createRefund(input)),
    verifyRefund: (reference) => call(() => provider.verifyRefund(reference)),
    getBalance: () => call(() => provider.getBalance()),
    fetchSettlementReport: (day) => call(() => provider.fetchSettlementReport(day)),
    ...(resolveAccountName === undefined ? {} : { resolveAccountName: (destination) => call(() => resolveAccountName(destination)) }),
  };
}
