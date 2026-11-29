import type { Currency, Money } from "@escrow/domain";
import { ACCOUNT_KINDS, type Account } from "./accounts.js";
import { type Queryable, text, wholeNumber } from "./post.js";

/**
 * The standing checks. See docs/03-domain-and-money.md, section 2.3.
 *
 * These read the whole journal, so they are for tests and scheduled jobs, not for the request path.
 * Balances here are plain signed santim, because a check must be able to report a balance that
 * has gone wrong. They are for reporting only and are never used to move money.
 */

/** Rows of an account as "kind:subject" plus the two balances that should have been equal. */
export interface Drift {
  readonly accountKind: string;
  readonly accountSubject: string;
  /** The running balance the database keeps, or null when the row is missing. */
  readonly stored: bigint | null;
  /** The balance worked out again from every posting, or null when there are no postings. */
  readonly recomputed: bigint | null;
}

export interface LedgerCheck {
  /** True when every check below found nothing. */
  readonly ok: boolean;
  /** Check 1: entries whose debits and credits differ, or that have fewer than two postings. */
  readonly unbalancedEntries: readonly bigint[];
  /** Check 2: all debits minus all credits. Zero when the books balance. */
  readonly trialBalanceDifference: bigint;
  /** Check 3: accounts owed to customers (held, payable, in transit, unmatched receipts) whose balance is below zero. */
  readonly negativeBalances: readonly Drift[];
  /** Check 4: accounts whose running balance differs from the sum of their postings. */
  readonly drift: readonly Drift[];
  /** Entries whose stored lines no longer match the fingerprint taken when they were written: changed, added or removed. */
  readonly tamperedEntries: readonly bigint[];
  /** Differences between the chart of accounts in the database and the one in the code. */
  readonly chartProblems: readonly string[];
}

const optionalWholeNumber = (row: unknown, name: string): bigint | null => {
  try {
    return wholeNumber(row, name);
  } catch {
    return null;
  }
};

const RECOMPUTED = `
  SELECT p.account_kind, p.account_subject, p.currency,
         sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END) AS balance
  FROM ledger.postings p
  JOIN ledger.account_kinds k ON k.kind = p.account_kind
  WHERE k.tracked
  GROUP BY p.account_kind, p.account_subject, p.currency`;

/** Compares the chart of accounts in the database with ACCOUNT_KINDS. */
async function chartProblemsIn(db: Queryable): Promise<string[]> {
  const result = await db.query("SELECT kind, normal_side, per_subject, tracked, customer_liability FROM ledger.account_kinds");
  const found: string[] = [];
  const stored = new Map(result.rows.map((row) => [text(row, "kind"), row as Record<string, unknown>]));
  for (const [kind, info] of Object.entries(ACCOUNT_KINDS)) {
    const row = stored.get(kind);
    if (row === undefined) {
      found.push(`${kind} is missing`);
      continue;
    }
    const same =
      row["normal_side"] === info.normalSide &&
      row["per_subject"] === info.perSubject &&
      row["tracked"] === info.tracked &&
      row["customer_liability"] === info.customerLiability;
    if (!same) found.push(`${kind} differs from the code`);
  }
  for (const kind of stored.keys()) if (!(kind in ACCOUNT_KINDS)) found.push(`${kind} is not in the code`);
  return found;
}

/** Runs checks 1 to 4, and the tamper and chart checks, against the journal as it stands. */
export async function checkLedger(db: Queryable): Promise<LedgerCheck> {
  const unbalanced = await db.query(`
    SELECT e.id::text AS id
    FROM ledger.entries e
    LEFT JOIN ledger.postings p ON p.entry_id = e.id
    GROUP BY e.id
    HAVING count(p.line) < 2
        OR coalesce(sum(p.amount) FILTER (WHERE p.direction = 'debit'), 0) <> coalesce(sum(p.amount) FILTER (WHERE p.direction = 'credit'), 0)
    ORDER BY e.id`);

  const trial = await db.query(`
    SELECT coalesce(sum(CASE WHEN direction = 'debit' THEN amount ELSE -amount END), 0)::text AS difference
    FROM ledger.postings`);

  const compared = await db.query(`
    SELECT coalesce(b.account_kind, r.account_kind) AS account_kind,
           coalesce(b.account_subject, r.account_subject) AS account_subject,
           b.balance::text AS stored,
           r.balance::text AS recomputed
    FROM ledger.balances b
    FULL OUTER JOIN (${RECOMPUTED}) r
      ON r.account_kind = b.account_kind AND r.account_subject = b.account_subject AND r.currency = b.currency
    WHERE b.balance IS DISTINCT FROM r.balance OR b.balance < 0 OR r.balance < 0
    ORDER BY 1, 2`);

  // Shared accounts owed to customers have no running balance row, so they are summed here.
  const sharedNegative = await db.query(`
    SELECT p.account_kind, p.account_subject,
           sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END)::text AS recomputed
    FROM ledger.postings p
    JOIN ledger.account_kinds k ON k.kind = p.account_kind
    WHERE k.customer_liability AND NOT k.tracked
    GROUP BY p.account_kind, p.account_subject, p.currency
    HAVING sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END) < 0
    ORDER BY 1, 2`);

  const tampered = await db.query("SELECT id::text AS id FROM ledger.entries WHERE content_hash <> ledger.stored_fingerprint(id) ORDER BY id");

  const rows: Drift[] = compared.rows.map((row) => ({
    accountKind: text(row, "account_kind"),
    accountSubject: text(row, "account_subject"),
    stored: optionalWholeNumber(row, "stored"),
    recomputed: optionalWholeNumber(row, "recomputed"),
  }));

  const unbalancedEntries = unbalanced.rows.map((row) => wholeNumber(row, "id"));
  const trialBalanceDifference = wholeNumber(trial.rows[0], "difference");
  const negativeBalances = [
    ...rows.filter((r) => (r.stored ?? 0n) < 0n || (r.recomputed ?? 0n) < 0n),
    ...sharedNegative.rows.map((row) => ({
      accountKind: text(row, "account_kind"),
      accountSubject: text(row, "account_subject"),
      stored: null,
      recomputed: wholeNumber(row, "recomputed"),
    })),
  ];
  const drift = rows.filter((r) => r.stored !== r.recomputed);
  const tamperedEntries = tampered.rows.map((row) => wholeNumber(row, "id"));
  const chartProblems = await chartProblemsIn(db);

  return {
    ok:
      unbalancedEntries.length === 0 &&
      trialBalanceDifference === 0n &&
      negativeBalances.length === 0 &&
      drift.length === 0 &&
      tamperedEntries.length === 0 &&
      chartProblems.length === 0,
    unbalancedEntries,
    trialBalanceDifference,
    negativeBalances,
    drift,
    tamperedEntries,
    chartProblems,
  };
}

/**
 * The balance of one account in santim, on the side where that kind of account grows.
 * A per-deal account is read from its running balance; a shared account is summed from the journal.
 */
export async function balanceOf(db: Queryable, account: Account, currency: Currency = "ETB"): Promise<bigint> {
  const info = ACCOUNT_KINDS[account.kind];
  const result = info.tracked
    ? await db.query(
        "SELECT coalesce((SELECT balance FROM ledger.balances WHERE account_kind = $1 AND account_subject = $2 AND currency = $3), 0)::text AS balance",
        [account.kind, account.subject, currency],
      )
    : await db.query(
        `SELECT coalesce(sum(CASE WHEN direction = $4 THEN amount ELSE -amount END), 0)::text AS balance
         FROM ledger.postings WHERE account_kind = $1 AND account_subject = $2 AND currency = $3`,
        [account.kind, account.subject, currency, info.normalSide],
      );
  return wholeNumber(result.rows[0], "balance");
}

/**
 * Everything we owe to customers: held, payable, in transit and unmatched receipts.
 * Each account counts as at least zero, so an account that has wrongly gone below zero (which check 3
 * reports) can never make the total look smaller and hide a shortfall in the coverage check.
 */
export async function customerLiabilities(db: Queryable, currency: Currency = "ETB"): Promise<bigint> {
  const result = await db.query(
    `SELECT coalesce(sum(greatest(balance, 0)), 0)::text AS total FROM (
       SELECT sum(CASE WHEN p.direction = k.normal_side THEN p.amount ELSE -p.amount END) AS balance
       FROM ledger.postings p
       JOIN ledger.account_kinds k ON k.kind = p.account_kind
       WHERE k.customer_liability AND p.currency = $1
       GROUP BY p.account_kind, p.account_subject
     ) per_account`,
    [currency],
  );
  return wholeNumber(result.rows[0], "total");
}

export interface Coverage {
  readonly liabilities: bigint;
  readonly reported: bigint;
  /** True when the money the providers say they hold is at least what we owe to customers. */
  readonly covered: boolean;
  /** How much is missing. Zero when covered. */
  readonly shortfall: bigint;
}

/** Check 5: the providers' own reported balances, added up, must cover everything owed to customers. */
export async function checkCoverage(db: Queryable, reportedByProviders: Money): Promise<Coverage> {
  const liabilities = await customerLiabilities(db, reportedByProviders.currency);
  const reported = reportedByProviders.amount;
  const covered = reported >= liabilities;
  return { liabilities, reported, covered, shortfall: covered ? 0n : liabilities - reported };
}

export interface ProviderBalanceCheck {
  readonly ledger: bigint;
  readonly reported: bigint;
  /** Ledger minus report, after the expected timing difference. Zero when they agree. */
  readonly difference: bigint;
  readonly matches: boolean;
}

/**
 * Check 6: our record of the money at a provider must equal the provider's own report.
 * `expectedInLedgerOnly` is money the ledger already counts that the report does not show yet
 * (found by reconciliation); it is negative when the report is ahead of the ledger.
 */
export async function checkProviderBalance(db: Queryable, provider: string, reported: Money, expectedInLedgerOnly = 0n): Promise<ProviderBalanceCheck> {
  const ledger = await balanceOf(db, { kind: "provider_balance", subject: provider }, reported.currency);
  const difference = ledger - reported.amount - expectedInLedgerOnly;
  return { ledger, reported: reported.amount, difference, matches: difference === 0n };
}
