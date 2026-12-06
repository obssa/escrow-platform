import { ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { WORK_TOPICS } from "../backoffice/work.js";
import { WORKER_TOPICS } from "../deals/worker.js";
import { type Pool, transactFor } from "../platform/db.js";
import type { Sample } from "../platform/metrics.js";

/**
 * What the database says at the moment of a scrape (docs/02, section 11: the money dashboards): the queues, payouts and
 * refunds on their way, webhook deliveries, and whether payouts are paused. Counts and ages only, by fixed names (a
 * topic, a state, a provider), never by id. Read in one short transaction that may see every organisation's rows
 * (deliveries are kept apart by organisation), with a time limit so a slow database never holds a scrape up.
 *
 * Every query reads through a partial index on what is still open (migration 0068), never a whole table.
 */

/** How long the reading may take before the database stops it. */
export const OBSERVE_LIMIT_MS = 5_000;

/**
 * The outbox's topics that something takes: the worker (payouts, refunds), the bot, and people (the back office's work
 * queue). Notices for customers wait for a sender of their own (SMS, which waits on the owner) and are never taken yet,
 * so they are not measured: their number only grows, and reading them would read more at every scrape.
 */
export const MEASURED_TOPICS: readonly string[] = [...WORKER_TOPICS, "telegram.send", ...Object.keys(WORK_TOPICS)];

/** The states of a payout or refund that is not yet finished. */
const OPEN_STATES = ["QUEUED", "AWAITING_APPROVAL", "APPROVED", "SUBMITTED", "NEEDS_ATTENTION"] as const;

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

export async function observe(pool: Pool, mode: string, nowMs: number): Promise<Sample[]> {
  const samples: Sample[] = [];
  await transactFor(
    pool,
    "*",
    async (tx: Queryable) => {
      await tx.query(`SET LOCAL statement_timeout = ${OBSERVE_LIMIT_MS}`);

      const outbox = await tx.query(
        `SELECT topic, count(*)::int AS n, ${AGE("created_at")} AS oldest,
                ${DUE("available_at")} AS due
           FROM app.outbox WHERE done_at IS NULL AND mode = $2 AND topic = ANY($3::text[]) GROUP BY topic ORDER BY topic`,
        [nowMs, mode, MEASURED_TOPICS],
      );
      for (const row of outbox.rows as (Row & { topic: string })[]) {
        const labels = { topic: row.topic };
        samples.push(
          { name: "escrow_outbox_waiting", help: "Messages not yet done, by topic: for the worker, for customers, or work for people.", labels, value: row.n },
          { name: "escrow_outbox_oldest_seconds", help: "Age of the oldest message not yet done, by topic.", labels, value: row.oldest },
          {
            name: "escrow_outbox_oldest_due_seconds",
            help: "How long the oldest message that is due has waited to be taken, by topic.",
            labels,
            value: row.due,
          },
        );
      }

      const inbox = await tx.query(
        `SELECT provider, count(*)::int AS n, ${AGE("created_at")} AS oldest,
                ${DUE("available_at")} AS due
           FROM app.inbox WHERE done_at IS NULL GROUP BY provider ORDER BY provider`,
        [nowMs],
      );
      for (const row of inbox.rows as (Row & { provider: string })[]) {
        const labels = { provider: row.provider };
        samples.push(
          { name: "escrow_inbox_waiting", help: "Provider callbacks stored and not yet handled, by provider.", labels, value: row.n },
          { name: "escrow_inbox_oldest_due_seconds", help: "How long the oldest due callback has waited to be handled, by provider.", labels, value: row.due },
        );
      }

      const dead = await tx.query(
        `SELECT (SELECT count(*)::int FROM app.outbox WHERE dead_at IS NOT NULL) AS outbox,
                (SELECT count(*)::int FROM app.inbox WHERE dead_at IS NOT NULL) AS inbox`,
      );
      const { outbox: deadOut, inbox: deadIn } = dead.rows[0] as { outbox: number; inbox: number };
      samples.push(
        {
          name: "escrow_queue_set_aside",
          help: "Messages the worker gave up on and set aside for a person, ever.",
          labels: { queue: "outbox" },
          value: deadOut,
        },
        { name: "escrow_queue_set_aside", help: "Messages the worker gave up on and set aside for a person, ever.", labels: { queue: "inbox" }, value: deadIn },
      );

      for (const kind of ["payout", "refund"] as const) {
        const open = await tx.query(
          `SELECT state, count(*)::int AS n, ${AGE("created_at")} AS oldest
             FROM app.${kind}s WHERE state = ANY($2::text[]) GROUP BY state`,
          [nowMs, OPEN_STATES],
        );
        const found = new Map((open.rows as (Row & { state: string })[]).map((row) => [row.state, row]));
        // Every open state, zero when there is none, so an alert on a state sees it go back to zero.
        for (const state of OPEN_STATES) {
          const row = found.get(state);
          const labels = { kind, state };
          samples.push(
            { name: "escrow_transfers_open", help: "Payouts and refunds not yet finished, by state.", labels, value: row?.n ?? 0 },
            { name: "escrow_transfers_oldest_seconds", help: "Age of the oldest payout or refund in each unfinished state.", labels, value: row?.oldest ?? 0 },
          );
        }
      }

      const deliveries = await tx.query(
        `SELECT count(*)::int AS n, ${DUE("next_at")} AS due
           FROM app.webhook_deliveries WHERE state = 'pending'`,
        [nowMs],
      );
      const pending = deliveries.rows[0] as Row;
      samples.push(
        { name: "escrow_webhook_deliveries_pending", help: "Webhook deliveries not yet delivered or given up.", value: pending.n },
        { name: "escrow_webhook_deliveries_oldest_due_seconds", help: "How long the oldest due webhook delivery has waited.", value: pending.due },
      );

      const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'payouts_paused'");
      samples.push({
        name: "escrow_payouts_paused",
        help: "1 while payouts and refunds are paused, by a person or by the books' check.",
        value: (paused.rows[0] as { is_on: boolean }).is_on ? 1 : 0,
      });
      return ok(undefined);
    },
    1,
  );
  return samples;
}
