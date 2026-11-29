import type { Queryable } from "@escrow/ledger";
import type { VerifiedCallback } from "@escrow/payments";
import type { Json } from "./idempotency.js";

/**
 * The outbox and the callback inbox. See docs/02-architecture.md, section 6.
 *
 * Both are tables that workers take rows from. A worker that takes a row holds it for a while
 * (a lease). If the worker finishes, it marks the row done. If it dies, the lease runs out and
 * another worker takes the row. So a row is handled at least once and a handler must be safe
 * to run twice: every handler in this system is, because every money step has its own
 * idempotency key.
 */

const TABLES = { outbox: "app.outbox", inbox: "app.inbox" } as const;
export type QueueName = keyof typeof TABLES;

const MAX_ERROR_LENGTH = 500;

/* ---- Outbox ---- */

export interface OutboxMessage {
  readonly id: string;
  readonly topic: string;
  readonly payload: Json;
  /** 1 the first time a worker takes it, 2 after one failure or lost lease, and so on. */
  readonly attempts: number;
}

/** Adds work to be done after `tx` commits. If `tx` rolls back, the work is never seen by anyone. */
export async function publish(tx: Queryable, topic: string, payload: Json): Promise<string> {
  const result = await tx.query("INSERT INTO app.outbox (topic, payload) VALUES ($1, $2::jsonb) RETURNING id", [topic, JSON.stringify(payload)]);
  return (result.rows[0] as { id: string }).id;
}

/* ---- Inbox ---- */

export interface InboxMessage {
  readonly id: string;
  readonly provider: string;
  readonly eventId: string;
  readonly kind: VerifiedCallback["kind"];
  readonly reference: string;
  readonly attempts: number;
}

/**
 * Stores a callback whose signature was already checked. Returns false when this notification
 * was stored before, which is normal: providers repeat themselves.
 */
export async function storeCallback(db: Queryable, provider: string, callback: VerifiedCallback, rawBody: Uint8Array): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO app.inbox (provider, event_id, kind, reference, raw_body) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ON CONSTRAINT inbox_event_once DO NOTHING RETURNING 1`,
    [provider, callback.eventId, callback.kind, callback.reference, Buffer.from(rawBody)],
  );
  return result.rows.length === 1;
}

/* ---- Taking and finishing rows ---- */

const take = (table: string, columns: string, onlyTopics: boolean): string => `
  UPDATE ${table} q
  SET claimed_until = now() + make_interval(secs => $2), attempts = q.attempts + 1
  WHERE q.id IN (
    SELECT id FROM ${table}
    WHERE done_at IS NULL AND available_at <= now() AND (claimed_until IS NULL OR claimed_until <= now())
      ${onlyTopics ? "AND topic = ANY($3)" : ""}
    ORDER BY id
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING ${columns}`;

/**
 * Takes up to `limit` outbox messages, oldest first, and holds them for `leaseSeconds`.
 * Two workers never get the same message at the same time. With `topics`, only those topics are taken.
 */
export async function takeOutbox(db: Queryable, limit: number, leaseSeconds: number, topics?: readonly string[]): Promise<OutboxMessage[]> {
  const columns = "q.id, q.topic, q.payload, q.attempts";
  const result =
    topics === undefined
      ? await db.query(take(TABLES.outbox, columns, false), [limit, leaseSeconds])
      : await db.query(take(TABLES.outbox, columns, true), [limit, leaseSeconds, [...topics]]);
  return (result.rows as OutboxMessage[]).sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

/** Takes up to `limit` stored callbacks, oldest first, and holds them for `leaseSeconds`. */
export async function takeInbox(db: Queryable, limit: number, leaseSeconds: number): Promise<InboxMessage[]> {
  const result = await db.query(take(TABLES.inbox, 'q.id, q.provider, q.event_id AS "eventId", q.kind, q.reference, q.attempts', false), [limit, leaseSeconds]);
  return (result.rows as InboxMessage[]).sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

/** Marks a row as handled. It is never taken again. */
export async function finish(db: Queryable, queue: QueueName, id: string): Promise<void> {
  await db.query(`UPDATE ${TABLES[queue]} SET done_at = now(), claimed_until = NULL WHERE id = $1`, [id]);
}

/**
 * Gives a row back after a failure, to be tried again no sooner than `delaySeconds` from now.
 * `errorCode` is a short code such as "PROVIDER_UNAVAILABLE", never a message that could hold personal data.
 */
export async function retryLater(db: Queryable, queue: QueueName, id: string, errorCode: string, delaySeconds: number): Promise<void> {
  await db.query(`UPDATE ${TABLES[queue]} SET claimed_until = NULL, available_at = now() + make_interval(secs => $2), last_error = $3 WHERE id = $1`, [
    id,
    delaySeconds,
    errorCode.slice(0, MAX_ERROR_LENGTH),
  ]);
}

/** How many rows are still waiting to be handled. For dashboards and tests. */
export async function waiting(db: Queryable, queue: QueueName): Promise<number> {
  const result = await db.query(`SELECT count(*)::int AS n FROM ${TABLES[queue]} WHERE done_at IS NULL`);
  return (result.rows[0] as { n: number }).n;
}
