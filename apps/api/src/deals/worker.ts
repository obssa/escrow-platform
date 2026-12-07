import { ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transact } from "../platform/db.js";
import { backoffSeconds, type Claim, failedOnce, finish, publish, type QueueName, retryLater, setAside, takeInbox, takeOutbox } from "../platform/queue.js";
import { type Attributes, annotate, failSpan, inSpan } from "../platform/tracing.js";
import { settlePayment } from "./funding-flow.js";
import { sendRefund, settleRefund } from "./refund-flow.js";
import { type ReleaseContext, sendPayout, settlePayout } from "./release-flow.js";
import { SEND_CLAIM_MS } from "./sending.js";

/**
 * The background work: handling stored provider callbacks, and sending payouts and refunds.
 * See docs/02-architecture.md, section 6, and docs/adr/0002-background-jobs.md.
 *
 * Each function does one pass and returns. They can run as often as wanted and from as many workers
 * as wanted: every row is held by one worker at a time and every handler is safe to run twice.
 *
 * One row's failure never stops the others. A row whose handler throws is given back to be tried
 * again after a growing wait, and after `MAX_FAILURES` it is set aside for a person, with a message
 * telling them so. Ordinary waits (a paused payout, a payment not paid yet) are not failures.
 */

export interface PassOptions {
  /** How many rows to take in one pass. */
  readonly limit: number;
  /** How long a row is held. If the worker dies, the row is free again after this. */
  readonly leaseSeconds: number;
  /** How long a row that cannot be handled yet waits before its next try. Also the first wait after a failure. */
  readonly retrySeconds: number;
  /** Told about each failure, so an operator can see it. */
  readonly onError?: (error: unknown) => void;
  /** How many rows of a pass are handled at the same time. Default 8; keep it below the database pool size. */
  readonly concurrency?: number;
}

export interface Pass {
  readonly handled: number;
  readonly deferred: number;
  /** Rows whose handler threw. Each was given back or set aside; none stopped the pass. */
  readonly failed: number;
}

/** After this many failures a row is set aside for a person. With the growing wait this is several hours of trying. */
export const MAX_FAILURES = 12;

/** A short, safe code for an error. Never its message, which could hold personal data. */
export function errorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return `ERROR_${code}`;
  return error instanceof Error
    ? `ERROR_${error.name
        .replace(/[^A-Za-z0-9]/g, "")
        .toUpperCase()
        .slice(0, 40)}`
    : "ERROR_UNKNOWN";
}

interface Row extends Claim {
  readonly failures: number;
  readonly trace: string | null;
}

/**
 * Runs one row's handler and records what happened. The handler returns null when the row is done,
 * or a short code when it should be tried again later.
 */
async function handle(
  ctx: ReleaseContext,
  db: Queryable,
  queue: QueueName,
  row: Row,
  options: PassOptions,
  span: { readonly name: string; readonly attributes: Attributes },
  run: () => Promise<string | null>,
): Promise<keyof Pass> {
  // The row is handled in a span that continues the trace it was stored in (ADR 0012): the API call that published it,
  // or the callback that brought it. Its failure is recorded inside the span too, so the failure's log line and the
  // alert it may raise carry the trace.
  return inSpan(
    span.name,
    "consumer",
    { "escrow.queue": queue, ...span.attributes },
    async () => {
      try {
        const later = await run();
        annotate({ "escrow.outcome": later ?? "done" });
        if (later === null) {
          await finish(db, queue, row);
          return "handled";
        }
        await retryLater(db, queue, row, later, LATER_DELAY_SECONDS[later] ?? options.retrySeconds);
        return "deferred";
      } catch (error) {
        failSpan(error);
        options.onError?.(error);
        const code = errorCode(error);
        if (row.failures + 1 >= MAX_FAILURES) {
          // Only the worker that still holds the row sets it aside and raises the alert, both or neither (review of #52).
          await transact(ctx.pool, async (tx) => {
            if (await setAside(tx, queue, row, code)) await publish(tx, ctx.mode, "worker.set_aside", { queue, rowId: row.id, code });
            return ok(null);
          });
        } else {
          await failedOnce(db, queue, row, code, backoffSeconds(row.failures, options.retrySeconds));
        }
        return "failed";
      }
    },
    row.trace,
  );
}

/**
 * Handles the rows of one pass, several at a time. Each row is independent and safe to run twice, and two
 * rows about the same deal still take that deal's lock in turn. (The first load run showed one row at a
 * time made a burst of payments wait in a queue.)
 */
async function pass<T extends Row>(rows: readonly T[], concurrency: number, each: (row: T) => Promise<keyof Pass>): Promise<Pass> {
  const tally = { handled: 0, deferred: 0, failed: 0 };
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let row = rows[next++]; row !== undefined; row = rows[next++]) tally[await each(row)] += 1;
  };
  const lanes = Number.isInteger(concurrency) && concurrency >= 1 ? Math.min(concurrency, rows.length) : 1;
  // A lane stops only when recording a failure fails too (the database is gone). The pass still waits for every
  // other lane to finish its row, so no work carries on after the pass has returned, and then reports it.
  const ended = await Promise.allSettled(Array.from({ length: lanes }, lane));
  const broken = ended.find((lane) => lane.status === "rejected");
  if (broken !== undefined) throw broken.reason;
  return tally;
}

const DEFAULT_CONCURRENCY = 8;

/** Waits that need longer than the usual retry: until an earlier unanswered request can no longer be made. */
const LATER_DELAY_SECONDS: Readonly<Record<string, number>> = {
  EARLIER_REQUEST_MAY_STILL_HAPPEN: SEND_CLAIM_MS / 1000,
  // A person has to act first (add the seller's account, reconcile with the provider); no point asking every few seconds.
  HELD_FOR_A_PERSON: 300,
  // The person to be paid trusted a new device lately: hours, not seconds.
  NEW_DEVICE_HOLD: 600,
};

/** Waits that are not failures. */
const LATER: Readonly<Record<string, string>> = {
  retry: "PROVIDER_UNAVAILABLE",
  not_yet: "NOT_YET",
  paused: "PAYOUTS_PAUSED",
  wait: "NOT_BEFORE",
  busy: "SENDING_ELSEWHERE",
  in_flight: "EARLIER_REQUEST_MAY_STILL_HAPPEN",
  held: "HELD_FOR_A_PERSON",
  changed: "CHANGED_SINCE_READ",
  new_device: "NEW_DEVICE_HOLD",
};

/**
 * Handles stored callbacks from this worker's provider. A callback only names a payment or a payout;
 * the matching settle function then asks the provider what really happened.
 */
export async function processInbox(ctx: ReleaseContext, options: PassOptions): Promise<Pass> {
  const rows = await takeInbox(ctx.pool, ctx.provider.code, options.limit, options.leaseSeconds);
  return pass(rows, options.concurrency ?? DEFAULT_CONCURRENCY, (message) =>
    handle(ctx, ctx.pool, "inbox", message, options, { name: `inbox ${message.kind}`, attributes: { "escrow.provider": message.provider } }, async () => {
      let outcome: string;
      if (message.kind === "collection") outcome = await settlePayment(ctx, message.reference);
      else if (message.kind === "transfer") outcome = await settlePayout(ctx, message.reference);
      else outcome = await settleRefund(ctx, message.reference);
      return LATER[outcome] ?? null;
    }),
  );
}

/** The outbox topics this worker acts on. Other topics are messages for people and are read by the back office. */
export const WORKER_TOPICS = ["payout.send", "refund.send"] as const;

/** Sends the payouts and refunds of this worker's mode that are ready. One that must wait is tried again later. */
export async function processOutbox(ctx: ReleaseContext, options: PassOptions): Promise<Pass> {
  const rows = await takeOutbox(ctx.pool, ctx.mode, options.limit, options.leaseSeconds, WORKER_TOPICS);
  return pass(rows, options.concurrency ?? DEFAULT_CONCURRENCY, (message) =>
    handle(
      ctx,
      ctx.pool,
      "outbox",
      message,
      options,
      { name: `outbox ${message.topic}`, attributes: { "messaging.destination.name": message.topic } },
      async () => {
        const { payoutId, refundId } = message.payload as { readonly payoutId?: unknown; readonly refundId?: unknown };
        let sent: string = "unknown";
        if (message.topic === "payout.send" && typeof payoutId === "string") sent = await sendPayout(ctx, payoutId);
        else if (message.topic === "refund.send" && typeof refundId === "string") sent = await sendRefund(ctx, refundId);
        return LATER[sent] ?? null;
      },
    ),
  );
}
