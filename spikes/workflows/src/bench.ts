import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { migrate } from "@escrow/ledger";
import pg from "pg";
import { allMigrations } from "../../../apps/api/src/platform/migrations.js";
import { SCHEMA, SETTINGS } from "./job.js";

/**
 * The background-job test. See docs/adr/0002-background-jobs.md for what it is for and what it found.
 *
 *   pnpm --filter @escrow/spike-workflows bench          (needs: docker compose -f spikes/workflows/compose.yaml up -d --wait)
 *
 * For each engine, each way of reaching the database (directly, or through PgBouncer in transaction
 * mode), and each scenario (steady, or one worker killed part way), it queues a batch of payout jobs
 * and measures how fast they finish and whether every one of them finished exactly once.
 */

const DIRECT = "postgres://bench:bench@127.0.0.1:54339/bench";
const POOLED = "postgres://bench:bench@127.0.0.1:64339/bench";
const ENGINES = ["outbox", "pgboss", "dbos"] as const;
type Engine = (typeof ENGINES)[number];

const WORKERS = 2;
const CONCURRENCY = 20;
const STEADY_JOBS = Number(process.env["STEADY_JOBS"] ?? 2_000);
const CRASH_JOBS = Number(process.env["CRASH_JOBS"] ?? 1_000);
const KILL_AT = 0.4;
const TIMEOUT_MS = 240_000;
const LEASE_SECONDS = 10;

const only = process.argv.slice(2);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Result {
  engine: Engine;
  route: "direct" | "pgbouncer";
  /** steady: nothing goes wrong. crash: a worker is killed and the same worker comes back. replaced: it is killed and a different worker takes its place. */
  scenario: "steady" | "crash" | "replaced";
  jobs: number;
  finished: boolean;
  /** Seconds from the first job queued to the last one confirmed. */
  seconds: number;
  jobsPerSecond: number;
  enqueueSeconds: number;
  /** From queued to confirmed, in milliseconds. */
  p50Ms: number;
  p99Ms: number;
  confirmed: number;
  transfers: number;
  /** How many times a job was started in total. Equal to `jobs` when nothing was repeated. */
  handlerRuns: number;
  /** How many calls reached the provider. Above `jobs` means work was repeated; harmless because the provider deduplicates by reference. */
  providerCalls: number;
  /** For the crash scenario: seconds from the kill until every job was confirmed. */
  secondsAfterKill: number | null;
  /** For the crash scenario: jobs the killed worker had started but not finished at the moment it was killed. */
  inFlightAtKill: number | null;
  error: string | null;
}

async function reset(): Promise<void> {
  const db = new pg.Client({ connectionString: DIRECT });
  await db.connect();
  await db.query("DROP SCHEMA IF EXISTS app, ledger, pgboss, dbos CASCADE");
  await db.query("DROP TABLE IF EXISTS public.schema_migrations");
  await db.query("DO $$ BEGIN CREATE ROLE escrow_app NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
  await db.query(SCHEMA);
  await db.end();
}

function startWorker(engine: Engine, url: string, name: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/worker.ts", engine, url, name, String(CONCURRENCY)], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, DBOS__VMID: name },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not start: ${errors.slice(0, 500)}`)), 60_000);
    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    lines.on("line", (line) => {
      if (line === "ready") {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${name} exited with ${code}: ${errors.slice(0, 800)}`));
    });
  });
}

function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.removeAllListeners("exit");
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
}

async function enqueue(engine: Engine, url: string, jobIds: readonly string[]): Promise<() => Promise<void>> {
  const db = new pg.Client({ connectionString: DIRECT });
  await db.connect();
  await db.query("INSERT INTO spike.jobs (job_id) SELECT unnest($1::text[])", [jobIds]);
  await db.end();

  if (engine === "outbox") {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(
      "INSERT INTO app.outbox (mode, topic, payload) SELECT 'test', 'spike.payout', jsonb_build_object('jobId', id) FROM unnest($1::text[]) AS id",
      [jobIds],
    );
    await client.end();
    return async () => {};
  }
  if (engine === "pgboss") {
    const { PgBoss } = await import("pg-boss");
    const boss = new PgBoss({ connectionString: url, max: 4, schedule: false, supervise: false });
    boss.on("error", () => {});
    await boss.start();
    for (let i = 0; i < jobIds.length; i += 500)
      await boss.insert(
        "payout",
        jobIds.slice(i, i + 500).map((jobId) => ({ data: { jobId } })),
      );
    return () => boss.stop({ graceful: false });
  }
  const { DBOSClient } = await import("@dbos-inc/dbos-sdk");
  const client = await DBOSClient.create({ systemDatabaseUrl: url });
  for (let i = 0; i < jobIds.length; i += 50) {
    await Promise.all(jobIds.slice(i, i + 50).map((jobId) => client.enqueue({ queueName: "payout", workflowName: "payout", workflowID: jobId }, jobId)));
  }
  return () => client.destroy();
}

async function prepare(engine: Engine, url: string): Promise<void> {
  if (engine === "outbox") {
    const owner = new pg.Client({ connectionString: DIRECT });
    await owner.connect();
    await migrate(owner, allMigrations());
    await owner.end();
  }
  if (engine === "pgboss") {
    const { PgBoss } = await import("pg-boss");
    const boss = new PgBoss({ connectionString: url, max: 2, schedule: false, supervise: false });
    boss.on("error", () => {});
    await boss.start();
    await boss.createQueue("payout", { retryLimit: 20, retryDelay: 1, expireInSeconds: LEASE_SECONDS });
    await boss.stop({ graceful: false });
  }
}

async function counts(): Promise<{ confirmed: number; transfers: number; handlerRuns: number; providerCalls: number }> {
  const db = new pg.Client({ connectionString: DIRECT });
  await db.connect();
  const row = (
    await db.query(`SELECT
      (SELECT count(*)::int FROM spike.confirmed) AS confirmed,
      (SELECT count(*)::int FROM spike.provider_transfers) AS transfers,
      (SELECT count(*)::int FROM spike.handler_runs) AS "handlerRuns",
      (SELECT count(*)::int FROM spike.provider_calls) AS "providerCalls"`)
  ).rows[0];
  await db.end();
  return row;
}

async function inFlight(worker: string): Promise<number> {
  const db = new pg.Client({ connectionString: DIRECT });
  await db.connect();
  const row = (
    await db.query(
      "SELECT count(DISTINCT r.job_id)::int AS n FROM spike.handler_runs r LEFT JOIN spike.confirmed c USING (job_id) WHERE r.worker = $1 AND c.job_id IS NULL",
      [worker],
    )
  ).rows[0];
  await db.end();
  return row.n;
}

async function latency(): Promise<{ p50Ms: number; p99Ms: number; seconds: number }> {
  const db = new pg.Client({ connectionString: DIRECT });
  await db.connect();
  const row = (
    await db.query(`SELECT
      percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM c.at - j.enqueued_at)) * 1000 AS p50,
      percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM c.at - j.enqueued_at)) * 1000 AS p99,
      extract(epoch FROM max(c.at) - min(j.enqueued_at)) AS seconds
      FROM spike.confirmed c JOIN spike.jobs j USING (job_id)`)
  ).rows[0];
  await db.end();
  return { p50Ms: Math.round(Number(row.p50)), p99Ms: Math.round(Number(row.p99)), seconds: Number(row.seconds) };
}

async function scenario(engine: Engine, route: Result["route"], kind: Result["scenario"]): Promise<Result> {
  const url = route === "direct" ? DIRECT : POOLED;
  const jobs = kind === "steady" ? STEADY_JOBS : CRASH_JOBS;
  const timeout = kind === "replaced" ? 120_000 : TIMEOUT_MS;
  const result: Result = {
    engine,
    route,
    scenario: kind,
    jobs,
    finished: false,
    seconds: 0,
    jobsPerSecond: 0,
    enqueueSeconds: 0,
    p50Ms: 0,
    p99Ms: 0,
    confirmed: 0,
    transfers: 0,
    handlerRuns: 0,
    providerCalls: 0,
    secondsAfterKill: null,
    inFlightAtKill: null,
    error: null,
  };
  const workers: ChildProcess[] = [];
  let close: () => Promise<void> = async () => {};
  try {
    await reset();
    await prepare(engine, url);
    // One at a time, so engines that set up their own tables on start do not race each other.
    for (let n = 0; n < WORKERS; n += 1) workers.push(await startWorker(engine, url, `w${n}`));

    const jobIds = Array.from({ length: jobs }, () => randomUUID());
    const began = Date.now();
    close = await enqueue(engine, url, jobIds);
    result.enqueueSeconds = (Date.now() - began) / 1000;

    let killedAt: number | null = null;
    for (;;) {
      const now = await counts();
      if (now.confirmed >= jobs) break;
      if (Date.now() - began > timeout) throw new Error(`timed out with ${now.confirmed} of ${jobs} confirmed`);
      // Kill only while the victim is holding unfinished work, so the test always interrupts something.
      if (kind !== "steady" && killedAt === null && now.confirmed >= jobs * KILL_AT && (await inFlight("w0")) > 0) {
        const victim = workers[0] as ChildProcess;
        await stop(victim);
        killedAt = Date.now();
        result.inFlightAtKill = await inFlight("w0");
        // crash: the same worker comes back, as after a restart. replaced: the server is gone and another worker starts instead.
        workers[0] = await startWorker(engine, url, kind === "crash" ? "w0" : "w2");
      }
      await pause(kind !== "steady" && killedAt === null && now.confirmed >= jobs * KILL_AT ? 5 : 100);
    }
    result.finished = true;
    if (killedAt !== null) result.secondsAfterKill = (Date.now() - killedAt) / 1000;
    // Let anything still running settle before counting repeated work.
    await pause(1_500);
  } catch (error) {
    result.error = error instanceof Error ? error.message.slice(0, 400) : String(error);
  } finally {
    await Promise.all(workers.map(stop));
    await close().catch(() => {});
  }
  Object.assign(result, await counts());
  if (result.confirmed > 0) {
    const timing = await latency();
    result.p50Ms = timing.p50Ms;
    result.p99Ms = timing.p99Ms;
    result.seconds = Math.round(timing.seconds * 10) / 10;
    result.jobsPerSecond = Math.round(result.confirmed / timing.seconds);
  }
  return result;
}

const results: Result[] = [];
for (const engine of ENGINES) {
  if (only.length > 0 && !only.includes(engine)) continue;
  for (const route of ["direct", "pgbouncer"] as const) {
    for (const kind of ["steady", "crash", "replaced"] as const) {
      const result = await scenario(engine, route, kind);
      results.push(result);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  }
}

writeFileSync(
  new URL(`../results${only.length > 0 ? `-${only.join("-")}` : ""}.json`, import.meta.url),
  `${JSON.stringify({ settings: { WORKERS, CONCURRENCY, STEADY_JOBS, CRASH_JOBS, KILL_AT, LEASE_SECONDS, ...SETTINGS }, results }, null, 2)}\n`,
);
process.exit(0);
