import { ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { WORK_TOPICS } from "../backoffice/work.js";
import { WORKER_TOPICS } from "../deals/worker.js";
import { type Pool, transactFor } from "../platform/db.js";
import type { Sample } from "../platform/metrics.js";

/**
 * What the database says at the moment of a scrape (docs/02, section 11: the money dashboards): the queues, payouts and
 * refunds on their way, webhook deliveries, and whether payouts are paused. Counts and ages only, by fixed names (a
 * topic, a state, a provider), never by id. Read in one short, read-only transaction that may see every organisation's
 * rows (deliveries are kept apart by organisation), each statement with a time limit; the scrape puts a limit on the
 * whole (metrics-server.ts). Only this process's mode, and callbacks of its own provider, which no other process takes.
 *
 * Every query reads through a partial index on what is still open (migration 0068), never a whole table.
 */

/** How long one statement of the reading may take before the database stops it. */
export const OBSERVE_STATEMENT_MS = 2_000;

/**
 * The outbox's topics that something takes: the worker (payouts, refunds), the bot, and people (the back office's work
 * queue). Notices for customers wait for a sender of their own (SMS, which waits on the owner) and are never taken yet,
 * so they are not measured: their number only grows, and reading them would read more at every scrape.
 */
export const MEASURED_TOPICS: readonly string[] = [...WORKER_TOPICS, "telegram.send", ...Object.keys(WORK_TOPICS)];

/** The states of a payout or refund that is not yet finished. */
export const OPEN_STATES: readonly string[] = ["QUEUED", "AWAITING_APPROVAL", "APPROVED", "SUBMITTED", "NEEDS_ATTENTION"];

interface Row {
  readonly n: number;
  readonly oldest: number;
  readonly due: number;
}

/** Seconds from the earliest of a time column (of the rows `filter` keeps) to `nowMs` in `$1`; 0 when there is none. */
const AGE = (column: string, filter = "true"): string =>
  `coalesce(greatest(0, $1::float8 / 1000 - extract(epoch FROM min(${column}) FILTER (WHERE ${filter}))::float8), 0)::float8`;

/** Of a time column: only the rows whose time has come, so their wait counts and a later retry's does not. */
const DUE = (column: string): string => AGE(column, `${column} <= to_timestamp($1::float8 / 1000)`);

/** Seconds a payout or refund has been in its current state: since the last event that put it there, else since made. */
const IN_STATE = (kind: "payout" | "refund"): string =>
  `coalesce(greatest(0, $1::float8 / 1000 - extract(epoch FROM min(coalesce(
     (SELECT max(e.at) FROM app.${kind}_events e WHERE e.${kind}_id = t.id AND e.to_state = t.state), t.created_at)))::float8), 0)::float8`;

export async function observe(pool: Pool, where: { readonly mode: string; readonly provider: string }, nowMs: number): Promise<Sample[]> {
  const samples: Sample[] = [];
  await transactFor(
    pool,
    "*",
    async (tx: Queryable) => {
      await tx.query(`SET TRANSACTION READ ONLY; SET LOCAL statement_timeout = ${OBSERVE_STATEMENT_MS}`);

      const outbox = await tx.query(
        `SELECT topic, count(*)::int AS n, ${AGE("created_at")} AS oldest,
                ${DUE("available_at")} AS due
           FROM app.outbox WHERE done_at IS NULL AND mode = $2 AND topic = ANY($3::text[]) GROUP BY topic ORDER BY topic`,
        [nowMs, where.mode, MEASURED_TOPICS],
      );
      for (const row of outbox.rows as (Row & { topic: string })[]) {
        const labels = { topic: row.topic };
        samples.push(
          { name: "escrow_outbox_waiting", help: "Messages not yet done, by topic: for the worker, for customers, or work for people.", labels, value: row.n },
          { name: "escrow_outbox_oldest_seconds", help: "Age of the oldest message not yet done, by topic.", labels, value: row.oldest },
          {
            name: "escrow_outbox_oldest_due_seconds",
            help: "How long the oldest message that is due has waited to be taken, by topic: since it was last put off, so it grows only while nothing takes it.",
            labels,
            value: row.due,
          },
        );
      }

      const inbox = await tx.query(
        `SELECT provider, count(*)::int AS n, ${AGE("created_at")} AS oldest,
                ${DUE("available_at")} AS due
           FROM app.inbox WHERE done_at IS NULL AND provider = $2 GROUP BY provider`,
        [nowMs, where.provider],
      );
      for (const row of inbox.rows as (Row & { provider: string })[]) {
        const labels = { provider: row.provider };
        samples.push(
          { name: "escrow_inbox_waiting", help: "Provider callbacks stored and not yet handled, by provider.", labels, value: row.n },
          { name: "escrow_inbox_oldest_due_seconds", help: "How long the oldest due callback has waited to be handled, by provider.", labels, value: row.due },
        );
      }

      for (const queue of ["outbox", "inbox"] as const) {
        const dead = await tx.query(`SELECT count(*)::int AS n, extract(epoch FROM max(dead_at))::float8 AS at FROM app.${queue} WHERE dead_at IS NOT NULL`);
        // Not greatest() in SQL: it skips a null, so an empty queue would read as one set aside just now.
        const { n, at } = dead.rows[0] as { n: number; at: number | null };
        const newest = at === null ? null : Math.max(0, nowMs / 1000 - at);
        const labels = { queue };
        samples.push({ name: "escrow_queue_set_aside", help: "Messages the worker gave up on, now set aside for a person.", labels, value: n });
        // Only when there is one: the alert asks whether one was set aside lately (a count goes down when one is retried).
        if (newest !== null)
          samples.push({
            name: "escrow_queue_newest_set_aside_seconds",
            help: "How long ago the newest message set aside was set aside.",
            labels,
            value: newest,
          });
      }

      for (const kind of ["payout", "refund"] as const) {
        const open = await tx.query(
          `SELECT t.state, count(*)::int AS n, ${IN_STATE(kind)} AS oldest
             FROM app.${kind}s t WHERE t.state = ANY($2::text[]) GROUP BY t.state`,
          [nowMs, OPEN_STATES],
        );
        const found = new Map((open.rows as (Row & { state: string })[]).map((row) => [row.state, row]));
        // Every open state, zero when there is none, so an alert on a state sees it go back to zero.
        for (const state of OPEN_STATES) {
          const row = found.get(state);
          const labels = { kind, state };
          samples.push(
            { name: "escrow_transfers_open", help: "Payouts and refunds not yet finished, by state.", labels, value: row?.n ?? 0 },
            {
              name: "escrow_transfers_oldest_seconds",
              help: "How long the longest-waiting payout or refund has been in each unfinished state.",
              labels,
              value: row?.oldest ?? 0,
            },
          );
        }
      }

      const deliveries = await tx.query(
        `SELECT count(*)::int AS n, ${AGE("made_at")} AS oldest FROM app.webhook_deliveries WHERE state = 'pending' AND mode = $2`,
        [nowMs, where.mode],
      );
      const pending = deliveries.rows[0] as Row;
      samples.push(
        { name: "escrow_webhook_deliveries_pending", help: "Webhook deliveries not yet delivered or given up.", value: pending.n },
        { name: "escrow_webhook_deliveries_oldest_seconds", help: "Age of the oldest webhook delivery not yet delivered or given up.", value: pending.oldest },
      );

      const switches = await tx.query("SELECT name, is_on FROM app.switches WHERE name IN ('payouts_paused', 'funding_paused')");
      const on = new Map((switches.rows as { name: string; is_on: boolean }[]).map((row) => [row.name, row.is_on]));
      samples.push(
        {
          name: "escrow_payouts_paused",
          help: "1 while payouts and refunds are paused, by a person or by the books' check.",
          value: on.get("payouts_paused") === true ? 1 : 0,
        },
        // A pause answers 409, not a server error, so the error-rate alert never sees it (review of #181).
        { name: "escrow_funding_paused", help: "1 while new payments are paused by a person.", value: on.get("funding_paused") === true ? 1 : 0 },
      );

      // Sign-in codes withheld in the last hour: the hourly ceiling is reached, so people new to us get no code, and
      // the answer does not say so (security audit, S4; review of #198).
      const withheld = await tx.query(
        `SELECT count(*)::int AS n FROM app.phone_codes
          WHERE mode = $2 AND withheld AND created_at > to_timestamp($1::float8 / 1000) - interval '1 hour'`,
        [nowMs, where.mode],
      );
      samples.push({
        name: "escrow_sign_in_codes_withheld",
        help: "Sign-in codes withheld in the last hour because the hourly ceiling was reached: numbers without an account got no SMS.",
        value: (withheld.rows[0] as { n: number }).n,
      });

      // How full PostgreSQL's queue of notices is (live deal status, ADR 0010). A listener that stops reading lets it fill;
      // full, every write that would notify fails, payments and payouts among them (review of #191).
      const queue = await tx.query("SELECT pg_notification_queue_usage()::float8 AS used");
      samples.push({
        name: "escrow_notify_queue_usage",
        help: "How full the database's queue of notices for live deal status is, from 0 to 1.",
        value: (queue.rows[0] as { used: number }).used,
      });
      return ok(undefined);
    },
    1,
  );
  return samples;
}
