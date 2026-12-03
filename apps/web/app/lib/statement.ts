/**
 * An organisation's statements (R3 step 7; ADR 0006, section 4): a period's totals on screen, and its deals or ledger
 * movements as a CSV file. The API reads everything from the ledger and records each export; this turns its rows into
 * the file. Amounts stay whole santim until they are written out, digit by digit, never through a floating-point number.
 */

export const STATEMENT_ACCOUNTS = ["deal_held", "seller_payable", "payout_in_transit", "refund_in_transit", "owed_back", "fee_revenue", "vat_payable"] as const;
export type StatementAccount = (typeof STATEMENT_ACCOUNTS)[number];

export const EXPORT_KINDS = ["deals", "movements"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export interface AccountTotal {
  readonly account: StatementAccount;
  readonly debit: string;
  readonly credit: string;
}

/** `GET /v1/orgs/:id/statement`. */
export interface Statement {
  readonly from: string;
  readonly to: string;
  readonly deals: number;
  readonly movements: number;
  readonly totals: readonly AccountTotal[];
}

export interface Movement {
  readonly at: number;
  readonly entry: string;
  readonly dealId: string;
  readonly event: string;
  readonly account: StatementAccount;
  readonly direction: "debit" | "credit";
  readonly amount: string;
}

export interface StatementDeal {
  readonly id: string;
  readonly createdAt: number;
  readonly state: string;
  readonly title: string;
  readonly price: string;
  readonly buyerPays: string;
  readonly sellerFee: string;
  readonly sellerReceives: string;
  readonly paymentLinkId: string | null;
}

/** `POST /v1/orgs/:id/exports`. */
export type Export =
  | { readonly kind: "deals"; readonly from: string; readonly to: string; readonly rows: readonly StatementDeal[] }
  | { readonly kind: "movements"; readonly from: string; readonly to: string; readonly rows: readonly Movement[] };

/** `GET /v1/orgs/:id/exports`. */
export interface ExportRecord {
  readonly id: string;
  readonly kind: ExportKind;
  readonly from: string;
  readonly to: string;
  readonly rows: number;
  readonly by: string;
  readonly madeAt: number;
}

const DAY = 24 * 3_600_000;
const ADDIS = 3 * 3_600_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The longest period the API gives, in days. */
export const MAX_PERIOD_DAYS = 366;

/** A day in Addis Ababa, as YYYY-MM-DD. */
export function addisDay(at: number): string {
  return new Date(at + ADDIS).toISOString().slice(0, 10);
}

function dayStart(day: string): number | null {
  if (!DATE.test(day)) return null;
  const at = Date.parse(`${day}T00:00:00+03:00`);
  return Number.isNaN(at) || addisDay(at) !== day ? null : at;
}

/** A period the API takes: real days, the first not after the last, at most a year. Null otherwise. */
export function periodOf(from: string | null, to: string | null): { readonly from: string; readonly to: string } | null {
  const start = dayStart(from ?? "");
  const last = dayStart(to ?? "");
  if (start === null || last === null || last < start || (last - start) / DAY + 1 > MAX_PERIOD_DAYS) return null;
  return { from: from as string, to: to as string };
}

export const PRESETS = ["thisMonth", "lastMonth", "thisYear"] as const;
export type Preset = (typeof PRESETS)[number];

/** The usual periods, as of `now`: this month so far, last month, this year so far. */
export function presetPeriod(preset: Preset, now: number): { readonly from: string; readonly to: string } {
  const today = addisDay(now);
  const [year, month] = today.split("-").map(Number) as [number, number];
  const pad = (n: number) => String(n).padStart(2, "0");
  if (preset === "thisYear") return { from: `${year}-01-01`, to: today };
  if (preset === "thisMonth") return { from: `${year}-${pad(month)}-01`, to: today };
  const lastYear = month === 1 ? year - 1 : year;
  const lastMonth = month === 1 ? 12 : month - 1;
  // The day before the first of this month.
  const end = addisDay((dayStart(`${year}-${pad(month)}-01`) as number) - DAY);
  return { from: `${lastYear}-${pad(lastMonth)}-01`, to: end };
}

/** Whole santim as birr with two decimals, without grouping: "950000" is "9500.00". Null for anything else. */
export function decimalOf(santim: string): string | null {
  if (!/^-?\d{1,20}$/.test(santim)) return null;
  const negative = santim.startsWith("-");
  const digits = (negative ? santim.slice(1) : santim).padStart(3, "0");
  const whole = digits.slice(0, -2).replace(/^0+(?=\d)/, "");
  return `${negative ? "-" : ""}${whole}.${digits.slice(-2)}`;
}

/** What is left on an account from a period's lines, in santim: credits less debits, as the accounts shown grow. */
export function netOf(total: AccountTotal): string {
  return String(BigInt(total.credit) - BigInt(total.debit));
}

/** A time in Addis Ababa, as a spreadsheet reads it: "2026-12-03 14:05". */
export function stamp(at: number): string {
  return new Date(at + ADDIS).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * One CSV field (RFC 4180): quoted when it holds a comma, quote or line break. Text that a spreadsheet would run as a
 * formula is kept as text with a leading apostrophe: one starting with = + - @ (or their full-width forms), also after
 * spaces, which some importers trim, or with a tab or line break. An item's title is written by people, and an export
 * must never run anything when it is opened (OWASP, CSV injection).
 */
const FORMULA = /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/;

export function csvField(value: string): string {
  const safe = FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** A whole CSV file: a byte-order mark, so spreadsheets read Amharic as UTF-8, then lines ending in CRLF. */
export function csvOf(rows: readonly (readonly string[])[]): string {
  return `﻿${rows.map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}

export interface DealsWords {
  readonly headings: readonly string[];
  readonly state: (state: string) => string;
}

/** The deals export as a file: one line per deal, amounts in birr. */
export function dealsCsv(rows: readonly StatementDeal[], words: DealsWords): string {
  return csvOf([
    words.headings,
    ...rows.map((row) => [
      stamp(row.createdAt),
      row.id,
      words.state(row.state),
      row.title,
      decimalOf(row.price) ?? "",
      decimalOf(row.buyerPays) ?? "",
      decimalOf(row.sellerFee) ?? "",
      decimalOf(row.sellerReceives) ?? "",
      row.paymentLinkId ?? "",
    ]),
  ]);
}

export interface MovementsWords {
  readonly headings: readonly string[];
  readonly event: (event: string) => string;
  readonly account: (account: StatementAccount) => string;
}

/** The movements export as a file: one line per ledger line, its amount under debit or credit. */
export function movementsCsv(rows: readonly Movement[], words: MovementsWords): string {
  return csvOf([
    words.headings,
    ...rows.map((row) => {
      const amount = decimalOf(row.amount) ?? "";
      return [
        stamp(row.at),
        row.entry,
        row.dealId,
        words.event(row.event),
        words.account(row.account),
        row.direction === "debit" ? amount : "",
        row.direction === "credit" ? amount : "",
      ];
    }),
  ]);
}

/** The file's name: what it holds and its period. */
export function exportFileName(kind: ExportKind, from: string, to: string): string {
  return `statement-${kind}-${from}-to-${to}.csv`;
}

export function exportKindOf(value: unknown): ExportKind | null {
  return (EXPORT_KINDS as readonly unknown[]).includes(value) ? (value as ExportKind) : null;
}

/** Whether the role may see statements and export them (the API's "statements.read"). */
export function mayExport(role: string): boolean {
  return role === "owner" || role === "admin" || role === "finance";
}
