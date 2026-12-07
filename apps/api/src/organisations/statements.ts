import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { transactFor } from "../platform/db.js";
import { validIdempotencyKey } from "../platform/idempotency.js";
import { type ReadsFrom, readFor } from "../platform/replica.js";
import { type Member, memberMay, type OrgContext, type OrgError, phoneHint } from "./org-flow.js";

/**
 * An organisation's statements and exports (R3 step 7; docs/adr/0006-organisations-and-payment-links.md, section 4).
 * For an owner, admin or finance member ("statements.read"). A statement covers a period of days in Addis Ababa: the
 * deals made in it, and every movement of the organisation's money the ledger recorded in it. Everything is read from
 * the ledger itself, so its totals are the ledger's. Each export is recorded (who, when, which period), since exports
 * are an insider risk (docs/04). Buyers are not named: the organisation sees no more of them here than in the deal.
 */

export const STATEMENT_LIMITS = {
  /** The longest period, in days. */
  days: 366,
  /** The most rows in one export; a longer one is asked for as shorter periods. */
  rows: 10_000,
  /** The exports listed. */
  history: 50,
} as const;

/**
 * The accounts a statement shows: the organisation's money while it is held, owed to it, on its way to it or back to the
 * buyer, and the fee and VAT charged in its deals. The provider's balance and charges are the platform's own, not shown.
 */
export const STATEMENT_ACCOUNTS = ["deal_held", "seller_payable", "payout_in_transit", "refund_in_transit", "owed_back", "fee_revenue", "vat_payable"] as const;
export type StatementAccount = (typeof STATEMENT_ACCOUNTS)[number];

export const EXPORT_KINDS = ["deals", "movements"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export type StatementError = OrgError | { readonly code: "STATEMENT_TOO_LARGE" };

const DAY = 24 * 3_600_000;
const ADDIS = 3 * 3_600_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The period asked for: its days as given, and the instants it starts and ends at (the end not included). */
export interface Period {
  readonly from: string;
  readonly to: string;
  readonly start: number;
  readonly end: number;
}

/** When a day in Addis Ababa starts; null for anything that is not a real day. */
function dayStart(day: string): number | null {
  if (!DATE.test(day)) return null;
  const at = Date.parse(`${day}T00:00:00+03:00`);
  if (Number.isNaN(at) || new Date(at + ADDIS).toISOString().slice(0, 10) !== day) return null;
  return at;
}

/** A period of whole days, both included, of at most a year. */
export function periodOf(from: string, to: string): Period | null {
  const start = dayStart(from);
  const last = dayStart(to);
  if (start === null || last === null || last < start || (last - start) / DAY + 1 > STATEMENT_LIMITS.days) return null;
  return { from, to, start, end: last + DAY };
}

/** One line of the ledger on one of the organisation's accounts. Amounts in santim. */
export interface Movement {
  readonly at: number;
  /** The ledger entry; its lines share it. */
  readonly entry: string;
  readonly dealId: string;
  readonly event: string;
  readonly account: StatementAccount;
  readonly direction: "debit" | "credit";
  readonly amount: string;
}

/** A deal made in the period, with its money under its current terms. Amounts in santim. */
export interface StatementDeal {
  readonly id: string;
  readonly createdAt: number;
  readonly state: string;
  readonly title: string;
  readonly price: string;
  readonly buyerPays: string;
  /** The fee and VAT the organisation pays, as the seller. */
  readonly sellerFee: string;
  readonly sellerReceives: string;
  readonly paymentLinkId: string | null;
}

export interface AccountTotal {
  readonly account: StatementAccount;
  readonly debit: string;
  readonly credit: string;
}

export interface Statement {
  readonly from: string;
  readonly to: string;
  /** Deals made in the period. */
  readonly deals: number;
  /** Ledger lines in the period on the accounts shown. */
  readonly movements: number;
  /** Each account's debits and credits in the period, every account listed. */
  readonly totals: readonly AccountTotal[];
}

/** The ledger references of the organisation's deals: their holdings and payments, each with its deal. $1 and $2. */
const REFERENCES = `SELECT d.id AS deal_id, h.id::text AS ref FROM app.deals d JOIN app.holdings h ON h.deal_id = d.id WHERE d.organisation_id = $1 AND d.mode = $2
   UNION ALL
   SELECT d.id, p.id::text FROM app.deals d JOIN app.payments p ON p.deal_id = d.id WHERE d.organisation_id = $1 AND d.mode = $2`;

/** The organisation's ledger lines in a period: $3 and $4 its start and end, $5 the accounts shown. */
const LINES = `FROM (${REFERENCES}) r
   JOIN ledger.entries e ON e.reference = r.ref
   JOIN ledger.postings p ON p.entry_id = e.id
  WHERE e.posted_at >= ${TS(3)} AND e.posted_at < ${TS(4)} AND p.account_kind = ANY ($5::text[])`;

/** The member's role is checked on the primary; the period is read where reads go (ADR 0011), unless `ctx` has none. */
function withPeriod<T>(
  ctx: OrgContext & ReadsFrom,
  member: Member,
  organisationId: string,
  from: string,
  to: string,
  run: (tx: Queryable, period: Period) => Promise<Result<T, StatementError>>,
): Promise<Result<T, StatementError>> {
  if (!UUID.test(organisationId)) return Promise.resolve(err({ code: "NOT_FOUND" }));
  const period = periodOf(from, to);
  if (period === null) return Promise.resolve(err({ code: "INVALID_REQUEST" }));
  return readFor(
    ctx,
    organisationId,
    (tx) => memberMay(tx, ctx, organisationId, member, "statements.read", "shared"),
    (tx) => run(tx, period),
  );
}

/** A period's statement: how many deals and movements, and each account's totals. Seeing it is not an export. */
export function statementOf(
  ctx: OrgContext & ReadsFrom,
  member: Member,
  organisationId: string,
  input: { readonly from: string; readonly to: string },
): Promise<Result<Statement, StatementError>> {
  return withPeriod(ctx, member, organisationId, input.from, input.to, async (tx, period) => {
    const sums = await tx.query(
      `SELECT p.account_kind AS account, count(*) AS lines,
              coalesce(sum(p.amount) FILTER (WHERE p.direction = 'debit'), 0)::text AS debit,
              coalesce(sum(p.amount) FILTER (WHERE p.direction = 'credit'), 0)::text AS credit
         ${LINES} GROUP BY p.account_kind`,
      [organisationId, ctx.mode, period.start, period.end, STATEMENT_ACCOUNTS],
    );
    const rows = sums.rows as { account: string; lines: string; debit: string; credit: string }[];
    const deals = await tx.query(
      `SELECT count(*) AS deals FROM app.deals WHERE organisation_id = $1 AND mode = $2 AND created_at >= ${TS(3)} AND created_at < ${TS(4)}`,
      [organisationId, ctx.mode, period.start, period.end],
    );
    return ok({
      from: period.from,
      to: period.to,
      deals: Number((deals.rows[0] as { deals: string }).deals),
      movements: rows.reduce((sum, row) => sum + Number(row.lines), 0),
      totals: STATEMENT_ACCOUNTS.map((account): AccountTotal => {
        const row = rows.find((each) => each.account === account);
        return { account, debit: row?.debit ?? "0", credit: row?.credit ?? "0" };
      }),
    });
  });
}

export type Export =
  | { readonly kind: "deals"; readonly from: string; readonly to: string; readonly rows: readonly StatementDeal[] }
  | { readonly kind: "movements"; readonly from: string; readonly to: string; readonly rows: readonly Movement[] };

// The seller's charge (its share of the fee, with VAT) is the price less what it receives: the stored quote keeps only
// the price, fee, VAT, what the buyer pays and what the seller receives.
async function dealRows(tx: Queryable, ctx: OrgContext, organisationId: string, period: Period): Promise<StatementDeal[]> {
  const found = await tx.query(
    `SELECT d.id, ${MS("d.created_at")} AS created_at, d.state, t.document -> 'item' ->> 'title' AS title, d.price::text AS price,
            t.quote -> 'buyerPays' ->> 'amount' AS buyer_pays,
            ((t.quote -> 'price' ->> 'amount')::bigint - (t.quote -> 'sellerReceives' ->> 'amount')::bigint)::text AS seller_fee,
            t.quote -> 'sellerReceives' ->> 'amount' AS seller_receives, d.payment_link_id
       FROM app.deals d JOIN app.deal_terms t ON t.deal_id = d.id AND t.version = d.terms_version
      WHERE d.organisation_id = $1 AND d.mode = $2 AND d.created_at >= ${TS(3)} AND d.created_at < ${TS(4)}
      ORDER BY d.created_at, d.id
      LIMIT ${STATEMENT_LIMITS.rows + 1}`,
    [organisationId, ctx.mode, period.start, period.end],
  );
  return (
    found.rows as {
      id: string;
      created_at: string;
      state: string;
      // Every version of a deal's terms has a title and a stored quote: these are never null.
      title: string;
      price: string;
      buyer_pays: string;
      seller_fee: string;
      seller_receives: string;
      payment_link_id: string | null;
    }[]
  ).map((row) => ({
    id: row.id,
    createdAt: Number(row.created_at),
    state: row.state,
    title: row.title,
    price: row.price,
    buyerPays: row.buyer_pays,
    sellerFee: row.seller_fee,
    sellerReceives: row.seller_receives,
    paymentLinkId: row.payment_link_id,
  }));
}

async function movementRows(tx: Queryable, ctx: OrgContext, organisationId: string, period: Period): Promise<Movement[]> {
  const found = await tx.query(
    `SELECT ${MS("e.posted_at")} AS at, e.id::text AS entry, r.deal_id, e.event, p.account_kind AS account, p.direction, p.amount::text AS amount
       ${LINES}
      ORDER BY e.id, p.line
      LIMIT ${STATEMENT_LIMITS.rows + 1}`,
    [organisationId, ctx.mode, period.start, period.end, STATEMENT_ACCOUNTS],
  );
  return (
    found.rows as { at: string; entry: string; deal_id: string; event: string; account: StatementAccount; direction: "debit" | "credit"; amount: string }[]
  ).map((row) => ({
    at: Number(row.at),
    entry: row.entry,
    dealId: row.deal_id,
    event: row.event,
    account: row.account,
    direction: row.direction,
    amount: row.amount,
  }));
}

/**
 * An export of a period: its deals or its movements, every row, for a file the member downloads. Recorded before it is
 * given; the same idempotency key records it once. A period with more rows than an export holds is refused whole.
 */
export function exportStatement(
  ctx: OrgContext,
  member: Member,
  organisationId: string,
  input: { readonly idempotencyKey: string; readonly kind: ExportKind; readonly from: string; readonly to: string },
): Promise<Result<Export, StatementError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return Promise.resolve(err({ code: "IDEMPOTENCY_KEY_INVALID" }));
  // An export is recorded as it is made: on the primary, in the transaction that reads it.
  const primary: OrgContext = { pool: ctx.pool, mode: ctx.mode, now: ctx.now };
  return withPeriod(primary, member, organisationId, input.from, input.to, async (tx, period): Promise<Result<Export, StatementError>> => {
    const made: Export =
      input.kind === "deals"
        ? { kind: "deals", from: period.from, to: period.to, rows: await dealRows(tx, ctx, organisationId, period) }
        : { kind: "movements", from: period.from, to: period.to, rows: await movementRows(tx, ctx, organisationId, period) };
    if (made.rows.length > STATEMENT_LIMITS.rows) return err({ code: "STATEMENT_TOO_LARGE" });
    const recorded = await tx.query(
      `INSERT INTO app.organisation_exports (organisation_id, member_id, idempotency_key, kind, period_from, period_to, row_count, made_at)
       VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, ${TS(8)})
       ON CONFLICT (organisation_id, member_id, api_key_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [organisationId, member.userId, input.idempotencyKey, made.kind, period.from, period.to, made.rows.length, ctx.now()],
    );
    if (recorded.rows.length === 0) {
      // The same key again: a repeat of the same request is given the file again, as it was recorded once. Any other
      // file or period under it is refused, so every file someone takes away is on the record (ADR 0006, section 4).
      const first = (
        await tx.query(
          `SELECT kind, period_from::text AS period_from, period_to::text AS period_to FROM app.organisation_exports
            WHERE organisation_id = $1 AND member_id = $2 AND api_key_id IS NOT DISTINCT FROM app.acting_key() AND idempotency_key = $3`,
          [organisationId, member.userId, input.idempotencyKey],
        )
      ).rows[0] as { kind: string; period_from: string; period_to: string };
      if (first.kind !== made.kind || first.period_from !== period.from || first.period_to !== period.to) return err({ code: "IDEMPOTENCY_KEY_REUSED" });
    }
    return ok(made);
  });
}

export interface ExportRecord {
  readonly id: string;
  readonly kind: ExportKind;
  readonly from: string;
  readonly to: string;
  readonly rows: number;
  /** Who downloaded it, as the other members recognise them. */
  readonly by: string;
  readonly madeAt: number;
}

/** The newest exports: who downloaded what, and when. For the members who may export. */
export async function listExports(ctx: OrgContext, member: Member, organisationId: string): Promise<Result<readonly ExportRecord[], StatementError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<readonly ExportRecord[], StatementError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "statements.read", "shared");
    if (!may.ok) return may;
    const found = await tx.query(
      `SELECT x.id, x.kind, x.period_from::text AS period_from, x.period_to::text AS period_to, x.row_count, x.member_id, a.phone,
              ${MS("x.made_at")} AS made_at
         FROM app.organisation_exports x LEFT JOIN app.accounts a ON a.id::text = x.member_id AND a.mode = $2
        WHERE x.organisation_id = $1
        ORDER BY x.made_at DESC, x.id DESC
        LIMIT ${STATEMENT_LIMITS.history}`,
      [organisationId, ctx.mode],
    );
    return ok(
      (
        found.rows as {
          id: string;
          kind: ExportKind;
          period_from: string;
          period_to: string;
          row_count: number;
          member_id: string;
          phone: string | null;
          made_at: string;
        }[]
      ).map((row) => ({
        id: row.id,
        kind: row.kind,
        from: row.period_from,
        to: row.period_to,
        rows: row.row_count,
        by: row.phone === null ? row.member_id : phoneHint(row.phone),
        madeAt: Number(row.made_at),
      })),
    );
  });
}
