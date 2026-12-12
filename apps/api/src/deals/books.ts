import { err } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { checkCoverage, checkLedger } from "@escrow/ledger";
import type { Pool } from "../platform/db.js";
import { LoggableError } from "../platform/loggable.js";
import { payoutSwitch, type ReleaseContext, setPayoutsPaused } from "./release-flow.js";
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
async function moneyInTransit(db: Queryable, currency: string): Promise<bigint> {
  const found = await db.query(
    `SELECT coalesce(sum(greatest(balance, 0)), 0)::text AS total FROM (
       SELECT sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END) AS balance
         FROM ledger.postings p JOIN ledger.account_kinds k ON k.kind = p.account_kind
        WHERE p.account_kind IN ('payout_in_transit', 'refund_in_transit') AND p.currency = $1
          -- Booked in transit before the provider is asked. Only a transfer still on its way whose current attempt the
          -- provider holds (it accepted it, or said it has it) is in its hands: one it never took, or failed and gave
          -- back, is still in its balance, and counting it again would hide a shortfall (reviews of #113 and #116). Per
          -- attempt, so a requeued transfer the provider has not yet taken is not counted for its earlier attempt.
          AND (EXISTS (SELECT 1 FROM app.payouts o JOIN app.transfer_attempts t ON t.reference = coalesce(o.retry_reference, o.id)
                        WHERE p.account_kind = 'payout_in_transit' AND o.id::text = p.account_subject
                          AND o.state = 'SUBMITTED' AND t.provider_has_it_at IS NOT NULL)
               OR EXISTS (SELECT 1 FROM app.refunds r JOIN app.transfer_attempts t ON t.reference = coalesce(r.retry_reference, r.id)
                        WHERE p.account_kind = 'refund_in_transit' AND r.id::text = p.account_subject
                          AND r.state = 'SUBMITTED' AND t.provider_has_it_at IS NOT NULL))
        GROUP BY p.account_kind, p.account_subject
     ) per_account`,
    [currency],
  );
  return BigInt((found.rows[0] as { total: string }).total);
}

/**
 * What was found wrong, item by item: each entry, account or chart problem named with its kind (`tampered:17`,
 * `negative:customer_payable:...`), and the sizes of the two that are amounts. Every item counts, not only the ones a
 * finding names (review of #116).
 */
export interface Allowed {
  readonly items: readonly string[];
  /** How far the trial balance is off, as a size (0 when it is not). */
  readonly trialBalance: bigint;
  /** By how much coverage is short (0 when it is not). */
  readonly shortfall: bigint;
}

/**
 * What the books' watch remembers: what it paused payouts for when it first paused them, so a person's decision to
 * allow payouts despite it stands while nothing new is found and no amount grows. What is found while payouts stay
 * paused is said, but does not count as allowed. Kept in memory: a restart pauses once again.
 */
export interface BooksWatch {
  pausedFor: Allowed | null;
}

export const newBooksWatch = (): BooksWatch => ({ pausedFor: null });

export interface BooksFindings {
  /** Something is wrong with the money: payouts must stop until a person has looked. */
  readonly broken: readonly string[];
  /** Each thing found wrong, and the sizes of the amounts. */
  readonly found: Allowed;
  /** Something could not be checked this time (the provider did not answer, say). Said, but nothing is paused. */
  readonly unchecked: readonly string[];
}

/** How long one statement of the books check may run: it reads the whole journal, which grows for ever. */
export const BOOKS_STATEMENT = "10min";

/**
 * Runs `work` on a connection of its own whose statements may run 10 minutes, not the login's 30 s (review of #199): the
 * books check reads every entry, and past a few hundred thousand deals it would fail every hour, silently stopping the
 * watch on tampering, drift and coverage. Outside a transaction, so the audit log's sealing is never held back.
 */
export async function withLongReads<T>(pool: Pool, work: (db: Queryable) => Promise<T>): Promise<T> {
  const connection = await pool.connect();
  let broken: unknown;
  try {
    await connection.query(`SET statement_timeout = '${BOOKS_STATEMENT}'`);
    return await work(connection);
  } catch (error) {
    broken = error;
    throw error;
  } finally {
    // Back to the login's own limit before the connection is lent again; one that cannot be reset is thrown away.
    try {
      await connection.query("RESET statement_timeout");
      connection.release();
    } catch (error) {
      connection.release(broken instanceof Error ? broken : (error as Error));
    }
  }
}

/** Runs the checks. Findings hold only entry ids, account kinds and ids, and amounts in santim: no personal data. */
export async function checkBooks(ctx: Pick<ReleaseContext, "pool" | "provider">): Promise<BooksFindings> {
  const broken: string[] = [];
  const items: string[] = [];
  let trialBalance = 0n;
  let shortfall = 0n;
  const unchecked: string[] = [];
  const add = (kind: string, found: readonly string[], said: string): void => {
    items.push(...found.map((each) => `${kind}:${each}`));
    broken.push(said);
  };
  const books = await withLongReads(ctx.pool, (db) => checkLedger(db));
  const accounts = (list: readonly { readonly accountKind: string; readonly accountSubject: string }[]) =>
    list.map((d) => `${d.accountKind}:${d.accountSubject}`);
  if (books.unbalancedEntries.length > 0) {
    const entries = books.unbalancedEntries.map(String);
    add("unbalanced", entries, `entries that do not balance: ${named(entries)}`);
  }
  if (books.trialBalanceDifference !== 0n) {
    trialBalance = books.trialBalanceDifference < 0n ? -books.trialBalanceDifference : books.trialBalanceDifference;
    add("trial_balance", [""], `the trial balance is off by ${books.trialBalanceDifference} santim`);
  }
  if (books.negativeBalances.length > 0) {
    const found = accounts(books.negativeBalances);
    add("negative", found, `accounts owed to customers below zero: ${named(found)}`);
  }
  if (books.drift.length > 0) {
    const found = accounts(books.drift);
    add("drift", found, `running balances that differ from the journal: ${named(found)}`);
  }
  if (books.tamperedEntries.length > 0) {
    const entries = books.tamperedEntries.map(String);
    add("tampered", entries, `entries changed after they were written: ${named(entries)}`);
  }
  if (books.chartProblems.length > 0) add("chart", books.chartProblems, `the chart of accounts differs from the code: ${named(books.chartProblems)}`);

  // Whatever happens to the provider's answer, what the ledger checks found is kept.
  let balance: Awaited<ReturnType<ReleaseContext["provider"]["getBalance"]>>;
  try {
    balance = await bounded(ctx.provider.getBalance(), PROVIDER_CALL_MS, err({ code: "UNAVAILABLE" as const }));
  } catch {
    balance = err({ code: "UNAVAILABLE" as const });
  }
  if (balance.ok) {
    // A failure here keeps what the ledger checks found, and is said (review of #113).
    try {
      const available = balance.value.available;
      const { inHand, coverage } = await withLongReads(ctx.pool, async (db) => {
        const inHand = await moneyInTransit(db, available.currency);
        return { inHand, coverage: await checkCoverage(db, { amount: available.amount + inHand, currency: available.currency }) };
      });
      if (!coverage.covered) {
        shortfall = coverage.shortfall;
        add(
          "coverage",
          [""],
          `the provider's balance (${available.amount} santim, and ${inHand} in transfers in hand) does not cover what is owed to customers (${coverage.liabilities}): short by ${coverage.shortfall}`,
        );
      }
    } catch (error) {
      unchecked.push(`coverage not checked: ${errorName(error)}`);
    }
  } else unchecked.push(`coverage not checked: the provider's balance could not be read (${balance.error.code})`);
  return { broken, found: { items, trialBalance, shortfall }, unchecked };
}

/**
 * Whether everything found now was already found when a person allowed payouts: no new entry, account or problem, the
 * trial balance off by no more, and coverage short by no more.
 */
function allowedAlready(now: Allowed, allowed: Allowed | null): boolean {
  if (allowed === null) return false;
  const known = new Set(allowed.items);
  return now.items.every((item) => known.has(item)) && now.trialBalance <= allowed.trialBalance && now.shortfall <= allowed.shortfall;
}

/** The name of an error and its code, never its text, which may quote data (platform/loggable.ts). */
function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "an unknown error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${error.name} ${code}` : error.name;
}

/**
 * Checks the books; on anything broken, pauses payouts and says why. What it paused for, which a person has since
 * looked at and allowed payouts despite, is said again but does not pause again while no new entry, account or problem
 * appears and no amount grows; anything else pauses. A pause a person made for their own reasons is not taken as
 * their having looked at these findings: once they switch payouts on, the books pause for them (review of #113).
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
    const pause = await payoutSwitch(ctx);
    if (pause.paused) {
      // What the books first paused for is what a person reads and may allow; anything found since, while payouts
      // stay paused, is said here but pauses again once they are switched on (review of #116). After a restart,
      // nothing is remembered, so what is found now is what they stay paused for.
      if (pause.changedById === BOOKS_PAUSE_BY) watch.pausedFor ??= found.found;
      else watch.pausedFor = null;
      tell.problem(new LoggableError(`books: payouts stay paused: ${said}`));
    } else if (allowedAlready(found.found, watch.pausedFor)) {
      tell.problem(new LoggableError(`books: payouts allowed by a person while still: ${said}`));
    } else {
      await setPayoutsPaused(ctx, BOOKS_PAUSE_BY, true);
      watch.pausedFor = found.found;
      tell.problem(new LoggableError(`books: payouts paused: ${said}`));
    }
  }
  for (const note of found.unchecked) tell.problem(new LoggableError(`books: ${note}`));
  return found;
}
