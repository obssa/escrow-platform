import { err, ok, type Result } from "@escrow/domain";
import { type Entry, entryProblems } from "./entry.js";
import type { InvalidEntry } from "./events.js";

/** Anything that can run SQL: a pg Pool, a pg Client, or a client inside a transaction. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ readonly rows: readonly unknown[] }>;
}

export type PostError =
  /** The entry is malformed or does not balance. Nothing was sent to the database. */
  | InvalidEntry
  /** The idempotency key was already used for a different entry. */
  | { readonly code: "KEY_REUSED" }
  /** The entry would take a held, payable or in-transit balance below zero. */
  | { readonly code: "INSUFFICIENT_BALANCE" };

export interface Posted {
  readonly entryId: bigint;
  /** False when this key had already been posted with the same content and nothing was written. */
  readonly created: boolean;
}

/** Reads a named column from a database row, refusing anything that is not a row. */
export function column(row: unknown, name: string): unknown {
  if (typeof row !== "object" || row === null || !(name in row)) throw new Error(`ledger: the database returned no column ${name}`);
  return (row as Record<string, unknown>)[name];
}

/** Reads a whole-number column. PostgreSQL sends 64-bit and numeric values as strings of digits. */
export function wholeNumber(row: unknown, name: string): bigint {
  const value = column(row, name);
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) throw new Error(`ledger: column ${name} is not a whole number`);
  return BigInt(value);
}

/** Reads a text column. */
export function text(row: unknown, name: string): string {
  const value = column(row, name);
  if (typeof value !== "string") throw new Error(`ledger: column ${name} is not text`);
  return value;
}

function sqlState(error: unknown): { readonly code: unknown; readonly constraint: unknown } {
  if (typeof error !== "object" || error === null) return { code: undefined, constraint: undefined };
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return { code, constraint };
}

/**
 * Writes one entry. This is the only way the application writes to the ledger.
 *
 * It is one SQL statement, so it is all or nothing. Run it on the same connection and in the same
 * transaction as the state change it belongs to. When the result is a failure, or this function
 * throws, the surrounding transaction can no longer commit and must be rolled back.
 *
 * Known refusals come back as a failure. Anything else (a lost connection, a conflict the caller
 * should retry) is thrown unchanged.
 */
export async function post(db: Queryable, entry: Entry): Promise<Result<Posted, PostError>> {
  const problems = entryProblems(entry);
  if (problems.length > 0) return err({ code: "INVALID_ENTRY", problems });

  const postings = entry.postings.map((p) => ({
    kind: p.account.kind,
    subject: p.account.subject,
    direction: p.direction,
    amount: p.amount.amount.toString(),
    currency: p.amount.currency,
  }));

  try {
    const result = await db.query("SELECT posted_entry_id::text AS entry_id, was_created FROM ledger.post($1, $2, $3, $4::jsonb)", [
      entry.idempotencyKey,
      entry.event,
      entry.reference,
      JSON.stringify(postings),
    ]);
    const row = result.rows[0];
    return ok({ entryId: wholeNumber(row, "entry_id"), created: column(row, "was_created") === true });
  } catch (error) {
    const { code, constraint } = sqlState(error);
    if (code === "LG002") return err({ code: "KEY_REUSED" });
    if (code === "23514" && constraint === "balances_not_negative") return err({ code: "INSUFFICIENT_BALANCE" });
    throw error;
  }
}
