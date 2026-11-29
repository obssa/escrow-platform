import { isZero, MAX_AMOUNT, type Money, sum } from "@escrow/domain";
import { ACCOUNT_KINDS, type Account, accountName, type Direction } from "./accounts.js";

/**
 * A journal entry: one business event written as two or more postings whose debits equal their credits.
 * See docs/03-domain-and-money.md, section 2.
 */

export interface Posting {
  readonly account: Account;
  readonly direction: Direction;
  /** Always above zero. The direction says which side it is on. */
  readonly amount: Money;
}

export interface Entry {
  /** Posting the same key again writes nothing. Built from the id of the event, for example "funding:pay_123". */
  readonly idempotencyKey: string;
  /** What happened, for example "funding_confirmed". */
  readonly event: string;
  /** The deal or holding this belongs to, for searching. May be empty. */
  readonly reference: string;
  readonly postings: readonly Posting[];
}

export const debit = (account: Account, amount: Money): Posting => ({ account, direction: "debit", amount });
export const credit = (account: Account, amount: Money): Posting => ({ account, direction: "credit", amount });

export const MAX_KEY_LENGTH = 200;
export const MAX_EVENT_LENGTH = 64;
export const MAX_SUBJECT_LENGTH = 100;

/** Mistakes in an entry. An empty list means it may be posted. The database checks the same rules again. */
export function entryProblems(entry: Entry): string[] {
  const found: string[] = [];
  if (entry.idempotencyKey.length < 1 || entry.idempotencyKey.length > MAX_KEY_LENGTH) found.push("idempotency key must be 1 to 200 characters");
  if (entry.event.length < 1 || entry.event.length > MAX_EVENT_LENGTH) found.push("event must be 1 to 64 characters");
  if (entry.reference.length > MAX_SUBJECT_LENGTH) found.push("reference is longer than 100 characters");
  if (entry.postings.length < 2) found.push("an entry needs at least two postings");

  const currencies = new Set<string>();
  for (const [index, posting] of entry.postings.entries()) {
    const line = `posting ${index + 1} (${accountName(posting.account)})`;
    const info = ACCOUNT_KINDS[posting.account.kind];
    if (info.perSubject && posting.account.subject === "") found.push(`${line} needs a subject`);
    if (!info.perSubject && posting.account.subject !== "") found.push(`${line} must not have a subject`);
    if (posting.account.subject.length > MAX_SUBJECT_LENGTH) found.push(`${line} has a subject longer than 100 characters`);
    if (isZero(posting.amount) || posting.amount.amount < 0n || posting.amount.amount > MAX_AMOUNT) found.push(`${line} must have an amount above zero`);
    currencies.add(posting.amount.currency);
  }
  if (currencies.size > 1) found.push("all postings must be in one currency");

  if (found.length === 0) {
    const side = (direction: Direction) => sum(entry.postings.filter((p) => p.direction === direction).map((p) => p.amount));
    const debits = side("debit");
    const credits = side("credit");
    if (!debits.ok || !credits.ok) found.push("the entry total is too large");
    else if (debits.value.amount !== credits.value.amount) found.push(`debits ${debits.value.amount} do not equal credits ${credits.value.amount}`);
  }
  return found;
}
