import { err } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { acceptDelivery, markDelivered, setPayoutsPaused } from "../deals/release-flow.js";
import type { Pool } from "../platform/db.js";
import { Metrics, type Sample } from "../platform/metrics.js";
import { allMigrations } from "../platform/migrations.js";
import type { Config } from "./config.js";
import { OBSERVE_FRESH_MS, scrape, serveMetrics } from "./metrics-server.js";
import { observe } from "./observed.js";
import { start } from "./start.js";
import { round, runWorker } from "./worker-loop.js";

/** The measurements (R6; docs/02, section 11): what the database says at a scrape, the port they are served on, the worker's own. */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, key, providerLike } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  sim.topUp({ amount: 1_000_000_000n, currency: "ETB" });
});

afterAll(async () => {
  await db.close();
});

const find = (samples: readonly Sample[], name: string, labels: Readonly<Record<string, string>> = {}): number | undefined =>
  samples.find((sample) => sample.name === name && Object.entries(labels).every(([label, value]) => sample.labels?.[label] === value))?.value;

const noReport = { info: () => undefined, error: () => undefined };
const WHERE = { mode: "test", provider: "simulator" } as const;

describe("what the database says at a scrape", () => {
  it("counts sign-in codes withheld in the last hour, in this mode only (review of #198)", async () => {
    const code = (minutesAgo: number, withheld: boolean, mode = "test") =>
      db.owner.query(
        `INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at, withheld)
         VALUES ($1, '+251911000001', repeat('a', 64), now(), now() - make_interval(mins => $2), $3)`,
        [mode, minutesAgo, withheld],
      );
    await code(5, true);
    await code(30, true);
    await code(90, true);
    await code(5, false);
    await code(5, true, "live");
    expect(find(await observe(db.app, WHERE, Date.now()), "escrow_sign_in_codes_withheld")).toBe(2);
    await db.owner.query("DELETE FROM app.phone_codes WHERE phone = '+251911000001'");
  });

  it("counts nothing open on a new database, with every unfinished state of a payout or refund at zero", async () => {
    const samples = await observe(db.app, WHERE, Date.now());
    expect(samples.filter((sample) => sample.name === "escrow_transfers_open")).toHaveLength(10);
    expect(samples.filter((sample) => sample.name === "escrow_transfers_open").every((sample) => sample.value === 0)).toBe(true);
    expect(find(samples, "escrow_transfers_oldest_seconds", { kind: "refund", state: "SUBMITTED" })).toBe(0);
    expect(find(samples, "escrow_payouts_paused")).toBe(0);
    expect(find(samples, "escrow_funding_paused")).toBe(0);
    expect(find(samples, "escrow_sign_in_codes_withheld")).toBe(0);
    // The queue of notices is the whole server's, shared with the other tests' databases: read, and nearly empty (ADR 0010).
    expect(find(samples, "escrow_notify_queue_usage")).toBeGreaterThanOrEqual(0);
    expect(find(samples, "escrow_notify_queue_usage")).toBeLessThan(0.01);
    expect(find(samples, "escrow_webhook_deliveries_pending")).toBe(0);
    expect(find(samples, "escrow_webhook_deliveries_oldest_seconds")).toBe(0);
    expect(find(samples, "escrow_queue_newest_set_aside_seconds", { queue: "outbox" })).toBeUndefined();
    expect(find(samples, "escrow_queue_set_aside", { queue: "outbox" })).toBe(0);
    expect(find(samples, "escrow_queue_set_aside", { queue: "inbox" })).toBe(0);
    expect(samples.some((sample) => sample.name === "escrow_outbox_waiting" || sample.name === "escrow_inbox_waiting")).toBe(false);
  });

  it("counts a payout waiting to be sent, its message, callbacks, what was set aside and the pause, with how long each has waited", async () => {
    // The outbox and inbox are stamped by the database's clock, payouts by the service's: both are the real time here.
    clock.now = Date.now();
    const { deal, seller, buyer } = await active();
    value(await markDelivered(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id }));
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }));
    // One callback due now and one only later; one message set aside.
    await db.owner.query(
      `INSERT INTO app.inbox (provider, event_id, kind, reference, raw_body, available_at)
       VALUES ('simulator', 'due', 'collection', 'ref-1', '\\x00', now()), ('simulator', 'later', 'collection', 'ref-2', '\\x00', now() + interval '1 hour'),
              ('elsewhere', 'other', 'collection', 'ref-3', '\\x00', now() - interval '1 day')`,
    );
    await db.owner.query("INSERT INTO app.outbox (mode, topic, payload, done_at, dead_at) VALUES ('test', 'payout.send', '{}', now(), now())");
    // A notice for a customer, which nothing sends yet (SMS waits on the owner): not measured.
    await db.owner.query("INSERT INTO app.outbox (mode, topic, payload) VALUES ('test', 'deal.cancelled', '{}')");
    await setPayoutsPaused(context(), "staff_1", true);

    const samples = await observe(db.app, WHERE, Date.now() + 90_000);
    const near90 = (seconds: number | undefined): void => {
      expect(seconds).toBeGreaterThanOrEqual(89);
      expect(seconds).toBeLessThan(150);
    };
    const open = samples.filter((sample) => sample.name === "escrow_transfers_open" && sample.labels?.["kind"] === "payout" && sample.value > 0);
    expect(open.map((sample) => sample.value)).toEqual([1]);
    near90(find(samples, "escrow_transfers_oldest_seconds", { kind: "payout", state: open[0]?.labels?.["state"] as string }));
    expect(find(samples, "escrow_outbox_waiting", { topic: "payout.send" })).toBe(1);
    near90(find(samples, "escrow_outbox_oldest_seconds", { topic: "payout.send" }));
    near90(find(samples, "escrow_outbox_oldest_due_seconds", { topic: "payout.send" }));
    expect(find(samples, "escrow_outbox_waiting", { topic: "deal.cancelled" })).toBeUndefined();
    expect(find(samples, "escrow_inbox_waiting", { provider: "simulator" })).toBe(2);
    // Another provider's callbacks are another process's to take, and to measure.
    expect(find(samples, "escrow_inbox_waiting", { provider: "elsewhere" })).toBeUndefined();
    near90(find(samples, "escrow_inbox_oldest_due_seconds", { provider: "simulator" }));
    expect(find(samples, "escrow_queue_set_aside", { queue: "outbox" })).toBe(1);
    near90(find(samples, "escrow_queue_newest_set_aside_seconds", { queue: "outbox" }));
    expect(find(samples, "escrow_queue_newest_set_aside_seconds", { queue: "inbox" })).toBeUndefined();
    expect(find(samples, "escrow_payouts_paused")).toBe(1);
    expect(find(samples, "escrow_funding_paused")).toBe(0);
    await db.owner.query("UPDATE app.switches SET is_on = true WHERE name = 'funding_paused'");
    expect(find(await observe(db.app, WHERE, Date.now()), "escrow_funding_paused")).toBe(1);
    await db.owner.query("UPDATE app.switches SET is_on = false WHERE name = 'funding_paused'");

    // A message not yet due has not waited at all.
    await db.owner.query("UPDATE app.outbox SET available_at = now() + interval '1 day' WHERE done_at IS NULL AND topic = 'payout.send'");
    expect(find(await observe(db.app, WHERE, Date.now()), "escrow_outbox_oldest_due_seconds", { topic: "payout.send" })).toBe(0);

    // Sent ten minutes later: the time it has been with the provider counts from then, not from when it was made.
    await setPayoutsPaused(context(), "staff_1", false);
    await db.owner.query("UPDATE app.outbox SET available_at = now() WHERE done_at IS NULL AND topic = 'payout.send'");
    clock.now = Date.now() + 600_000;
    await round(context(), { pass: { limit: 50, leaseSeconds: 60, retrySeconds: 0 }, onError: () => undefined }, false);
    const sent = await observe(db.app, WHERE, Date.now() + 630_000);
    expect(find(sent, "escrow_transfers_open", { kind: "payout", state: "SUBMITTED" })).toBe(1);
    const inState = find(sent, "escrow_transfers_oldest_seconds", { kind: "payout", state: "SUBMITTED" }) as number;
    expect(inState).toBeGreaterThanOrEqual(29);
    expect(inState).toBeLessThan(90);

    await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
    clock.now = START;
  });
});

describe("a scrape", () => {
  it("still answers when the database cannot be read, and says so", async () => {
    const errors: string[] = [];
    const broken = { connect: () => Promise.reject(new Error("the database is down")) } as unknown as Pool;
    const scraping = scrape(new Metrics(), broken, WHERE, Date.now, { info: () => undefined, error: (where) => void errors.push(where) });
    const text = await scraping.render();
    scraping.stop();
    expect(text).toContain("escrow_observe_ok 0\n");
    expect(text).toMatch(/escrow_process_resident_memory_bytes \d+\n/);
    expect(text).toMatch(/escrow_event_loop_delay_p99_seconds [\d.e-]+\n/);
    expect(errors).toEqual(["metrics"]);
  });

  it("reads the database once at a time and once in a while, waits for it only so long, and serves the last figures when it cannot", async () => {
    const at = { now: 0 };
    const state = { connects: 0, mode: "up" as "up" | "down" | "hung" };
    const counted = {
      connect: () => {
        state.connects += 1;
        if (state.mode === "down") return Promise.reject(new Error("the database is down"));
        if (state.mode === "hung") return new Promise(() => undefined);
        return db.app.connect();
      },
    } as unknown as Pool;
    const errors: string[] = [];
    const scraping = scrape(new Metrics(), counted, WHERE, () => at.now, { info: () => undefined, error: (where) => void errors.push(where) }, 200);
    // Two scrapes at once: one reading.
    const [first, second] = await Promise.all([scraping.render(), scraping.render()]);
    expect(state.connects).toBe(1);
    for (const text of [first, second]) expect(text).toContain("escrow_observe_ok 1\n");
    // Soon after: the same figures, not read again.
    at.now = OBSERVE_FRESH_MS - 1;
    expect(await scraping.render()).toContain("escrow_payouts_paused ");
    expect(state.connects).toBe(1);
    // Later, with the database down: the last figures, marked as not read.
    at.now = OBSERVE_FRESH_MS;
    state.mode = "down";
    const stale = await scraping.render();
    expect(state.connects).toBe(2);
    expect(stale).toContain("escrow_observe_ok 0\n");
    expect(stale).toContain("escrow_payouts_paused ");
    expect(errors).toEqual(["metrics"]);
    scraping.stop();

    // A database that never answers holds a scrape only until the deadline.
    const hung = scrape(new Metrics(), counted, WHERE, () => at.now, noReport, 50);
    state.mode = "hung";
    const began = Date.now();
    const text = await hung.render();
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(text).toContain("escrow_observe_ok 0\n");
    expect(text).not.toContain("escrow_payouts_paused");
    hung.stop();
  });

  it("is served on a port of its own at /metrics only, with a 500 when it cannot be made, and a port taken stops it", async () => {
    const server = await serveMetrics({ host: "127.0.0.1", port: 0 }, () => Promise.resolve("up 1\n"));
    const base = `http://127.0.0.1:${server.port}`;
    const answer = await fetch(`${base}/metrics`);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(await answer.text()).toBe("up 1\n");
    expect((await fetch(`${base}/metrics/`)).status).toBe(404);
    expect((await fetch(`${base}/metrics`, { method: "POST" })).status).toBe(404);
    await expect(serveMetrics({ host: "127.0.0.1", port: server.port }, () => Promise.resolve(""))).rejects.toThrow(/EADDRINUSE/);
    await server.close();

    const failing = await serveMetrics({ host: "127.0.0.1", port: 0 }, () => Promise.reject(new Error("no")));
    expect((await fetch(`http://127.0.0.1:${failing.port}/metrics`)).status).toBe(500);
    await failing.close();
  });
});

describe("the worker's own measurements", () => {
  const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };

  async function twoRounds(ctx: ReturnType<typeof context>): Promise<{ rounds: number; checked: boolean[] }> {
    const stopping = new AbortController();
    let rounds = 0;
    const checked: boolean[] = [];
    await runWorker(ctx, {
      pass,
      intervalMs: 1,
      pollEveryRounds: 1,
      booksEveryMs: 0,
      signal: stopping.signal,
      onError: () => undefined,
      onRound: () => {
        rounds += 1;
      },
      onBooksChecked: (clean) => void checked.push(clean),
      sleep: () => {
        if (rounds === 2) stopping.abort();
        return Promise.resolve();
      },
    });
    return { rounds, checked };
  }

  it("says when each round ends and how each check of the books went", async () => {
    expect(await twoRounds(context())).toEqual({ rounds: 2, checked: [true, true] });
    // Coverage cannot be checked without the provider's balance: not clean.
    const blind = context({ provider: providerLike({ getBalance: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    expect((await twoRounds(blind)).checked).toEqual([false, false]);
    // Nor when the check itself fails.
    const broken = { connect: () => Promise.reject(new Error("down")), query: () => Promise.reject(new Error("down")) } as unknown as Pool;
    expect((await twoRounds(context({ pool: broken }))).checked).toEqual([false, false]);
    await setPayoutsPaused(context(), "staff_1", false);
  });

  it("goes on with its rounds when a measurement fails, and says so", async () => {
    const stopping = new AbortController();
    const failed: string[] = [];
    let rounds = 0;
    await runWorker(context(), {
      pass,
      intervalMs: 1,
      pollEveryRounds: 1,
      signal: stopping.signal,
      onError: (step) => void failed.push(step),
      onRound: () => {
        rounds += 1;
        throw new Error("a measurement broke");
      },
      sleep: () => {
        if (rounds === 2) stopping.abort();
        return Promise.resolve();
      },
    });
    expect(rounds).toBe(2);
    expect(failed.filter((step) => step === "measurements")).toEqual(["measurements", "measurements"]);
  });
});

describe("the service with a measurements port", () => {
  it("serves what it counted and what the database says, and does not start when the port is taken", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: db.auditUri,
      host: "127.0.0.1",
      port: 0,
      metrics: { host: "127.0.0.1", port: 0 },
      mode: "test",
      workerIntervalMs: 20,
      poolSize: 2,
      handoverCodeSecret: "r".repeat(32),
      handoverCodeSecretPrevious: null,
      accountsSecret: "c".repeat(32),
      accountsSecretPrevious: null,
      payoutFingerprintSecret: "q".repeat(32),
      payoutFingerprintSecretPrevious: null,
      webhookSecretsKey: null,
      webhookSecretsKeyPrevious: null,
      telegram: null,
      trustProxy: [],
      apiClientSecret: null,
      staffClientSecret: null,
      passkeyOrigin: "http://localhost:5173",
      staffPasskeyOrigin: "http://localhost:5174",
      chapa: null,
    };
    const events: string[] = [];
    const running = await start(config, { info: (event) => void events.push(event), error: () => undefined });
    expect(events).toContain("metrics");
    expect((await fetch(`${running.url}/readyz`)).status).toBe(200);
    expect((await fetch(`${running.url}/v1/no-such-thing/1234`)).status).toBe(404);
    const metricsAt = `http://127.0.0.1:${running.metricsPort}/metrics`;
    let text = "";
    // The last round's time is there from the start; the books' first check comes after the first round.
    for (let tries = 0; tries < 100 && !text.includes("escrow_books_check_ok"); tries += 1) {
      text = await (await fetch(metricsAt)).text();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(text).toContain('escrow_http_requests_total{method="GET",route="/readyz",status="200"} 1\n');
    // An address that matches no route is one series, whatever it was: no id reaches the measurements.
    expect(text).toContain('escrow_http_requests_total{method="GET",route="unmatched",status="404"} 1\n');
    expect(text).not.toContain("no-such-thing");
    expect(text).toContain('escrow_http_request_duration_seconds_bucket{method="GET",route="/readyz",le="+Inf"} 1\n');
    expect(text).toContain("escrow_observe_ok 1\n");
    expect(text).toContain("escrow_provider_unavailable 0\n");
    // Every step's failures counted from zero, so the first one is an increase an alert sees.
    expect(text).toContain('escrow_worker_step_failures_total{step="audit"} 0\n');
    expect(text).toContain("escrow_books_last_check_timestamp_seconds ");
    expect(text).toContain("escrow_worker_last_round_timestamp_seconds ");
    expect(text).toMatch(/escrow_books_check_ok [01]\n/);
    // Not served where the API is.
    expect((await fetch(`${running.url}/metrics`)).status).toBe(404);

    await expect(start({ ...config, metrics: { host: "127.0.0.1", port: running.metricsPort as number } }, noReport)).rejects.toThrow(/EADDRINUSE/);
    await running.stop();
    await expect(fetch(metricsAt)).rejects.toThrow();
  });
});
