import { err } from "@escrow/domain";
import { checkCoverage, checkLedger } from "@escrow/ledger";
import { LoggableError } from "../platform/loggable.js";
import { payoutsPaused, type ReleaseContext, setPayoutsPaused } from "./release-flow.js";
import { bounded, PROVIDER_CALL_MS } from "./sending.js";

/**
 * The books' standing checks, run by the worker (docs/03, section 2.3): every entry balances, the trial balance is
 * zero, nothing owed to customers is below zero, the running balances match the journal, no entry was changed, the
 * chart matches the code, and the provider's own balance covers everything owed to customers. If any fails, payouts
 * and refunds are paused at once and a person is told; only a person switches them on again (security review,
 * 1 Dec 2026). Check 6 (our record of the provider's balance against its settlement report) needs reconciliation,
 * which is not built yet.
 */

/** How often the books are checked. Each check reads the whole journal, so not every round. */
export const BOOKS_CHECK_MS = 60 * 60_000;

/** Who the pause is recorded as, when the books' check switches it on. */
export const BOOKS_PAUSE_BY = "system:books";

/** At most this many ids or accounts are named in one finding; the rest are counted. */
const NAMED = 20;

const named = (items: readonly string[]): string => `${items.slice(0, NAMED).join(", ")}${items.length > NAMED ? ` and ${items.length - NAMED} more` : ""}`;

export interface BooksFindings {
  /** Something is wrong with the money: payouts must stop until a person has looked. */
  readonly broken: readonly string[];
  /** Something could not be checked this time (the provider did not answer, say). Said, but nothing is paused. */
  readonly unchecked: readonly string[];
}

/** Runs the checks. Findings hold only entry ids, account kinds and ids, and amounts in santim: no personal data. */
export async function checkBooks(ctx: Pick<ReleaseContext, "pool" | "provider">): Promise<BooksFindings> {
  const broken: string[] = [];
  const unchecked: string[] = [];
  const books = await checkLedger(ctx.pool);
  if (books.unbalancedEntries.length > 0) broken.push(`entries that do not balance: ${named(books.unbalancedEntries.map(String))}`);
  if (books.trialBalanceDifference !== 0n) broken.push(`the trial balance is off by ${books.trialBalanceDifference} santim`);
  if (books.negativeBalances.length > 0)
    broken.push(`accounts owed to customers below zero: ${named(books.negativeBalances.map((d) => `${d.accountKind}:${d.accountSubject}`))}`);
  if (books.drift.length > 0)
    broken.push(`running balances that differ from the journal: ${named(books.drift.map((d) => `${d.accountKind}:${d.accountSubject}`))}`);
  if (books.tamperedEntries.length > 0) broken.push(`entries changed after they were written: ${named(books.tamperedEntries.map(String))}`);
  if (books.chartProblems.length > 0) broken.push(`the chart of accounts differs from the code: ${named(books.chartProblems)}`);

  const balance = await bounded(ctx.provider.getBalance(), PROVIDER_CALL_MS, err({ code: "UNAVAILABLE" as const }));
  if (balance.ok) {
    const coverage = await checkCoverage(ctx.pool, balance.value.available);
    if (!coverage.covered)
      broken.push(
        `the provider's balance (${coverage.reported} santim) does not cover what is owed to customers (${coverage.liabilities}): short by ${coverage.shortfall}`,
      );
  } else unchecked.push(`coverage not checked: the provider's balance could not be read (${balance.error.code})`);
  return { broken, unchecked };
}

/** Checks the books; on anything broken, pauses payouts (if they are not paused already) and says why. */
export async function watchBooks(ctx: ReleaseContext, tell: { readonly problem: (error: Error) => void }): Promise<BooksFindings> {
  const found = await checkBooks(ctx);
  if (found.broken.length > 0) {
    const already = await payoutsPaused(ctx);
    if (!already) await setPayoutsPaused(ctx, BOOKS_PAUSE_BY, true);
    tell.problem(new LoggableError(`books: ${already ? "payouts stay paused" : "payouts paused"}: ${found.broken.join("; ")}`));
  }
  for (const note of found.unchecked) tell.problem(new LoggableError(`books: ${note}`));
  return found;
}
