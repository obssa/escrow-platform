import { finish, retryLater, takeInbox, takeOutbox } from "../platform/queue.js";
import { settlePayment } from "./funding-flow.js";
import { type ReleaseContext, sendPayout, settlePayout } from "./release-flow.js";

/**
 * The background work: handling stored provider callbacks and sending payouts.
 * See docs/02-architecture.md, section 6.
 *
 * Each function does one pass and returns. Whatever schedules the passes (the workflow engine
 * chosen in the next step) can call them as often as it likes and from as many workers as it
 * likes: every row is held by one worker at a time and every handler is safe to run twice.
 */

export interface PassOptions {
  /** How many rows to take in one pass. */
  readonly limit: number;
  /** How long a row is held. If the worker dies, the row is free again after this. */
  readonly leaseSeconds: number;
  /** How long a row that cannot be handled yet waits before its next try. */
  readonly retrySeconds: number;
}

export interface Pass {
  readonly handled: number;
  readonly deferred: number;
}

/**
 * Handles stored callbacks. A callback only names a payment or a payout; the matching settle
 * function then asks the provider what really happened.
 */
export async function processInbox(ctx: ReleaseContext, options: PassOptions): Promise<Pass> {
  let handled = 0;
  let deferred = 0;
  for (const message of await takeInbox(ctx.pool, options.limit, options.leaseSeconds)) {
    let outcome: string;
    if (message.kind === "collection") outcome = await settlePayment(ctx, message.reference);
    else if (message.kind === "transfer") outcome = await settlePayout(ctx, message.reference);
    else outcome = "no_handler";

    const later = { retry: "PROVIDER_UNAVAILABLE", not_yet: "NOT_YET", no_handler: "NO_HANDLER_YET" }[outcome];
    if (later === undefined) {
      await finish(ctx.pool, "inbox", message.id);
      handled += 1;
    } else {
      await retryLater(ctx.pool, "inbox", message.id, later, options.retrySeconds);
      deferred += 1;
    }
  }
  return { handled, deferred };
}

/** The outbox topics this worker acts on. Other topics are messages for people and are read by the back office. */
export const WORKER_TOPICS = ["payout.send"] as const;

/** Sends the payouts that are ready. One that must wait (paused, delayed, provider down) is tried again later. */
export async function processOutbox(ctx: ReleaseContext, options: PassOptions): Promise<Pass> {
  let handled = 0;
  let deferred = 0;
  for (const message of await takeOutbox(ctx.pool, options.limit, options.leaseSeconds, WORKER_TOPICS)) {
    const { payoutId } = message.payload as { readonly payoutId?: unknown };
    const sent = typeof payoutId === "string" ? await sendPayout(ctx, payoutId) : "unknown";

    const later = { paused: "PAYOUTS_PAUSED", wait: "NOT_BEFORE", retry: "PROVIDER_UNAVAILABLE" }[sent as string];
    if (later === undefined) {
      await finish(ctx.pool, "outbox", message.id);
      handled += 1;
    } else {
      await retryLater(ctx.pool, "outbox", message.id, later, options.retrySeconds);
      deferred += 1;
    }
  }
  return { handled, deferred };
}
