import { createServer } from "node:http";
import { KEY_POINTS, ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, terms, value } from "../../test/kit.js";
import { getDeal } from "../deals/agreement-flow.js";
import { receiveProviderCallback, startPayment } from "../deals/funding-flow.js";
import { acceptDelivery, markDelivered } from "../deals/release-flow.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer } from "../http/server.js";
import { transact } from "../platform/db.js";
import { LoggableError } from "../platform/loggable.js";
import { allMigrations } from "../platform/migrations.js";
import { inSpan, startTracing, stopTracing } from "../platform/tracing.js";
import { type Config, readConfig } from "./config.js";
import { jsonReporter } from "./log.js";
import { checkLogins, loginProblems, statementsUnbounded } from "./logins.js";
import { createSandbox } from "./sandbox.js";
import { connect, type Reporter, type Running, start } from "./start.js";
import { round, runWorker, sleep } from "./worker-loop.js";

describe("configuration", () => {
  const url = "postgres://app:secret@127.0.0.1:5432/escrow";
  const secret = "s".repeat(32);
  const payout = "p".repeat(32);
  const accounts = "a".repeat(32);

  it("talks to Chapa's test mode only when asked, with a test key, never a live one", () => {
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout };
    const key = "CHASECK_TEST-abcdefghijklmnop";
    expect(readConfig({ ...base, PAYMENT_PROVIDER: "chapa" })).toEqual({ ok: false, error: ["CHAPA_TEST_SECRET_KEY: needed when PAYMENT_PROVIDER is chapa"] });
    const live = readConfig({ ...base, PAYMENT_PROVIDER: "chapa", CHAPA_TEST_SECRET_KEY: ["CHASECK", "abcdefghijklmnop"].join("-") });
    expect(live.ok ? [] : live.error).toEqual(["CHAPA_TEST_SECRET_KEY: must be a Chapa test secret key (CHASECK_TEST-...); live keys are refused"]);
    const chosen = readConfig({ ...base, PAYMENT_PROVIDER: "chapa", CHAPA_TEST_SECRET_KEY: key, CHAPA_TEST_BANK_CODE: "855" });
    expect(chosen.ok && chosen.value.chapa).toEqual({ secretKey: key, webhookSecret: null, bankCode: "855", account: "0900123456" });
    // A key set without choosing Chapa changes nothing: the simulator stays.
    const unchosen = readConfig({ ...base, CHAPA_TEST_SECRET_KEY: key });
    expect(unchosen.ok && unchosen.value.chapa).toBeNull();
    // The webhook secret is a key like the others: never one of them.
    const same = readConfig({ ...base, PAYMENT_PROVIDER: "chapa", CHAPA_TEST_SECRET_KEY: key, CHAPA_WEBHOOK_SECRET: payout });
    expect(same.ok ? [] : same.error).toEqual(["CHAPA_WEBHOOK_SECRET: must differ from PAYOUT_FINGERPRINT_SECRET"]);
  });

  it("opens the local sandbox's ways in only on this computer, and wants the back office's secret anywhere else (S1)", () => {
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout };
    const office = { STAFF_CLIENT_SECRET: "o".repeat(32) };
    expect((readConfig(base) as { value: object }).value).not.toHaveProperty("insecureLocalSandbox");
    expect((readConfig({ ...base, INSECURE_LOCAL_SANDBOX: "" }) as { value: object }).value).not.toHaveProperty("insecureLocalSandbox");
    for (const host of ["127.0.0.1", "::1", "localhost", "127.0.0.2"]) {
      const local = readConfig({ ...base, HOST: host, INSECURE_LOCAL_SANDBOX: "1" });
      expect(local.ok && local.value.insecureLocalSandbox).toBe(true);
    }
    const refused = (env: Record<string, string>) => {
      const read = readConfig({ ...base, ...env });
      return read.ok ? [] : read.error;
    };
    expect(refused({ HOST: "0.0.0.0", INSECURE_LOCAL_SANDBOX: "1", ...office })).toEqual([expect.stringMatching(/^INSECURE_LOCAL_SANDBOX: only with HOST/)]);
    expect(refused({ INSECURE_LOCAL_SANDBOX: "1", TRUST_PROXY: "10.0.0.1" })).toEqual([expect.stringMatching(/^INSECURE_LOCAL_SANDBOX: not behind a proxy/)]);
    expect(
      refused({
        INSECURE_LOCAL_SANDBOX: "1",
        TELEGRAM_BOT_TOKEN: ["12345", "a".repeat(35)].join(":"),
        TELEGRAM_WEBHOOK_SECRET: "s".repeat(32),
        TELEGRAM_BOT_USERNAME: "escrow_bot",
      }),
    ).toContainEqual(expect.stringMatching(/^INSECURE_LOCAL_SANDBOX: not with the Telegram bot/));
    expect(refused({ INSECURE_LOCAL_SANDBOX: "yes" })).toHaveLength(1);
    // A hosted service has public passkey origins: never the sandbox, even when its API listens on this computer only.
    expect(refused({ INSECURE_LOCAL_SANDBOX: "1", PASSKEY_ORIGIN: "https://app.example.et" })).toEqual([
      expect.stringMatching(/^INSECURE_LOCAL_SANDBOX: only with a PASSKEY_ORIGIN on this computer/),
    ]);
    expect(refused({ INSECURE_LOCAL_SANDBOX: "1", STAFF_PASSKEY_ORIGIN: "https://office.example.et" })).toEqual([
      expect.stringMatching(/^INSECURE_LOCAL_SANDBOX: only with a STAFF_PASSKEY_ORIGIN on this computer/),
    ]);
    // Reachable from other computers: never without the back office's secret.
    expect(refused({ HOST: "0.0.0.0" })).toEqual([expect.stringMatching(/^STAFF_CLIENT_SECRET: needed when HOST/)]);
    expect(refused({ HOST: "0.0.0.0", ...office })).toEqual([]);
  });

  it("traces only when told where to send them, and keeps a tenth of them unless told otherwise (ADR 0012)", () => {
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout };
    expect((readConfig(base) as { value: object }).value).not.toHaveProperty("traces");
    const set = readConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" });
    expect(set.ok && set.value.traces).toEqual({ endpoint: "http://collector:4318", sampleRatio: 0.1, service: "escrow-api" });
    const all = readConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector", OTEL_TRACES_SAMPLER_ARG: "1", OTEL_SERVICE_NAME: "escrow.worker_2" });
    expect(all.ok && all.value.traces).toEqual({ endpoint: "https://collector", sampleRatio: 1, service: "escrow.worker_2" });
    // Set but empty is unset: the default share, not none.
    const empty = readConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector", OTEL_TRACES_SAMPLER_ARG: "" });
    expect(empty.ok && empty.value.traces?.sampleRatio).toBe(0.1);
    for (const wrong of [{ OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4318" }, { OTEL_TRACES_SAMPLER_ARG: "2" }, { OTEL_SERVICE_NAME: "Escrow API" }])
      expect(readConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318", ...wrong }).ok).toBe(false);
  });

  it("takes a read replica, never the primary as one (ADR 0011)", () => {
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout };
    const replica = "postgres://app:secret@10.0.0.2:5432/escrow";
    const taken = readConfig({ ...base, READ_REPLICA_URL: replica });
    expect(taken.ok && taken.value.readReplicaUrl).toBe(replica);
    expect(readConfig(base).ok && "readReplicaUrl" in (readConfig(base) as { value: object }).value).toBe(false);
    const same = readConfig({ ...base, READ_REPLICA_URL: url });
    expect(same.ok ? [] : same.error).toEqual(["READ_REPLICA_URL: must be a replica, not DATABASE_URL"]);
  });

  it("sets up the Telegram bot only with all three of its settings, and its webhook secret is like no other", () => {
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout };
    const token = ["12345678", "t".repeat(35)].join(":");
    const bot = { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: "w".repeat(40), TELEGRAM_BOT_USERNAME: "escrow_test_bot" };
    const all = readConfig({ ...base, ...bot });
    expect(all.ok && all.value.telegram).toEqual({ botToken: token, webhookSecret: "w".repeat(40), botUsername: "escrow_test_bot" });
    const none = readConfig(base);
    expect(none.ok && none.value.telegram).toBeNull();
    const some = readConfig({ ...base, TELEGRAM_BOT_TOKEN: token });
    expect(some.ok ? [] : some.error).toEqual(["TELEGRAM_BOT_TOKEN: needs TELEGRAM_WEBHOOK_SECRET and TELEGRAM_BOT_USERNAME with it, or none of them"]);
    const same = readConfig({ ...base, ...bot, TELEGRAM_WEBHOOK_SECRET: payout });
    expect(same.ok ? [] : same.error).toEqual(["TELEGRAM_WEBHOOK_SECRET: must differ from PAYOUT_FINGERPRINT_SECRET"]);
    // Up to 25 messages a round: a round a second at most keeps inside Telegram's 30 a second.
    const fast = readConfig({ ...base, ...bot, WORKER_INTERVAL_MS: "500" });
    expect(fast.ok ? [] : fast.error).toEqual(["WORKER_INTERVAL_MS: must be at least 1000 when the Telegram bot is set up"]);
    const bad = readConfig({ ...base, ...bot, TELEGRAM_BOT_TOKEN: "not-a-token", TELEGRAM_WEBHOOK_SECRET: "short", TELEGRAM_BOT_USERNAME: "@bot" });
    expect(bad.ok ? [] : bad.error).toEqual([
      "TELEGRAM_BOT_TOKEN: must be a bot token from BotFather",
      "TELEGRAM_WEBHOOK_SECRET: must be 32 to 256 of A-Z, a-z, 0-9, _ and -",
      "TELEGRAM_BOT_USERNAME: must be the bot's name, without @",
    ]);
  });

  it("needs only the database address and the handover code secret, and fills in safe defaults", () => {
    expect(readConfig({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: `${secret}-accounts`, PAYOUT_FINGERPRINT_SECRET: payout })).toEqual({
      ok: true,
      value: {
        databaseUrl: url,
        migrationDatabaseUrl: null,
        auditDatabaseUrl: null,
        host: "127.0.0.1",
        port: 8080,
        metrics: null,
        mode: "test",
        workerIntervalMs: 1_000,
        poolSize: 10,
        handoverCodeSecret: secret,
        handoverCodeSecretPrevious: null,
        accountsSecret: `${secret}-accounts`,
        accountsSecretPrevious: null,
        payoutFingerprintSecret: payout,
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
      },
    });
  });

  it("reads every setting", () => {
    const config = readConfig({
      DATABASE_URL: url,
      MIGRATION_DATABASE_URL: "postgresql://owner@db/escrow",
      AUDIT_DATABASE_URL: "postgresql://checker@db/escrow",
      HOST: "0.0.0.0",
      PORT: "9090",
      METRICS_PORT: "9464",
      METRICS_HOST: "10.0.0.5",
      MODE: "test",
      WORKER_INTERVAL_MS: "250",
      DATABASE_POOL_SIZE: "25",
      HANDOVER_CODE_SECRET: secret,
      HANDOVER_CODE_SECRET_PREVIOUS: `${secret}-handover-before`,
      ACCOUNTS_SECRET: `${secret}-accounts`,
      ACCOUNTS_SECRET_PREVIOUS: `${secret}-before`,
      PAYOUT_FINGERPRINT_SECRET: payout,
      PAYOUT_FINGERPRINT_SECRET_PREVIOUS: `${payout}-before`,
      TRUST_PROXY: "10.0.0.0/8,127.0.0.1",
      API_CLIENT_SECRET: `${secret}-client`,
      STAFF_CLIENT_SECRET: `${secret}-office`,
      PASSKEY_ORIGIN: "https://app.example.et",
      STAFF_PASSKEY_ORIGIN: "https://office.example.et",
    });
    expect(config).toEqual({
      ok: true,
      value: {
        databaseUrl: url,
        migrationDatabaseUrl: "postgresql://owner@db/escrow",
        auditDatabaseUrl: "postgresql://checker@db/escrow",
        host: "0.0.0.0",
        port: 9090,
        metrics: { host: "10.0.0.5", port: 9464 },
        mode: "test",
        workerIntervalMs: 250,
        poolSize: 25,
        handoverCodeSecret: secret,
        handoverCodeSecretPrevious: `${secret}-handover-before`,
        accountsSecret: `${secret}-accounts`,
        accountsSecretPrevious: `${secret}-before`,
        payoutFingerprintSecret: payout,
        payoutFingerprintSecretPrevious: `${payout}-before`,
        webhookSecretsKey: null,
        webhookSecretsKeyPrevious: null,
        telegram: null,
        trustProxy: ["10.0.0.0/8", "127.0.0.1"],
        apiClientSecret: `${secret}-client`,
        staffClientSecret: `${secret}-office`,
        passkeyOrigin: "https://app.example.et",
        staffPasskeyOrigin: "https://office.example.et",
        chapa: null,
      },
    });
  });

  it("says exactly what is wrong", () => {
    const problems = (env: Record<string, string>): readonly string[] => {
      const config = readConfig(env);
      return config.ok ? [] : config.error;
    };
    expect(problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout })[0]).toContain("DATABASE_URL");
    // The accounts have their own secret: never missing, never short.
    expect(problems({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, PAYOUT_FINGERPRINT_SECRET: payout })).toEqual([
      "ACCOUNTS_SECRET: Invalid input: expected string, received undefined",
    ]);
    // The payout fingerprint has its own key: never missing, never short, never another key, never its own previous one.
    expect(problems({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts })).toEqual([
      "PAYOUT_FINGERPRINT_SECRET: Invalid input: expected string, received undefined",
    ]);
    expect(problems({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: "short" })).toEqual([
      "PAYOUT_FINGERPRINT_SECRET: must be at least 32 characters",
    ]);
    // Every key differs from every other, previous ones included (review of #97): the later is named.
    const keys = {
      HANDOVER_CODE_SECRET: `${secret}-h`,
      HANDOVER_CODE_SECRET_PREVIOUS: `${secret}-hp`,
      ACCOUNTS_SECRET: `${secret}-a`,
      ACCOUNTS_SECRET_PREVIOUS: `${secret}-ap`,
      PAYOUT_FINGERPRINT_SECRET: `${secret}-p`,
      PAYOUT_FINGERPRINT_SECRET_PREVIOUS: `${secret}-pp`,
      API_CLIENT_SECRET: `${secret}-web`,
    };
    expect(problems({ DATABASE_URL: url, ...keys })).toEqual([]);
    const names = Object.keys(keys) as (keyof typeof keys)[];
    for (const [i, later] of names.entries())
      for (const earlier of names.slice(0, i))
        expect(problems({ DATABASE_URL: url, ...keys, [later]: keys[earlier] }), `${later} = ${earlier}`).toEqual([`${later}: must differ from ${earlier}`]);
    // The back office's secret is compared too.
    expect(problems({ DATABASE_URL: url, ...keys, STAFF_CLIENT_SECRET: keys.ACCOUNTS_SECRET })).toEqual([
      "STAFF_CLIENT_SECRET: must differ from ACCOUNTS_SECRET",
    ]);
    // Passkeys belong to a host name over https (http only for localhost), never an IP address.
    for (const bad of ["http://app.example.et", "https://127.0.0.1", "http://127.0.0.1:5173", "https://app.example.et/path"])
      expect(
        problems({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, PASSKEY_ORIGIN: bad })[0],
        bad,
      ).toContain("PASSKEY_ORIGIN");
    for (const bad of ["http://office.example.et", "https://10.0.0.1"])
      expect(
        problems({
          DATABASE_URL: url,
          HANDOVER_CODE_SECRET: secret,
          ACCOUNTS_SECRET: accounts,
          PAYOUT_FINGERPRINT_SECRET: payout,
          STAFF_PASSKEY_ORIGIN: bad,
        })[0],
        bad,
      ).toContain("STAFF_PASSKEY_ORIGIN");
    // The back office's secret: long, and never the one the public web app holds; staff and customer passkeys apart.
    const base = { DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout };
    expect(problems({ ...base, STAFF_CLIENT_SECRET: "short" })[0]).toContain("STAFF_CLIENT_SECRET");
    expect(problems({ ...base, STAFF_CLIENT_SECRET: "x".repeat(32), API_CLIENT_SECRET: "x".repeat(32) })).toEqual([
      "STAFF_CLIENT_SECRET: must differ from API_CLIENT_SECRET, which the public web app holds",
    ]);
    expect(problems({ ...base, PASSKEY_ORIGIN: "https://app.example.et", STAFF_PASSKEY_ORIGIN: "https://app.example.et" })).toEqual([
      "STAFF_PASSKEY_ORIGIN: must differ from PASSKEY_ORIGIN",
    ]);
    expect(problems({ ...base, STAFF_CLIENT_SECRET: "x".repeat(32), API_CLIENT_SECRET: "w".repeat(32) })).toEqual([]);
    // The measurements never on the API's port; port 0 (any free one) for both is fine.
    expect(problems({ ...base, PORT: "9100", METRICS_PORT: "9100" })).toEqual([
      "METRICS_PORT: must differ from PORT, so the measurements are never served where the API is",
    ]);
    expect(problems({ ...base, PORT: "0", METRICS_PORT: "0" })).toEqual([]);
    expect(problems({ DATABASE_URL: url, HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: "short", PAYOUT_FINGERPRINT_SECRET: payout })).toEqual([
      "ACCOUNTS_SECRET: must be at least 32 characters",
    ]);
    expect(problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, DATABASE_URL: "mysql://x" })).toEqual([
      "DATABASE_URL: must be a postgres:// address",
    ]);
    expect(
      problems({
        HANDOVER_CODE_SECRET: secret,
        ACCOUNTS_SECRET: accounts,
        PAYOUT_FINGERPRINT_SECRET: payout,
        DATABASE_URL: url,
        MIGRATION_DATABASE_URL: "nope",
      }),
    ).toEqual(["MIGRATION_DATABASE_URL: must be a postgres:// address"]);
    expect(
      problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, DATABASE_URL: url, PORT: "70000" })[0],
    ).toContain("PORT");
    expect(
      problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, DATABASE_URL: url, PORT: "eighty" })[0],
    ).toContain("PORT");
    expect(
      problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, DATABASE_URL: url, WORKER_INTERVAL_MS: "1" })[0],
    ).toContain("WORKER_INTERVAL_MS");
    expect(
      problems({ HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, DATABASE_URL: url, MODE: "production" })[0],
    ).toContain("MODE");
    // No secret, or one too short to resist guessing, stops it at start-up.
    expect(problems({ DATABASE_URL: url, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout })).toEqual([
      "HANDOVER_CODE_SECRET: Invalid input: expected string, received undefined",
    ]);
    expect(problems({ DATABASE_URL: url, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout, HANDOVER_CODE_SECRET: "short" })).toEqual([
      "HANDOVER_CODE_SECRET: must be at least 32 characters",
    ]);
  });

  it("cannot be started in live mode", () => {
    expect(readConfig({ DATABASE_URL: url, MODE: "live", HANDOVER_CODE_SECRET: secret, ACCOUNTS_SECRET: accounts, PAYOUT_FINGERPRINT_SECRET: payout })).toEqual(
      {
        ok: false,
        error: ["MODE: live mode is not available yet. It needs real sign-in and a signed payment provider."],
      },
    );
  });
});

describe("the worker", () => {
  let db: TestDatabase;
  const kit = createKit(() => db);
  const { sim, clock, context, active, key } = kit;
  const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };
  const errors: [string, unknown][] = [];
  const onError = (step: string, error: unknown): void => void errors.push([step, error]);
  const pump = async (): Promise<void> => {
    sim.processOutgoing();
    for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
  };
  const stateOf = async (dealId: string, userId: string): Promise<string> => value(await getDeal(context(), { userId }, dealId)).state;

  beforeAll(async () => {
    db = await freshDatabase({ migrations: allMigrations() });
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    clock.now = START;
    errors.length = 0;
    Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  });

  /** A deal the buyer has accepted, with its payout waiting to be sent. */
  async function accepted() {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    return deal;
  }

  it("a few rounds take an accepted deal to completed with nobody doing anything", async () => {
    const { deal, buyer } = await accepted();
    for (let n = 0; n < 3; n += 1) await round(context(), { pass, onError, beforeRound: pump }, false);
    expect(await stateOf(deal.id, buyer)).toBe("COMPLETED");
    expect(errors).toEqual([]);
  });

  it("a step that fails is reported and does not stop the other steps", async () => {
    const { deal } = await accepted();
    await round(context(), { pass, onError, beforeRound: () => Promise.reject(new Error("provider pump broke")) }, false);
    expect(errors.map(([step]) => step)).toEqual(["before_round"]);
    // The payout was still sent in that same round.
    const payout = await db.app.query("SELECT state FROM app.payouts WHERE deal_id = $1", [deal.id]);
    expect(payout.rows[0].state).toBe("SUBMITTED");
  });

  it("asks the provider about open payments only in a polling round", async () => {
    const { deal, buyer } = await kit.agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.faults.callback = "lost";
    sim.customerPays(payment.paymentId);
    await round(context(), { pass, onError }, false);
    expect(await stateOf(deal.id, buyer)).toBe("AGREED");
    await round(context(), { pass, onError }, true);
    expect(await stateOf(deal.id, buyer)).toBe("ACTIVE");
  });

  it("runs rounds until it is told to stop, resting between them and polling every so many rounds", async () => {
    const stopping = new AbortController();
    const rests: number[] = [];
    let polls = 0;
    const counted = new Proxy(sim, {
      get(target, property) {
        if (property === "verifyCollection") {
          return (reference: string) => {
            polls += 1;
            return target.verifyCollection(reference);
          };
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const counting = context({ provider: counted });
    // One payment that stays open, so every polling round asks about it once.
    const { deal, buyer } = await kit.agreed();
    await db.owner.query("UPDATE app.payments SET state = 'FAILED', result = NULL WHERE state IN ('CREATED', 'PENDING')");
    value(await startPayment(context(), { userId: buyer }, deal.id));

    const rounds = await runWorker(counting, {
      pass,
      intervalMs: 500,
      pollEveryRounds: 2,
      signal: stopping.signal,
      onError,
      sleep: (ms) => {
        rests.push(ms);
        if (rests.length === 4) stopping.abort();
        return Promise.resolve();
      },
    });
    expect(rounds).toBe(4);
    expect(rests).toEqual([500, 500, 500, 500]);
    // Rounds 1 and 3 polled.
    expect(polls).toBe(2);
    expect(errors).toEqual([]);
  });

  it("does nothing at all when it is already told to stop", async () => {
    const stopped = new AbortController();
    stopped.abort();
    expect(await runWorker(context(), { pass, intervalMs: 1, pollEveryRounds: 1, signal: stopped.signal, onError })).toBe(0);
  });

  it("rests for the given time, or less when told to stop", async () => {
    const never = new AbortController();
    const began = Date.now();
    await sleep(30, never.signal);
    expect(Date.now() - began).toBeGreaterThanOrEqual(25);

    const soon = new AbortController();
    setTimeout(() => soon.abort(), 10);
    const early = Date.now();
    await sleep(5_000, soon.signal);
    expect(Date.now() - early).toBeLessThan(1_000);

    await sleep(5_000, soon.signal);
    expect(Date.now() - early).toBeLessThan(1_000);
  });
});

describe("the sandbox's own money at the provider", () => {
  let db: TestDatabase;
  const kit = createKit(() => db);
  beforeAll(async () => {
    db = await freshDatabase({ migrations: allMigrations() });
  });
  afterAll(async () => {
    await db.close();
  });

  it("is put there once when the sandbox starts, and recorded, so the provider's charge on a refund is covered", async () => {
    const sandbox = createSandbox(() => START);
    const ctx = kit.context({ provider: sandbox.provider });
    await sandbox.pump(ctx);
    await sandbox.pump(ctx);
    expect(value(await sandbox.provider.getBalance()).available.amount).toBe(100_000_000n);
    expect(await balanceOf(db.app, accounts.operatingBuffer(sandbox.provider.code))).toBe(100_000_000n);
    expect(await balanceOf(db.app, accounts.providerBalance(sandbox.provider.code))).toBe(100_000_000n);
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("is recorded before it is put there: if recording fails, the next round tries again", async () => {
    const sandbox = createSandbox(() => START);
    const before = await balanceOf(db.app, accounts.operatingBuffer(sandbox.provider.code));
    const down = { query: () => Promise.reject(new Error("database down")) } as never;
    await expect(sandbox.pump(kit.context({ provider: sandbox.provider, pool: down }))).rejects.toThrow("database down");
    expect(value(await sandbox.provider.getBalance()).available.amount).toBe(0n);
    await sandbox.pump(kit.context({ provider: sandbox.provider }));
    expect(value(await sandbox.provider.getBalance()).available.amount).toBe(100_000_000n);
    expect(await balanceOf(db.app, accounts.operatingBuffer(sandbox.provider.code))).toBe(before + 100_000_000n);
  });
});

describe("the running service in test mode", () => {
  let db: TestDatabase;
  let running: Running;
  const reported: { info: [string, unknown][]; errors: [string, unknown][] } = { info: [], errors: [] };
  const reporter: Reporter = {
    info: (event, details) => void reported.info.push([event, details]),
    error: (where, error) => void reported.errors.push([where, error]),
  };
  let serial = 0;
  const key = (): string => `e2e-${++serial}`;
  const person = (): string => `person_${++serial}`;

  async function http(method: string, path: string, options: { user?: string; key?: string; body?: unknown; bearer?: string } = {}) {
    const headers: Record<string, string> = {};
    if (options.bearer !== undefined) headers["authorization"] = `Bearer ${options.bearer}`;
    if (options.user !== undefined) headers["x-test-user"] = options.user;
    if (options.key !== undefined) headers["idempotency-key"] = options.key;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${running.url}${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  /** Waits for the worker to bring a deal to a state. */
  async function until(dealId: string, user: string, state: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if ((await http("GET", `/v1/deals/${dealId}`, { user })).body["state"] === state) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`the deal did not reach ${state} in time`);
  }

  async function agreedDeal() {
    const buyer = person();
    const seller = person();
    const future = { ...terms(), delivery: { method: "shipped" as const, deadline: Date.now() + 7 * 86_400_000 } };
    const created = await http("POST", "/v1/deals", { user: buyer, key: key(), body: { side: "buyer", counterpartyId: seller, terms: future } });
    const dealId = created.body["id"] as string;
    for (const point of KEY_POINTS) await http("POST", `/v1/deals/${dealId}/key-points/${point}/confirm`, { user: seller, key: key(), body: { version: 1 } });
    await http("POST", `/v1/deals/${dealId}/accept`, { user: seller, key: key(), body: { version: 1 } });
    const payment = await http("POST", `/v1/deals/${dealId}/payments`, { user: buyer });
    return { buyer, seller, dealId, paymentId: payment.body["paymentId"] as string, created };
  }

  beforeAll(async () => {
    db = await freshDatabase({ migrated: false });
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: db.ownerUri,
      auditDatabaseUrl: db.auditUri,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
      mode: "test",
      workerIntervalMs: 20,
      poolSize: 5,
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
      insecureLocalSandbox: true,
    };
    running = await start(config, reporter);
  });
  afterAll(async () => {
    await running.stop();
    await db.close();
  });

  it("migrates the database, listens, and says so", () => {
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // Live status's connection says when it listens, in its own time.
    expect(reported.info.filter(([event]) => event !== "live_listening")).toEqual([
      ["migrated", { applied: allMigrations().length }],
      ["listening", { url: running.url, mode: "test" }],
    ]);
  });

  it("tells a page watching a deal each time it changes, and only someone who may read the deal (ADR 0010)", async () => {
    const { buyer, dealId, paymentId } = await agreedDeal();
    // The feed has heard its own notice, sent through the service's pool, before any stream is opened.
    const proven = Date.now() + 10_000;
    while (!reported.info.some(([event]) => event === "live_listening") && Date.now() < proven) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reported.info.map(([event]) => event)).toContain("live_listening");
    expect((await http("GET", `/v1/deals/${dealId}/live`, { user: person() })).status).toBe(404);
    expect((await http("GET", `/v1/deals/${dealId}/live`)).status).toBe(401);
    const watching = new AbortController();
    const response = await fetch(`${running.url}/v1/deals/${dealId}/live`, { headers: { "x-test-user": buyer }, signal: watching.signal });
    try {
      expect([response.status, response.headers.get("content-type"), response.headers.get("cache-control")]).toEqual([
        200,
        "text/event-stream; charset=utf-8",
        "no-store",
      ]);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let heard = "";
      const hear = async (what: string): Promise<void> => {
        while (!heard.includes(what)) {
          const { value, done } = await reader.read();
          if (done) throw new Error(`the stream ended before ${what}`);
          heard += decoder.decode(value, { stream: true });
        }
      };
      await hear("event: ready");
      expect(heard).toContain("retry: 5000");
      heard = "";
      // The buyer pays: the payment, then the worker's funding, change the deal. Only that it changed is said.
      await http("POST", `/v1/test/payments/${paymentId}/pay`, { user: buyer });
      await hear("event: changed\ndata: {}\n\n");
      expect(heard).not.toContain(dealId);
      await until(dealId, buyer, "ACTIVE");
    } finally {
      watching.abort();
    }
    // Nothing went wrong with live status's connection.
    expect(reported.errors.filter(([where]) => where.startsWith("live"))).toEqual([]);
  });

  it("one deal over real HTTP, with the worker doing the rest", async () => {
    const { buyer, seller, dealId, paymentId, created } = await agreedDeal();
    expect(created.status).toBe(201);

    expect(await http("POST", `/v1/test/payments/${paymentId}/pay`, { user: buyer })).toEqual({ status: 200, body: { state: "succeeded" } });
    await until(dealId, buyer, "ACTIVE");

    expect((await http("POST", `/v1/deals/${dealId}/deliver`, { user: seller, key: key() })).body["state"]).toBe("INSPECTING");
    expect((await http("POST", `/v1/deals/${dealId}/accept-delivery`, { user: buyer, key: key() })).body["state"]).toBe("ACCEPTED");
    await until(dealId, seller, "COMPLETED");

    const payout = await db.app.query("SELECT state FROM app.payouts WHERE deal_id = $1", [dealId]);
    expect(payout.rows).toEqual([{ state: "CONFIRMED" }]);
    expect(reported.errors).toEqual([]);
  });

  it("the test helpers play the customer's part: paying twice, the wrong amount, giving up", async () => {
    const twice = await agreedDeal();
    await http("POST", `/v1/test/payments/${twice.paymentId}/pay`, { user: twice.buyer });
    const again = await http("POST", `/v1/test/payments/${twice.paymentId}/pay`, { user: twice.buyer });
    expect(again).toEqual({
      status: 409,
      body: {
        type: "urn:escrow:problem:test_action_refused",
        title: "The simulated provider refused this",
        status: 409,
        code: "TEST_ACTION_REFUSED",
        reason: "the payment is succeeded",
      },
    });

    const wrong = await agreedDeal();
    const short = await http("POST", `/v1/test/payments/${wrong.paymentId}/pay-amount`, {
      user: wrong.buyer,
      body: { amount: { amount: "500", currency: "ETB" } },
    });
    expect(short.status).toBe(200);
    const deadline = Date.now() + 15_000;
    let payment = { state: "", result: "" };
    while (Date.now() < deadline && payment.result !== "unmatched") {
      payment = (await db.app.query("SELECT state, result FROM app.payments WHERE id = $1", [wrong.paymentId])).rows[0];
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(payment).toEqual({ state: "SUCCEEDED", result: "unmatched" });
    expect((await http("GET", `/v1/deals/${wrong.dealId}`, { user: wrong.buyer })).body["state"]).toBe("AGREED");

    const gaveUp = await agreedDeal();
    expect((await http("POST", `/v1/test/payments/${gaveUp.paymentId}/fail`, { user: gaveUp.buyer })).body).toEqual({ state: "failed" });
    expect((await http("POST", "/v1/test/payments/no-such-payment/pay", { user: gaveUp.buyer })).status).toBe(404);
    expect((await http("POST", `/v1/test/payments/${gaveUp.paymentId}/pay`)).status).toBe(401);
  });

  it("signs a person in for real: the sandbox keeps the SMS code where a phone would get it", async () => {
    const sent = await http("POST", "/v1/auth/codes", { body: { phone: "0711 22 33 44" } });
    expect(sent.status).toBe(202);
    const read = await http("GET", `/v1/test/sms/${encodeURIComponent("+251711223344")}`);
    expect(read.body["code"]).toMatch(/^\d{6}$/);
    expect((await http("GET", "/v1/test/sms/0911000999")).status).toBe(404);
    expect((await http("GET", "/v1/test/sms/not-a-number")).status).toBe(404);
    const proven = await http("POST", `/v1/auth/codes/${sent.body["challengeId"] as string}/verify`, { body: { code: read.body["code"] } });
    const signedIn = await http("POST", "/v1/auth/pin", { body: { proof: proven.body["proof"], pin: "583920" } });
    const sessions = await http("GET", "/v1/auth/sessions", { bearer: signedIn.body["session"] as string });
    expect([sessions.status, (sessions.body["sessions"] as unknown[]).length]).toEqual([200, 1]);
  });

  it("in the sandbox any well-formed id is a verified person, and anything else is nobody", async () => {
    const sandbox = createSandbox(() => 0);
    expect(await sandbox.parties.levelOf("person_1")).toBe("L2");
    expect(await sandbox.parties.levelOf("not a person!")).toBeNull();
    expect(await sandbox.destinations.payoutDestinationOf("person_1")).toEqual({
      kind: "bank",
      institution: "sandbox-bank",
      accountNumber: "SBX-person_1",
      accountName: "person_1",
    });
    expect(await sandbox.destinations.payoutDestinationOf("")).toBeNull();
    const unknown = await http("POST", "/v1/deals", { user: person(), key: key(), body: { side: "buyer", counterpartyId: "not a person!", terms: terms() } });
    expect([unknown.status, unknown.body["code"]]).toEqual([422, "UNKNOWN_PARTY"]);
  });

  it("the test helpers cannot exist in live mode", () => {
    const sandbox = createSandbox(() => 0);
    const kit = createKit(() => db);
    const live = { modes: ["live"] as const, user: () => Promise.resolve(null), staff: () => Promise.resolve(null) };
    expect(() => buildServer({ ctx: kit.context({ mode: "live" }), auth: live, testRoutes: sandbox.routes })).toThrow(
      "test routes must not be used in live mode",
    );
    expect(() => buildServer({ ctx: kit.context({ mode: "live" }), auth: testAuthenticator(), testRoutes: sandbox.routes })).toThrow(
      "must not be used in live mode",
    );
  });

  it("reports trouble, keeps running, and recovers when the trouble ends", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: db.auditUri,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
      insecureLocalSandbox: true,
    };
    const seen = new Set<string>();
    const service = await start(config, { info: () => {}, error: (where) => void seen.add(where) });
    const wait = async (where: string): Promise<void> => {
      const deadline = Date.now() + 15_000;
      while (!seen.has(where) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect([...seen]).toContain(where);
    };
    const propose = () =>
      fetch(`${service.url}/v1/deals`, {
        method: "POST",
        headers: { "x-test-user": person(), "idempotency-key": key(), "content-type": "application/json" },
        body: JSON.stringify({
          side: "buyer",
          counterpartyId: person(),
          terms: { ...terms(), delivery: { method: "shipped", deadline: Date.now() + 86_400_000 } },
        }),
      });
    try {
      // A table the service needs disappears, as after a bad migration.
      await db.owner.query("ALTER TABLE app.deals RENAME TO deals_gone");
      const failed = await propose();
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ code: "INTERNAL" });
      await wait("request");
      await wait("worker.elapsed_inspections");
      expect([...seen].every((where) => where === "request" || where.startsWith("worker."))).toBe(true);
      await db.owner.query("ALTER TABLE app.deals_gone RENAME TO deals");

      // It is still up, and working again.
      expect((await propose()).status).toBe(201);
      expect((await fetch(`${service.url}/readyz`)).status).toBe(200);
    } finally {
      await db.owner.query("ALTER TABLE IF EXISTS app.deals_gone RENAME TO deals");
      await service.stop();
    }
  });

  it("fails a transaction whose statement runs too long, writes nothing, does not retry, and goes on working (review of #199)", async () => {
    const pool = connect({ databaseUrl: db.appUri, poolSize: 1 }, { info: () => {}, error: () => {} });
    let tries = 0;
    try {
      await expect(
        transact(pool, async (tx) => {
          tries += 1;
          await tx.query(
            "INSERT INTO app.idempotency_keys (scope, key, request_hash, response, created_at) VALUES ('timeout-test', 'k', repeat('a', 64), 'null', now())",
          );
          // The limit is lowered here only to keep the test short; transact sets 15 s.
          await tx.query("SET LOCAL statement_timeout = 100");
          await tx.query("SELECT pg_sleep(1)");
          return ok(null);
        }),
      ).rejects.toMatchObject({ code: "57014" });
      expect(tries).toBe(1);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.idempotency_keys WHERE scope = 'timeout-test'")).rows[0].n).toBe(0);
      expect(await transact(pool, async (tx) => ok((await tx.query("SELECT 1 AS one")).rows[0]))).toEqual(ok({ one: 1 }));
    } finally {
      await pool.end();
    }
  });

  it("ends a transaction left idle, failing it rather than the process, and goes on working", async () => {
    const pool = connect({ databaseUrl: db.appUri, poolSize: 1 }, { info: () => {}, error: () => {} });
    // Set inside each transaction, never as a startup parameter (a pooler in transaction mode refuses those).
    expect(await transact(pool, async (tx) => ok((await tx.query("SHOW idle_in_transaction_session_timeout")).rows[0]))).toEqual(
      ok({ idle_in_transaction_session_timeout: "30s" }),
    );
    expect((await pool.query("SHOW idle_in_transaction_session_timeout")).rows).not.toEqual([{ idle_in_transaction_session_timeout: "30s" }]);
    // One statement may run 15 s, inside the transaction only (security audit, S6); one that runs longer fails it.
    expect(await transact(pool, async (tx) => ok((await tx.query("SHOW statement_timeout")).rows[0]))).toEqual(ok({ statement_timeout: "15s" }));
    let connections = 0;
    pool.on("connect", () => {
      connections += 1;
    });
    const left = transact(
      pool,
      async (tx) => {
        await tx.query("SELECT 1");
        await new Promise((resolve) => setTimeout(resolve, 800));
        await tx.query("SELECT 2");
        return ok(true);
      },
      3,
      200,
    );
    // The server's own reason, and not tried again: nothing was committed, and it is not a conflict.
    await expect(left).rejects.toThrow(/the database ended the session: .*idle-in-transaction timeout/);
    // The broken connection was closed, not handed out again: the next transaction gets a new one.
    expect(await transact(pool, async (tx) => ok((await tx.query("SELECT 3 AS n")).rows[0]))).toEqual(ok({ n: 3 }));
    expect(connections).toBe(1);
    expect(pool.totalCount).toBe(1);
    await pool.end();
  });

  it("reports a database connection that breaks while idle instead of crashing", async () => {
    const seen: [string, unknown][] = [];
    const pool = connect({ databaseUrl: db.appUri, poolSize: 1 }, { info: () => {}, error: (where, error) => void seen.push([where, error]) });
    const lost = new Error("terminating connection due to administrator command");
    pool.emit("error", lost);
    expect(seen).toEqual([["database_pool", lost]]);
    expect((await pool.query("SELECT 1 AS up")).rows).toEqual([{ up: 1 }]);
    await pool.end();
  });

  it("starts again on a database that is already migrated, without the owner's login, and stops cleanly", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: db.auditUri,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
    const second = await start(config, { info: (event) => void events.push(event), error: (where) => void events.push(`error:${where}`) });
    expect((await fetch(`${second.url}/readyz`)).status).toBe(200);
    await second.stop();
    // The worker may seal audit records before it stops, and says the chain's newest hash when it does; live status's
    // connection says when it listens, in its own time. Neither is an error.
    expect(events.filter((event) => event !== "audit_head" && event !== "live_listening")).toEqual(["listening", "stopped"]);
    await expect(fetch(`${second.url}/healthz`)).rejects.toThrow();
  });

  it("says at start-up when the audit log will not be checked, for want of the audit role's login", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: null,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
    const errors: string[] = [];
    const service = await start(config, { info: () => {}, error: (where, error) => void errors.push(`${where}: ${String(error)}`) });
    await service.stop();
    expect(errors.filter((line) => line.startsWith("audit_check"))).toEqual([
      "audit_check: LoggableError: AUDIT_DATABASE_URL is not set: the audit log is sealed and watched, but not checked",
    ]);
  });

  it("believes no header naming the caller, and has no route that trusts whoever calls, unless it is the local sandbox (S1)", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: null,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
    const service = await start(config, { info: () => {}, error: () => {} });
    try {
      const asked = (path: string, init: RequestInit = {}) => fetch(`${service.url}${path}`, init).then((answer) => answer.status);
      expect(await asked("/v1/deals/x", { headers: { "x-test-user": "person_1" } })).toBe(401);
      expect(await asked("/v1/staff/work", { headers: { "x-test-staff": "someone:administrator" } })).toBe(401);
      expect(await asked("/v1/test/sms/0911000000")).toBe(404);
      const invite = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "A", role: "administrator" }) };
      expect(await asked("/v1/test/staff-invites", invite)).toBe(404);
    } finally {
      await service.stop();
    }
  });

  it("sends its spans to the collector it is given, and what is left when it stops (ADR 0012)", async () => {
    const bodies: string[] = [];
    const collector = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.on("end", () => {
        bodies.push(`${request.url} ${body}`);
        response.end();
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const port = (collector.address() as { port: number }).port;
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: null,
      traces: { endpoint: `http://127.0.0.1:${port}`, sampleRatio: 1, service: "escrow-api" },
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
    try {
      const service = await start(config, { info: () => {}, error: () => {} });
      expect((await fetch(`${service.url}/readyz`)).status).toBe(200);
      expect((await fetch(`${service.url}/v1/links/nosuchcode`)).status).toBe(404);
      await service.stop();
      // The request, not the health check, which is asked every few seconds and not traced.
      expect(bodies.join("\n")).toMatch(/^\/v1\/traces .*"name":"GET \/v1\/links\/:code"/m);
      expect(bodies.join("\n")).not.toContain("readyz");
    } finally {
      stopTracing();
      await new Promise((resolve) => collector.close(resolve));
    }
  });

  it("does not read from a READ_REPLICA_URL that is not a replica, says so once, and measures it as unknown (ADR 0011)", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: null,
      readReplicaUrl: db.appUri,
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
    const errors: string[] = [];
    const service = await start(config, { info: () => {}, error: (where, error) => void errors.push(`${where}: ${String(error)}`) });
    try {
      const deadline = Date.now() + 10_000;
      while (!errors.some((line) => line.startsWith("replica")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      // Checked twice a second, said once.
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(errors.filter((line) => line.startsWith("replica"))).toEqual(["replica: Error: READ_REPLICA_URL is not a replica: it is not in recovery"]);
      const measured = await (await fetch(`http://127.0.0.1:${service.metricsPort}/metrics`)).text();
      expect(measured).toContain("escrow_replica_in_use 0");
      expect(measured).toContain("escrow_replica_lag_seconds NaN");
    } finally {
      await service.stop();
    }
  });

  it("refuses to start with a database login that has too much power or the wrong part", async () => {
    const config: Config = {
      databaseUrl: db.ownerUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: db.appUri,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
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
    // The owner (a superuser in the tests) as the application, and the application's login as the audit check's.
    await expect(start(config, { info: () => {}, error: () => {} })).rejects.toThrow(
      /refused to start: the DATABASE_URL login is a superuser, or can act as one.*the AUDIT_DATABASE_URL login is not a member of escrow_audit; the AUDIT_DATABASE_URL login is a member of escrow_app/,
    );
    expect(await loginProblems(db.app, "app")).toEqual([]);
    expect(await loginProblems(db.audit, "audit")).toEqual([]);
    // A login whose statements outside a transaction may run for ever is told of at start-up (S6). The tests' login has
    // 30 s, as infra/local/init.sql gives the application's.
    expect(await statementsUnbounded(db.app)).toBe(false);
    const bounded = await db.app.connect();
    try {
      await bounded.query("SET statement_timeout = 0");
      expect(await statementsUnbounded(bounded)).toBe(true);
    } finally {
      await bounded.query("RESET statement_timeout");
      bounded.release();
    }
    // Live status's own login is held all the time: no more than the application's (review of #191). One that cannot be
    // reached now is left to the feed, which keeps trying; pages check by themselves meanwhile.
    // So is the replica's (ADR 0011), whose reads go to the primary until it answers.
    await expect(
      checkLogins(db.app, db.audit, [
        ["LIVE_DATABASE_URL", db.appUri],
        ["READ_REPLICA_URL", db.appUri],
      ]),
    ).resolves.toBeUndefined();
    await expect(checkLogins(db.app, db.audit, [["LIVE_DATABASE_URL", db.ownerUri]])).rejects.toThrow(
      /refused to start: the LIVE_DATABASE_URL login is a superuser/,
    );
    await expect(checkLogins(db.app, db.audit, [["READ_REPLICA_URL", db.ownerUri]])).rejects.toThrow(
      /refused to start: the READ_REPLICA_URL login is a superuser/,
    );
    const unreachable = new URL(db.appUri);
    unreachable.port = "1";
    await expect(checkLogins(db.app, null, [["READ_REPLICA_URL", unreachable.toString()]])).resolves.toBeUndefined();
    expect(await loginProblems(db.audit, "app")).toEqual([
      "is not a member of escrow_app",
      "is a member of escrow_audit, which only the audit check's login may be",
    ]);
    // A login that can act as a role owning the system's tables is as strong as that role (review of the security fixes).
    await db.owner.query("DO $$ BEGIN CREATE ROLE fake_owner NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
    await db.owner.query("CREATE TABLE IF NOT EXISTS public.owned_elsewhere (id int)");
    await db.owner.query("ALTER TABLE public.owned_elsewhere OWNER TO fake_owner");
    const login = `granted_${Date.now().toString(36)}`;
    await db.owner.query(`CREATE ROLE ${login} LOGIN PASSWORD 'granted-only' IN ROLE escrow_app`);
    await db.owner.query(`GRANT fake_owner TO ${login}`);
    const granted = new URL(db.appUri);
    granted.username = login;
    granted.password = "granted-only";
    const pool = new pg.Pool({ connectionString: granted.toString(), max: 1 });
    try {
      expect(await loginProblems(pool, "app")).toEqual(["owns tables, schemas or functions of the system, or can act as a role that does"]);
      // Built-in roles that write every table or reach the server's files, and replication, end the guards too (review of #113).
      await db.owner.query(`GRANT pg_write_all_data TO ${login}`);
      // And the ones that read every table, or maintain or subscribe to any of them (review of #116).
      await db.owner.query(`GRANT pg_read_all_data, pg_maintain TO ${login}`);
      await db.owner.query(`ALTER ROLE ${login} REPLICATION`);
      expect(await loginProblems(pool, "app")).toEqual([
        "may start replication, which reads every row",
        "is a member of pg_maintain, pg_read_all_data, pg_write_all_data",
        "owns tables, schemas or functions of the system, or can act as a role that does",
      ]);
    } finally {
      await pool.end();
      await db.owner.query("DROP TABLE public.owned_elsewhere");
    }
  });

  it("writes an error by its kind only, unless it was made to be logged, as the audit log's alarms are", () => {
    const lines: string[] = [];
    const log = jsonReporter(
      (text) => lines.push(text),
      () => new Date(0),
    );
    log.error("request", Object.assign(new Error("Key (phone)=(+251911000000) already exists"), { code: "23505" }));
    log.error("worker.audit", new LoggableError("audit log: seal 5: app.staff_events 0198a1b2 was changed"));
    log.info("listening", { url: "http://127.0.0.1:1" });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { time: "1970-01-01T00:00:00.000Z", level: "error", event: "request", name: "Error", code: "23505" },
      {
        time: "1970-01-01T00:00:00.000Z",
        level: "error",
        event: "worker.audit",
        name: "LoggableError",
        code: null,
        message: "audit log: seal 5: app.staff_events 0198a1b2 was changed",
      },
      { time: "1970-01-01T00:00:00.000Z", level: "info", event: "listening", url: "http://127.0.0.1:1" },
    ]);
    expect(lines.join("")).not.toContain("+251911000000");
  });

  it("writes the trace's id on a line written inside a kept trace, and only then (ADR 0012)", async () => {
    const lines: string[] = [];
    const log = jsonReporter(
      (text) => lines.push(text),
      () => new Date(0),
    );
    startTracing({ add: () => undefined }, 1);
    try {
      await inSpan("POST /v1/deals", "server", {}, async () => log.info("inside"));
      startTracing({ add: () => undefined }, 0);
      await inSpan("POST /v1/deals", "server", {}, async () => log.info("dropped"));
    } finally {
      stopTracing();
    }
    log.info("outside");
    const [inside, dropped, outside] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(inside?.["trace_id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(["trace_id" in (dropped ?? {}), "trace_id" in (outside ?? {})]).toEqual([false, false]);
  });

  it("while previous keys are kept, says how much still needs them", async () => {
    const config: Config = {
      databaseUrl: db.appUri,
      migrationDatabaseUrl: null,
      auditDatabaseUrl: db.auditUri,
      host: "127.0.0.1",
      port: 0,
      metrics: null,
      mode: "test",
      workerIntervalMs: 20,
      poolSize: 2,
      handoverCodeSecret: "r".repeat(32),
      handoverCodeSecretPrevious: null,
      accountsSecret: "c".repeat(32),
      accountsSecretPrevious: "b".repeat(32),
      payoutFingerprintSecret: "q".repeat(32),
      payoutFingerprintSecretPrevious: "o".repeat(32),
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
    const events: [string, unknown][] = [];
    const third = await start(config, { info: (event, data) => void events.push([event, data]), error: (where) => void events.push([`error:${where}`, null]) });
    await third.stop();
    const said = new Map(events);
    for (const name of ["pins_on_previous_key", "staff_links_on_previous_key", "payouts_on_previous_key"])
      expect(said.get(name), name).toEqual({ count: expect.any(Number) });
    expect(events.filter(([event]) => event.startsWith("error:"))).toEqual([]);
  });
});
