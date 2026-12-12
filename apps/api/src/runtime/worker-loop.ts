import type { Queryable } from "@escrow/ledger";
import { forgetOldCodes } from "../accounts/account-flow.js";
import { forgetOldChallenges } from "../accounts/passkey-flow.js";
import { newBooksWatch, watchBooks } from "../deals/books.js";
import { moveDueDisputes } from "../deals/case-flow.js";
import { expireOverdueDeals } from "../deals/expiry-flow.js";
import { pollOpenPayments } from "../deals/funding-flow.js";
import { pollSubmittedRefunds } from "../deals/refund-flow.js";
import { pollSubmittedPayouts, type ReleaseContext, releaseElapsedInspections } from "../deals/release-flow.js";
import { type PassOptions, processInbox, processOutbox } from "../deals/worker.js";
import { deliverWebhooks, forgetOldExcerpts } from "../organisations/webhook-delivery.js";
import type { WebhookContext } from "../organisations/webhooks.js";
import { type AuditHead, type AuditWatch, newAuditWatch, watchAudit } from "../platform/audit.js";
import { forgetCallbackBodies } from "../platform/queue.js";
import { forgetRateCounts } from "../platform/rate-limits.js";
import { forgetOldStaffChallenges } from "../staff/staff-flow.js";
import { lapseOldChanges } from "../staff/team-flow.js";
import { forgetTelegram, sendTelegram, type TelegramContext } from "../telegram/telegram.js";

/**
 * Runs the background work again and again. See docs/02-architecture.md, section 6.
 *
 * One round does every kind of work once. A failure in one kind is reported and does not stop
 * the others or the next round: the work is still in the database and is picked up again.
 * Several workers can run this at the same time.
 */

export interface WorkerOptions {
  readonly pass: PassOptions;
  /** How long to rest between rounds. */
  readonly intervalMs: number;
  /** Ask the provider about open payments, payouts and refunds every this-many rounds. Callbacks cover the rest. */
  readonly pollEveryRounds: number;
  /** Stops the loop after the round in progress. */
  readonly signal: AbortSignal;
  /** Told about anything that went wrong, with the name of the step. */
  readonly onError: (step: string, error: unknown) => void;
  /** Told the audit log's newest hash each time records are sealed, to keep outside the database (docs/04, threat 7). */
  readonly onSealed?: (head: AuditHead) => void;
  /** The audit role's own connection, which alone may run the audit log's check (AUDIT_DATABASE_URL). */
  readonly auditChecker?: Queryable;
  /** Check the books this often (docs/03, section 2.3), and once at the start; pausing payouts on anything wrong. Unset, never. */
  readonly booksEveryMs?: number;
  /** Told each time a round ends, so a worker that stops making rounds can be seen (docs/02, section 11). */
  readonly onRound?: () => void;
  /** Told each time the books are checked: whether nothing was found wrong. */
  readonly onBooksChecked?: (clean: boolean) => void;
  /** Extra work to do at the start of each round. The sandbox uses it to play the provider's part. */
  readonly beforeRound?: () => Promise<void>;
  /** How to wait. Tests replace it so they do not have to. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Waits `ms`, or less if the signal fires first. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * The names the worker reports its steps' failures by: each step of a round, and the books' check. Every one is counted
 * from zero at start-up, so the first failure after a restart is an increase an alert can see (review of #173).
 */
export const WORKER_STEPS = [
  "before_round",
  "inbox",
  "outbox",
  "poll_payments",
  "poll_payouts",
  "poll_refunds",
  "expire_deals",
  "disputes",
  "elapsed_inspections",
  "audit",
  "forget_codes",
  "telegram",
  "telegram_forget",
  "webhooks",
  "books",
  "measurements",
] as const;
export type WorkerStep = (typeof WORKER_STEPS)[number];

/** Does every kind of background work once. `polling` adds the steps that ask the provider about open payments and payouts. */
export async function round(
  ctx: ReleaseContext,
  options: Pick<WorkerOptions, "pass" | "onError" | "beforeRound" | "onSealed" | "auditChecker">,
  polling: boolean,
  audit: AuditWatch = newAuditWatch(),
): Promise<void> {
  const steps: readonly [name: WorkerStep, run: (() => Promise<unknown>) | undefined][] = [
    ["before_round", options.beforeRound],
    ["inbox", () => processInbox(ctx, { ...options.pass, onError: (error) => options.onError("inbox", error) })],
    ["outbox", () => processOutbox(ctx, { ...options.pass, onError: (error) => options.onError("outbox", error) })],
    ["poll_payments", polling ? () => pollOpenPayments(ctx, options.pass.limit, (error) => options.onError("poll_payments", error)) : undefined],
    ["poll_payouts", polling ? () => pollSubmittedPayouts(ctx, options.pass.limit, (error) => options.onError("poll_payouts", error)) : undefined],
    ["poll_refunds", polling ? () => pollSubmittedRefunds(ctx, options.pass.limit, (error) => options.onError("poll_refunds", error)) : undefined],
    ["expire_deals", polling ? () => expireOverdueDeals(ctx, options.pass.limit, (error) => options.onError("expire_deals", error)) : undefined],
    ["disputes", polling ? () => moveDueDisputes(ctx, options.pass.limit, (error) => options.onError("disputes", error)) : undefined],
    ["elapsed_inspections", () => releaseElapsedInspections(ctx, options.pass.limit, (error) => options.onError("elapsed_inspections", error))],
    [
      "audit",
      () =>
        watchAudit(
          ctx.pool,
          audit,
          Date.now(),
          { sealed: (head) => options.onSealed?.(head), problem: (error) => options.onError("audit", error) },
          options.auditChecker ?? null,
        ),
    ],
    [
      "forget_codes",
      polling
        ? async () => [
            await forgetOldCodes(ctx, 1_000),
            await forgetOldChallenges(ctx, 1_000),
            await forgetOldStaffChallenges(ctx, 1_000),
            await lapseOldChanges(ctx, 1_000),
            // Counts of the shared limits too old to matter (R6).
            await forgetRateCounts(ctx.pool, ctx.now()),
            // Providers' callbacks' bytes, 30 days after they were handled (S6).
            await forgetCallbackBodies(ctx.pool, ctx.now(), 1_000),
            ...("webhooks" in ctx ? [await forgetOldExcerpts(ctx as ReleaseContext & Pick<WebhookContext, "webhooks">, 1_000)] : []),
          ]
        : undefined,
    ],
    // What the bot says (ADR 0008), after the steps that move money.
    ["telegram", "telegram" in ctx ? () => sendTelegram(ctx as ReleaseContext & Pick<TelegramContext, "telegram" | "pacer">) : undefined],
    ["telegram_forget", polling && "telegram" in ctx ? () => forgetTelegram(ctx as ReleaseContext & Pick<TelegramContext, "telegram" | "pacer">) : undefined],
    // Last, after the steps that move money: a slow receiver never holds them up (review of #147).
    [
      "webhooks",
      "webhooks" in ctx
        ? () => deliverWebhooks(ctx as ReleaseContext & Pick<WebhookContext, "webhooks">, options.pass.limit, (error) => options.onError("webhooks", error))
        : undefined,
    ],
  ];
  for (const [name, run] of steps) {
    if (run === undefined) continue;
    try {
      await run();
    } catch (error) {
      options.onError(name, error);
    }
  }
}

/** Runs rounds until the signal fires. Returns how many rounds it did. */
export async function runWorker(ctx: ReleaseContext, options: WorkerOptions): Promise<number> {
  const wait = options.sleep ?? sleep;
  let rounds = 0;
  // What the audit log's watch remembers from round to round.
  const audit = newAuditWatch();
  let booksAt = Number.NEGATIVE_INFINITY;
  const books = newBooksWatch();
  // A measurement that fails is said, and never stops the steps that move money (review of #173).
  const measure = (tell: () => void): void => {
    try {
      tell();
    } catch (error) {
      options.onError("measurements", error);
    }
  };
  while (!options.signal.aborted) {
    await round(ctx, options, rounds % options.pollEveryRounds === 0, audit);
    if (options.booksEveryMs !== undefined && Date.now() - booksAt >= options.booksEveryMs) {
      booksAt = Date.now();
      let clean = true;
      try {
        await watchBooks(
          ctx,
          {
            problem: (error) => {
              clean = false;
              options.onError("books", error);
            },
          },
          books,
        );
      } catch (error) {
        clean = false;
        options.onError("books", error);
      }
      measure(() => options.onBooksChecked?.(clean));
    }
    rounds += 1;
    measure(() => options.onRound?.());
    await wait(options.intervalMs, options.signal);
  }
  return rounds;
}
