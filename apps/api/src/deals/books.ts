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

/**
 * Money the provider has already taken off its available balance for payouts and refunds in hand, which our books
 * still owe (as in transit) until the provider confirms them: it counts towards covering what is owed (review of the
 * security fixes, 1 Dec 2026). Each account counts as at least zero, as for the liabilities themselves.
 */
async function moneyInTransit(db: Pick<ReleaseContext, "pool">["pool"], currency: string): Promise<bigint> {
  const found = await db.query(
    `SELECT coalesce(sum(greatest(balance, 0)), 0)::text AS total FROM (
       SELECT sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END) AS balance
         FROM ledger.postings p JOIN ledger.account_kinds k ON k.kind = p.account_kind
        WHERE p.account_kind IN ('payout_in_transit', 'refund_in_transit') AND p.currency = $1
        GROUP BY p.account_kind, p.account_subject
     ) per_account`,
    [currency],
  );
  return BigInt((found.rows[0] as { total: string }).total);
}

/** What the books' watch remembers: the findings it last paused payouts for, so a person's decision to allow them stands. */
export interface BooksWatch {
  pausedFor: string | null;
}

export const newBooksWatch = (): BooksWatch => ({ pausedFor: null });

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

  // Whatever happens to the provider's answer, what the ledger checks found is kept.
  let balance: Awaited<ReturnType<ReleaseContext["provider"]["getBalance"]>>;
  try {
    balance = await bounded(ctx.provider.getBalance(), PROVIDER_CALL_MS, err({ code: "UNAVAILABLE" as const }));
  } catch {
    balance = err({ code: "UNAVAILABLE" as const });
  }
  if (balance.ok) {
    const available = balance.value.available;
    const inHand = await moneyInTransit(ctx.pool, available.currency);
    const coverage = await checkCoverage(ctx.pool, { amount: available.amount + inHand, currency: available.currency });
    if (!coverage.covered)
      broken.push(
        `the provider's balance (${available.amount} santim, and ${inHand} in transfers in hand) does not cover what is owed to customers (${coverage.liabilities}): short by ${coverage.shortfall}`,
      );
  } else unchecked.push(`coverage not checked: the provider's balance could not be read (${balance.error.code})`);
  return { broken, unchecked };
}

/**
 * Checks the books; on anything broken, pauses payouts and says why. Findings it has already paused for, which a person
 * has since looked at and allowed payouts despite, are said again but do not pause again; new or changed ones do.
 */
export async function watchBooks(
  ctx: ReleaseContext,
  tell: { readonly problem: (error: Error) => void },
  watch: BooksWatch = newBooksWatch(),
): Promise<BooksFindings> {
  const found = await checkBooks(ctx);
  if (found.broken.length === 0) watch.pausedFor = null;
  else {
    const said = found.broken.join("; ");
    if (await payoutsPaused(ctx)) {
      watch.pausedFor = said;
      tell.problem(new LoggableError(`books: payouts stay paused: ${said}`));
    } else if (watch.pausedFor === said) {
      tell.problem(new LoggableError(`books: payouts allowed by a person while still: ${said}`));
    } else {
      await setPayoutsPaused(ctx, BOOKS_PAUSE_BY, true);
      watch.pausedFor = said;
      tell.problem(new LoggableError(`books: payouts paused: ${said}`));
    }
  }
  for (const note of found.unchecked) tell.problem(new LoggableError(`books: ${note}`));
  return found;
}
