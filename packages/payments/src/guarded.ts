import { err, type Result } from "@escrow/domain";
import type { PaymentProvider, ProviderError } from "./provider.js";

/**
 * A circuit breaker in front of a payment provider (docs/02, section 9: every outside call has a circuit breaker).
 *
 * After `failures` calls in a row that got no answer (`UNAVAILABLE` with `noAnswer`, or a thrown error), the provider is
 * taken to be down: for `openMs` every call answers `UNAVAILABLE` at once, without reaching it. Then one call is let
 * through as a trial; an answer closes the breaker, no answer opens it again for `openMs`. Calls made while the trial is
 * out answer `UNAVAILABLE` too.
 *
 * Why this is safe for money: `UNAVAILABLE` already means "the outcome is unknown; ask again with the same reference",
 * and every caller treats it so. A call the breaker never made is one whose outcome is truly "nothing happened", which is
 * the harmless end of unknown: nothing is booked as paid or as failed on it, and the same reference is used next time.
 * What it changes is time: in an outage a worker's round no longer waits out a time limit on every payout, refund and
 * payment in hand, so the steps after them in the round (the books, the audit log, the bot) still run.
 *
 * A definite answer, even a refusal (`REJECTED`, `NOT_FOUND`...), is an answer: the provider is up. An `UNAVAILABLE`
 * without `noAnswer` tells nothing either way: the provider answered but not usably (outside its transfer hours, an
 * answer that cannot be read), or was not asked at all (a refund with no id of the provider's to ask by). It neither
 * counts towards opening nor closes (review of #175: such answers opened the breaker while the provider was up).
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

/** What a call the breaker does not make answers. */
const NOT_CALLED = { code: "UNAVAILABLE", noAnswer: true } as const;

type Heard = "answer" | "silence" | "nothing";

const heard = (result: Result<unknown, ProviderError>): Heard => {
  if (result.ok || result.error.code !== "UNAVAILABLE") return "answer";
  return result.error.noAnswer === true ? "silence" : "nothing";
};

export function guarded(provider: PaymentProvider, options: BreakerOptions): PaymentProvider {
  let inARow = 0;
  /** Until when calls are refused; null while closed. */
  let openUntil: number | null = null;
  let trialOut = false;
  /** Counts each opening and closing. A call that began before the latest tells nothing about now. */
  let generation = 0;

  const change = (open: boolean): void => {
    generation += 1;
    options.onChange?.(open);
  };

  const settle = (what: Heard, trial: boolean, began: number): void => {
    if (trial) trialOut = false;
    // Several calls can be out at once. One begun before the breaker last opened or closed is about then, not now: a
    // slow answer from before an outage must not close it, nor failures from before a trial open it again at once.
    if (!trial && began !== generation) return;
    if (what === "nothing") return;
    if (what === "answer") {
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
      const now = options.now();
      // A clock set back while it is open would keep it open as much longer: a time before it opened ends the wait.
      const waiting = now < openUntil && now >= openUntil - options.openMs;
      if (trialOut || waiting) return err(NOT_CALLED);
      trialOut = true;
      trial = true;
    }
    const began = generation;
    let result: Result<T, ProviderError>;
    try {
      result = await work();
    } catch (error) {
      settle("silence", trial, began);
      throw error;
    }
    settle(heard(result), trial, began);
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
