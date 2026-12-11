import { lookup } from "node:dns/promises";
import { PLACEHOLDER_RULE_SET } from "@escrow/domain";
import { migrate } from "@escrow/ledger";
import { BREAKER_DEFAULTS, guarded } from "@escrow/payments";
import pg from "pg";
import { pinsOnOtherKeys } from "../accounts/account-flow.js";
import { either, sessionAuthenticator } from "../accounts/authenticator.js";
import { BOOKS_CHECK_MS } from "../deals/books.js";
import { handoverCodesOpenBefore } from "../deals/handover-flow.js";
import { payoutsOnOtherKeys } from "../deals/release-flow.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer, type ServerContext } from "../http/server.js";
import { keyFingerprint } from "../platform/key-fingerprint.js";
import { LIVE_CHANNEL, listenForChanges } from "../platform/live.js";
import { LoggableError } from "../platform/loggable.js";
import { Metrics } from "../platform/metrics.js";
import { allMigrations } from "../platform/migrations.js";
import { databaseLimiter } from "../platform/rate-limits.js";
import { followReplica, sqlPositions } from "../platform/replica.js";
import { telegramClient } from "../platform/telegram-client.js";
import { tracedProvider } from "../platform/traced-provider.js";
import { type Exporter, otlpExporter, startTracing, stopTracing } from "../platform/tracing.js";
import { httpsTransport } from "../platform/webhook-transport.js";
import { linksOnOtherKeys } from "../staff/staff-flow.js";
import { databasePacer } from "../telegram/pace.js";
import type { Config } from "./config.js";
import { checkLogins, loginProblems, statementsUnbounded } from "./logins.js";
import { type MetricsServer, scrape, serveMetrics } from "./metrics-server.js";
import { chapaReport, chapaSandbox, createSandbox } from "./sandbox.js";
import { runWorker, WORKER_STEPS } from "./worker-loop.js";

/**
 * Starts the service: the HTTP server and the background worker, in one process.
 *
 * Only test mode exists so far. It runs against a real database, with the simulated payment
 * provider and the placeholder rule set. Nothing here can touch real money.
 */

const STEP_FAILURES = "escrow_worker_step_failures_total";
const STEP_FAILURES_HELP = "Failures in the worker's steps, by step.";
const LAST_ROUND = "escrow_worker_last_round_timestamp_seconds";
const LAST_ROUND_HELP = "When the worker last finished a round (the start, before its first).";
const BOOKS_AT = "escrow_books_last_check_timestamp_seconds";
const BOOKS_AT_HELP = "When the books were last checked (the start, before the first check).";
const PROVIDER_DOWN = "escrow_provider_unavailable";
const PROVIDER_DOWN_HELP = "1 while the payment provider's circuit breaker is open: calls answer unavailable without reaching it.";

export interface Reporter {
  /** Something worth knowing happened, such as "listening". Never personal data. */
  info(event: string, details?: Readonly<Record<string, string | number>>): void;
  /** Something went wrong in the named place. */
  error(where: string, error: unknown): void;
}

/** What the provider's circuit breaker opening or closing changes: the measurement its alert reads, and a log line. */
export function watchProvider(metrics: Metrics, report: Pick<Reporter, "info">): (open: boolean) => void {
  metrics.set(PROVIDER_DOWN, PROVIDER_DOWN_HELP, {}, 0);
  return (open) => {
    metrics.set(PROVIDER_DOWN, PROVIDER_DOWN_HELP, {}, open ? 1 : 0);
    report.info(open ? "provider_unavailable" : "provider_answering");
  };
}

export interface Running {
  /** Where the server is listening, for example "http://127.0.0.1:8080". */
  readonly url: string;
  /** The port the measurements are served on (METRICS_PORT), or null. */
  readonly metricsPort: number | null;
  /** Stops taking requests, lets the round in progress finish, and closes the database connections. */
  stop(): Promise<void>;
}

/**
 * How long the audit check's connection may take to connect, and a check to answer, before the worker gives up on it
 * for that round (review of #105): an address that drops packets must not hold sealing and the rest of the round back.
 * Client-side limits, which a pooler in transaction mode allows.
 */
export const AUDIT_CHECK_LIMITS = { connectMs: 10_000, queryMs: 120_000 } as const;

/** The measurements' own connection: it gives up quickly, and a scrape gives up sooner still (metrics-server.ts). */
export const OBSERVE_LIMITS = { connectMs: 2_000, queryMs: 5_000 } as const;
/** A replica's reads, and its checks: one that hangs fails them, never holds a request or the follower for ever. */
export const REPLICA_LIMITS = { connectMs: 2_000, queryMs: 30_000 } as const;
export const REPLICA_CHECK_LIMITS = { connectMs: 2_000, queryMs: 2_000 } as const;

/** The application's connection pool. A connection that breaks while idle is reported and replaced; it must never crash the process. */
export function connect(
  config: Pick<Config, "databaseUrl" | "poolSize">,
  report: Reporter,
  limits?: { readonly connectMs: number; readonly queryMs: number },
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.poolSize,
    // A connection whose other end is gone (a failover, a cut link) is noticed, not waited on (review of #192).
    keepAlive: true,
    ...(limits === undefined ? {} : { connectionTimeoutMillis: limits.connectMs, query_timeout: limits.queryMs }),
  });
  pool.on("error", (error) => report.error("database_pool", error));
  return pool;
}

/**
 * Follows the replica at `url` (ADR 0011): its reads on a pool of their own, its lag measured on one connection to each
 * side, so a busy pool is never counted as lag, and its login checked before it is first used (review of #192).
 */
function followReplicaOf(url: string, config: Pick<Config, "databaseUrl" | "poolSize">, primary: pg.Pool, metrics: Metrics, report: Reporter) {
  const replica = connect({ databaseUrl: url, poolSize: config.poolSize }, report, REPLICA_LIMITS);
  const checkPrimary = connect({ databaseUrl: config.databaseUrl, poolSize: 1 }, report, REPLICA_CHECK_LIMITS);
  const checkReplica = connect({ databaseUrl: url, poolSize: 1 }, report, REPLICA_CHECK_LIMITS);
  const reads = followReplica({
    primary,
    replica,
    positions: sqlPositions(checkPrimary, checkReplica),
    admit: () => loginProblems(checkReplica, "app"),
    report: (state) => {
      metrics.set("escrow_replica_in_use", "1 while reads for dashboards, lists and statements go to the replica.", {}, state.inUse ? 1 : 0);
      // Not a number while it cannot be measured: an old figure would look current.
      metrics.set("escrow_replica_lag_seconds", "How far the replica was behind the primary at its last check.", {}, (state.lagMs ?? Number.NaN) / 1000);
    },
    log: report,
  });
  return {
    reads,
    close: async () => {
      await reads.close();
      await Promise.all([replica.end(), checkPrimary.end(), checkReplica.end()]);
    },
  };
}

/** Starts tracing to a collector (ADR 0012): each span it cannot send is counted by why. */
function tracesTo(traces: NonNullable<Config["traces"]>, metrics: Metrics, report: Reporter): Exporter {
  const exporter = otlpExporter({
    endpoint: traces.endpoint,
    service: traces.service,
    dropped: (count, why) =>
      metrics.count("escrow_trace_spans_dropped_total", "Spans not sent: the queue was full, or the collector did not take them.", { why }, count),
    log: report,
  });
  startTracing(exporter, traces.sampleRatio);
  return exporter;
}

/** How many items the worker handles at once on a pool of this size: half of it, between 1 and 8. */
export function workerConcurrency(poolSize: number): number {
  return Math.max(1, Math.min(8, Math.floor(poolSize / 2)));
}

export async function start(config: Config, report: Reporter): Promise<Running> {
  // Migrating at start-up is for the sandbox and the tests only: a deployment runs `pnpm migrate` as its own job, so the
  // serving process never holds the owner's login (security review, 1 Dec 2026), and live mode will refuse it.
  if (config.migrationDatabaseUrl !== null) {
    const owner = new pg.Client({ connectionString: config.migrationDatabaseUrl });
    await owner.connect();
    try {
      const applied = await migrate(owner, allMigrations());
      report.info("migrated", { applied: applied.length });
    } finally {
      await owner.end();
    }
  }

  const pool = connect(config, report);
  // The audit check's own login: only it may run the check (docs/03, section 9). One connection is enough.
  const auditPool = config.auditDatabaseUrl === null ? null : connect({ databaseUrl: config.auditDatabaseUrl, poolSize: 1 }, report, AUDIT_CHECK_LIMITS);
  // The logins are what they should be, or the service does not start (security review, 1 Dec 2026).
  try {
    await checkLogins(pool, auditPool, [
      ...(config.liveDatabaseUrl === undefined ? [] : [["LIVE_DATABASE_URL", config.liveDatabaseUrl] as const]),
      ...(config.readReplicaUrl === undefined ? [] : [["READ_REPLICA_URL", config.readReplicaUrl] as const]),
    ]);
  } catch (error) {
    await pool.end();
    await auditPool?.end();
    throw error;
  }
  // A query outside a transaction is bounded only by the login's own statement_timeout (S6). Told of, not refused, so a
  // local database made before init.sql set it still starts.
  if (await statementsUnbounded(pool))
    report.error(
      "statement_timeout",
      new LoggableError("the DATABASE_URL login has no statement_timeout: set one with ALTER ROLE <login> SET statement_timeout = '30s'"),
    );
  // The measurements, and their own port when one is set (docs/02, section 11). A port that cannot be had stops the start.
  const now = (): number => Date.now();
  const metrics = new Metrics();
  const providerChanged = watchProvider(metrics, report);
  // Every series an alert reads exists from the start (review of #173): a counter at 0, so its first failure is an
  // increase; the worker's and the books' times at the start, so a first round or check that never ends is seen.
  for (const step of WORKER_STEPS) metrics.count(STEP_FAILURES, STEP_FAILURES_HELP, { step }, 0);
  metrics.set(LAST_ROUND, LAST_ROUND_HELP, {}, Date.now() / 1000);
  metrics.set(BOOKS_AT, BOOKS_AT_HELP, {}, Date.now() / 1000);
  if (auditPool === null) report.error("audit_check", new LoggableError("AUDIT_DATABASE_URL is not set: the audit log is sealed and watched, but not checked"));
  // Worked out now, not on the first payout sent with the key held under its locks (review of #97).
  for (const key of [config.payoutFingerprintSecret, config.payoutFingerprintSecretPrevious]) if (key !== null) keyFingerprint(key, "payout");

  const chapa = chapaSandbox(config, pool);
  const sandbox = createSandbox(now, chapa);
  if (chapa !== null) report.info("payment_provider", chapaReport(chapa));
  // The database's figures are read on a connection of their own, never one the money steps need (review of #173).
  const observePool = config.metrics === null ? null : connect({ databaseUrl: config.databaseUrl, poolSize: 1 }, report, OBSERVE_LIMITS);
  const scraping = scrape(metrics, observePool ?? pool, { mode: config.mode, provider: sandbox.provider.code }, now, report);
  let metricsServer: MetricsServer | null = null;
  if (config.metrics !== null)
    try {
      metricsServer = await serveMetrics(config.metrics, scraping.render);
    } catch (error) {
      scraping.stop();
      await observePool?.end();
      await pool.end();
      await auditPool?.end();
      throw error;
    }
  // Traces (ADR 0012), sent to a collector when one is set; a span that cannot be sent is dropped and counted.
  const exporter = config.traces === undefined ? null : tracesTo(config.traces, metrics, report);
  // A replica for dashboards, lists and statements (ADR 0011): used while it is less than two seconds behind the primary.
  const replica = config.readReplicaUrl === undefined ? null : followReplicaOf(config.readReplicaUrl, config, pool, metrics, report);
  const reads = replica?.reads ?? null;
  const ctx: ServerContext = {
    pool,
    ...(reads === null ? {} : { reads }),
    // Counted in the database, so every process of the service shares the limits (R6).
    limiter: databaseLimiter(pool),
    // Telegram's limits, kept by every worker together by the database's clock (ADR 0009).
    pacer: databasePacer(pool),
    ruleSets: [PLACEHOLDER_RULE_SET],
    mode: config.mode,
    now,
    parties: sandbox.parties,
    // Behind a circuit breaker: in an outage, calls answer "unavailable" at once instead of each waiting out its limit.
    // Its wait is timed by a clock that never goes back, whatever is done to the wall clock (review of #175).
    // Each call traced (ADR 0012), outside the breaker, so a call it answers at once is traced too.
    provider: tracedProvider(guarded(sandbox.provider, { ...BREAKER_DEFAULTS, now: () => performance.now(), onChange: providerChanged })),
    destinations: sandbox.destinations,
    sms: sandbox.sms,
    secrets: {
      handoverCode: config.handoverCodeSecret,
      handoverCodePrevious: config.handoverCodeSecretPrevious,
      accounts: config.accountsSecret,
      ...(config.accountsSecretPrevious === null ? {} : { accountsPrevious: config.accountsSecretPrevious }),
      payoutFingerprint: config.payoutFingerprintSecret,
      ...(config.payoutFingerprintSecretPrevious === null ? {} : { payoutFingerprintPrevious: config.payoutFingerprintSecretPrevious }),
    },
    telegram: {
      botToken: config.telegram?.botToken ?? null,
      webhookSecret: config.telegram?.webhookSecret ?? null,
      botUsername: config.telegram?.botUsername ?? null,
      webOrigin: config.passkeyOrigin,
      call:
        config.telegram === null
          ? () => Promise.resolve({ ok: false, status: 0, retryAfterSeconds: null, description: "OFF" })
          : telegramClient(config.telegram.botToken),
    },
    webhooks: {
      secretsKey: config.webhookSecretsKey,
      previousSecretsKey: config.webhookSecretsKeyPrevious,
      resolve: async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((found) => found.address),
      send: httpsTransport(),
    },
    passkeys: { origin: config.passkeyOrigin, rpID: new URL(config.passkeyOrigin).hostname, rpName: "Escrow" },
    staffPasskeys: { origin: config.staffPasskeyOrigin, rpID: new URL(config.staffPasskeyOrigin).hostname, rpName: "Escrow" },
  };

  // Live deal status (ADR 0010): one connection that listens for deals' changes, for every page this process streams to.
  // It proves it hears by a notice of its own, sent through the service's pool, at start and every minute; one that does
  // not hear it (through a pool in transaction mode, or half-open) is dropped, and pages check by themselves meanwhile.
  const live = listenForChanges({
    connectionString: config.liveDatabaseUrl ?? config.databaseUrl,
    notify: (payload) => pool.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, payload]),
    report: (event, error) =>
      event === "live_deaf"
        ? report.error(
            "live",
            new LoggableError(
              "a notice sent through DATABASE_URL was not heard: LIVE_DATABASE_URL must reach the same PostgreSQL, not through a pool in transaction mode",
            ),
          )
        : error === undefined
          ? report.info(event)
          : report.error(event, error),
  });
  const app = buildServer({
    ctx,
    metrics,
    live,
    // The headers that name the caller, and the routes that trust whoever calls, only in the local sandbox (S1).
    auth: config.insecureLocalSandbox === true ? either(testAuthenticator(), sessionAuthenticator(ctx)) : sessionAuthenticator(ctx),
    testRoutes: config.insecureLocalSandbox === true ? [...sandbox.routes, ...sandbox.insecureRoutes] : sandbox.routes,
    ...(config.insecureLocalSandbox === true ? { localOnly: true } : {}),
    onError: (error) => report.error("request", error),
    trustProxy: config.trustProxy,
    ...(config.apiClientSecret === null ? {} : { webClientSecret: config.apiClientSecret }),
    ...(config.staffClientSecret === null ? {} : { officeClientSecret: config.staffClientSecret }),
  });
  const url = await app.listen({ host: config.host, port: config.port });

  const stopping = new AbortController();
  const worker = runWorker(ctx, {
    // The API and the worker share one pool: the worker uses at most half of it, so requests are never starved.
    pass: { limit: 50, leaseSeconds: 60, retrySeconds: 5, concurrency: workerConcurrency(config.poolSize) },
    intervalMs: config.workerIntervalMs,
    pollEveryRounds: 10,
    booksEveryMs: BOOKS_CHECK_MS,
    signal: stopping.signal,
    onError: (step, error) => {
      metrics.count(STEP_FAILURES, STEP_FAILURES_HELP, { step });
      report.error(`worker.${step}`, error);
    },
    onRound: () => metrics.set(LAST_ROUND, LAST_ROUND_HELP, {}, Date.now() / 1000),
    onBooksChecked: (clean) => {
      metrics.set("escrow_books_check_ok", "1 when the books' last check found nothing wrong.", {}, clean ? 1 : 0);
      metrics.set(BOOKS_AT, BOOKS_AT_HELP, {}, Date.now() / 1000);
    },
    // The audit log's newest hash, into the service's own log: kept outside the database, it shows a rewritten chain.
    onSealed: (head) => report.info("audit_head", { hash: head.hash, seals: head.seals }),
    beforeRound: () => sandbox.pump(ctx),
    ...(auditPool === null ? {} : { auditChecker: auditPool }),
  });
  const startedAt = Date.now();
  report.info("listening", { url, mode: config.mode });
  if (metricsServer !== null) report.info("metrics", { port: metricsServer.port });
  // Say how many PINs and staff links were made with another accounts key, while a previous key is kept or whenever
  // there are any: the previous key may be dropped only at zero, and without it they no longer work (review of #99).
  // Only reports: the service is already running, and stays so, whichever fails.
  for (const [name, count] of [
    ["pins_on_previous_key", () => pinsOnOtherKeys(ctx)],
    ["staff_links_on_previous_key", () => linksOnOtherKeys(ctx)],
  ] as const)
    try {
      const n = await count();
      if (n > 0 || config.accountsSecretPrevious !== null) report.info(name, { count: n });
    } catch (error) {
      report.error(name, error);
    }
  // While the previous handover key is kept, say how many open codes were given out before this start: once a start-up
  // after the change reports 0, the previous key may go (review of #200).
  if (config.handoverCodeSecretPrevious !== null)
    try {
      report.info("handover_codes_open_from_before", { count: await handoverCodesOpenBefore(ctx, startedAt) });
    } catch (error) {
      report.error("handover_codes_open_from_before", error);
    }
  // Say how many payouts not yet paid were first sent under another payout fingerprint key, while a previous key is
  // kept or whenever there are any: the previous key may be dropped only at zero, and without it they go to a person.
  try {
    const count = await payoutsOnOtherKeys(ctx);
    if (count > 0 || config.payoutFingerprintSecretPrevious !== null) report.info("payouts_on_previous_key", { count });
  } catch (error) {
    report.error("payouts_on_previous_key", error);
  }

  return {
    url,
    metricsPort: metricsServer?.port ?? null,
    stop: async () => {
      stopping.abort();
      await metricsServer?.close();
      scraping.stop();
      await app.close();
      await live.close();
      await worker;
      await replica?.close();
      stopTracing();
      await pool.end();
      await auditPool?.end();
      await observePool?.end();
      // What is left is sent before the process ends, with the database already let go: a slow collector holds up
      // only itself, for at most a few seconds.
      await exporter?.close();
      report.info("stopped");
    },
  };
}
