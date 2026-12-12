import type { Mode } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import type { VerifiedCallback } from "@escrow/payments";
import type { Json } from "./idempotency.js";
import { traceparent } from "./tracing.js";

/**
 * The outbox and the callback inbox. See docs/02-architecture.md, section 6.
 *
 * Both are tables that workers take rows from. A worker that takes a row holds it for a while
 * (a lease) and gets a token for that lease. If the worker finishes, it marks the row done with its
 * token. If it dies or is too slow, the lease runs out and another worker takes the row with a new
 * token; the first worker's token then no longer counts, so it cannot mark done or set aside a row
 * that someone else is now handling. So a row is handled at least once and a handler must be safe
 * to run twice: every handler in this system is, because every money step has its own
 * idempotency key.
 *
 * Each row belongs to one mode (outbox) or one payment provider (inbox), and a worker takes only
 * its own. A row whose handler keeps failing is set aside for a person after a number of failures,
 * so it can never hold up the rows behind it.
 */

const TABLES = { outbox: "app.outbox", inbox: "app.inbox" } as const;
export type QueueName = keyof typeof TABLES;

const MAX_ERROR_LENGTH = 500;

/* ---- Outbox ---- */

/** A row as held by one worker: its id and the token of this worker's lease. */
export interface Claim {
  readonly id: string;
  readonly lease: string;
}

export interface OutboxMessage extends Claim {
  readonly topic: string;
  readonly payload: Json;
  /** 1 the first time a worker takes it, 2 after one failure or lost lease, and so on. */
  readonly attempts: number;
  /** How many times its handler has failed so far. */
  readonly failures: number;
  /** The trace it was published in, which its handling continues (ADR 0012); null when none was recorded. */
  readonly trace: string | null;
}

/** Adds work to be done after `tx` commits. If `tx` rolls back, the work is never seen by anyone. */
export async function publish(tx: Queryable, mode: Mode, topic: string, payload: Json): Promise<string> {
  const result = await tx.query("INSERT INTO app.outbox (mode, topic, payload, trace) VALUES ($1, $2, $3::jsonb, $4) RETURNING id", [
    mode,
    topic,
    JSON.stringify(payload),
    traceparent(),
  ]);
  return (result.rows[0] as { id: string }).id;
}

/* ---- Inbox ---- */

export interface InboxMessage extends Claim {
  readonly provider: string;
  readonly eventId: string;
  readonly kind: VerifiedCallback["kind"];
  readonly reference: string;
  readonly attempts: number;
  readonly failures: number;
  /** The trace of the request that brought it (ADR 0012). */
  readonly trace: string | null;
}

/** How long a handled callback's bytes are kept before they are forgotten (security audit, S6). Counsel: the period. */
export const KEEP_CALLBACK_BODIES_DAYS = 30;

/**
 * Forgets the bytes of callbacks handled more than 30 days ago, up to `limit` at a time; the row stays, with its
 * provider, event id, kind, reference and times. Never one set aside for a person, who may send it round again (review
 * of #200): it is forgotten 30 days after it is finally handled. Run by the worker.
 */
export async function forgetCallbackBodies(db: Queryable, now: number, limit: number): Promise<number> {
  const forgotten = await db.query(
    `UPDATE app.inbox SET raw_body = NULL WHERE id IN (
       SELECT id FROM app.inbox WHERE raw_body IS NOT NULL AND done_at IS NOT NULL AND dead_at IS NULL AND done_at < to_timestamp($1::float8 / 1000) LIMIT $2)
     RETURNING 1`,
    [now - KEEP_CALLBACK_BODIES_DAYS * 86_400_000, limit],
  );
  return forgotten.rows.length;
}

/**
 * Stores a callback whose signature was already checked. Returns false when this notification
 * was stored before, which is normal: providers repeat themselves.
 */
export async function storeCallback(db: Queryable, provider: string, callback: VerifiedCallback, rawBody: Uint8Array): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO app.inbox (provider, event_id, kind, reference, raw_body, trace) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT ON CONSTRAINT inbox_event_once DO NOTHING RETURNING 1`,
    [provider, callback.eventId, callback.kind, callback.reference, Buffer.from(rawBody), traceparent()],
  );
  return result.rows.length === 1;
}

/* ---- Taking and finishing rows ---- */

/** Takes rows of one owner (a mode or a provider), oldest first. $1 limit, $2 lease seconds, $3 owner, $4 topics. */
const take = (table: string, owner: "mode" | "provider", columns: string, onlyTopics: boolean): string => `
  UPDATE ${table} q
  SET claimed_until = now() + make_interval(secs => $2), attempts = q.attempts + 1, lease = uuidv7()
  WHERE q.id IN (
    SELECT id FROM ${table}
    WHERE ${owner} = $3 AND done_at IS NULL AND available_at <= now() AND (claimed_until IS NULL OR claimed_until <= now())
      ${onlyTopics ? "AND topic = ANY($4)" : ""}
    ORDER BY id
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING ${columns}`;

const byId = <T extends { readonly id: string }>(rows: readonly unknown[]): T[] => (rows as T[]).sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));

/**
 * Takes up to `limit` outbox messages of one mode, oldest first, and holds them for `leaseSeconds`.
 * Two workers never get the same message at the same time. With `topics`, only those topics are taken.
 */
export async function takeOutbox(db: Queryable, mode: Mode, limit: number, leaseSeconds: number, topics?: readonly string[]): Promise<OutboxMessage[]> {
  const columns = "q.id, q.lease, q.topic, q.payload, q.attempts, q.failures, q.trace";
  const result =
    topics === undefined
      ? await db.query(take(TABLES.outbox, "mode", columns, false), [limit, leaseSeconds, mode])
      : await db.query(take(TABLES.outbox, "mode", columns, true), [limit, leaseSeconds, mode, [...topics]]);
  return byId<OutboxMessage>(result.rows);
}

/** Takes up to `limit` stored callbacks from one provider, oldest first, and holds them for `leaseSeconds`. */
export async function takeInbox(db: Queryable, provider: string, limit: number, leaseSeconds: number): Promise<InboxMessage[]> {
  const columns = 'q.id, q.lease, q.provider, q.event_id AS "eventId", q.kind, q.reference, q.attempts, q.failures, q.trace';
  const result = await db.query(take(TABLES.inbox, "provider", columns, false), [limit, leaseSeconds, provider]);
  return byId<InboxMessage>(result.rows);
}

/** Runs one update on a row this worker still holds. False when the lease had run out and another worker has the row. */
async function whileHeld(db: Queryable, queue: QueueName, claim: Claim, set: string, params: readonly unknown[]): Promise<boolean> {
  const result = await db.query(`UPDATE ${TABLES[queue]} SET ${set}, claimed_until = NULL, lease = NULL WHERE id = $1 AND lease = $2 RETURNING 1`, [
    claim.id,
    claim.lease,
    ...params,
  ]);
  return result.rows.length === 1;
}

/** Marks a row as handled. It is never taken again. */
export function finish(db: Queryable, queue: QueueName, claim: Claim): Promise<boolean> {
  return whileHeld(db, queue, claim, "done_at = now()", []);
}

/**
 * Gives a row back after a failure, to be tried again no sooner than `delaySeconds` from now.
 * `errorCode` is a short code such as "PROVIDER_UNAVAILABLE", never a message that could hold personal data.
 */
export function retryLater(db: Queryable, queue: QueueName, claim: Claim, errorCode: string, delaySeconds: number): Promise<boolean> {
  return whileHeld(db, queue, claim, "available_at = now() + make_interval(secs => $3), last_error = $4", [delaySeconds, errorCode.slice(0, MAX_ERROR_LENGTH)]);
}

/** The wait before the next try after a failure: `baseSeconds` doubled for each failure so far, at most an hour. */
export function backoffSeconds(failures: number, baseSeconds: number): number {
  return Math.min(baseSeconds * 2 ** Math.max(0, failures), 3_600);
}

/** Records that a row's handler failed, and gives the row back to be tried again after a growing wait. */
export function failedOnce(db: Queryable, queue: QueueName, claim: Claim, errorCode: string, delaySeconds: number): Promise<boolean> {
  return whileHeld(db, queue, claim, "available_at = now() + make_interval(secs => $3), last_error = $4, failures = failures + 1", [
    delaySeconds,
    errorCode.slice(0, MAX_ERROR_LENGTH),
  ]);
}

/** Sets a row aside for a person. It is never taken again, and it no longer counts as waiting. */
export function setAside(db: Queryable, queue: QueueName, claim: Claim, errorCode: string): Promise<boolean> {
  return whileHeld(db, queue, claim, "done_at = now(), dead_at = now(), last_error = $3, failures = failures + 1", [errorCode.slice(0, MAX_ERROR_LENGTH)]);
}

/** How many rows have been set aside for a person. For dashboards and tests. */
export async function setAsideCount(db: Queryable, queue: QueueName): Promise<number> {
  const result = await db.query(`SELECT count(*)::int AS n FROM ${TABLES[queue]} WHERE dead_at IS NOT NULL`);
  return (result.rows[0] as { n: number }).n;
}

/** How many rows are still waiting to be handled. For dashboards and tests. */
export async function waiting(db: Queryable, queue: QueueName): Promise<number> {
  const result = await db.query(`SELECT count(*)::int AS n FROM ${TABLES[queue]} WHERE done_at IS NULL`);
  return (result.rows[0] as { n: number }).n;
}
