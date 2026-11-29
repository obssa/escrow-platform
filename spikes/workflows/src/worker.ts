import pg from "pg";
import { finish, retryLater, takeOutbox } from "../../../apps/api/src/platform/queue.js";
import { SETTINGS, steps, wholeJob } from "./job.js";

/**
 * One worker process for one engine. Started and killed by bench.ts.
 *
 *   tsx src/worker.ts <engine> <database url> <worker name> <concurrency>
 *
 * Prints "ready" once it is taking work. Runs until it is killed.
 */

function argument(index: number): string {
  const value = process.argv[index + 2];
  if (value === undefined) throw new Error("usage: worker <engine> <url> <worker> <concurrency>");
  return value;
}
const engine = argument(0);
const url = argument(1);
const worker = argument(2);
const concurrencyText = argument(3);
const concurrency = Number(concurrencyText);
const viaPooler = new URL(url).port === "64339";
const LEASE_SECONDS = 10;

const pool = new pg.Pool({ connectionString: url, max: concurrency + 4 });
pool.on("error", () => {});
const job = steps(pool, SETTINGS, worker);
const ready = (): void => void process.stdout.write("ready\n");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function runOutbox(): Promise<void> {
  ready();
  for (;;) {
    const taken = await takeOutbox(pool, "test", concurrency, LEASE_SECONDS, ["spike.payout"]);
    if (taken.length === 0) {
      await pause(100);
      continue;
    }
    await Promise.all(
      taken.map(async (message) => {
        const jobId = (message.payload as { jobId: string }).jobId;
        try {
          await wholeJob(job, jobId);
          await finish(pool, "outbox", message.id);
        } catch {
          await retryLater(pool, "outbox", message.id, "FAILED", 1);
        }
      }),
    );
  }
}

async function runPgBoss(): Promise<void> {
  const { PgBoss } = await import("pg-boss");
  // Tuned: pg-boss looks for jobs whose worker died every 60 seconds by default.
  const boss = new PgBoss({ connectionString: url, max: concurrency + 4, schedule: false, superviseIntervalSeconds: 5 });
  boss.on("error", () => {});
  await boss.start();
  await boss.work<{ jobId: string }>("payout", { batchSize: 1, localConcurrency: concurrency, pollingIntervalSeconds: 0.5 }, async ([item]) => {
    if (item !== undefined) await wholeJob(job, item.data.jobId);
  });
  ready();
}

async function runDbos(): Promise<void> {
  // DBOS reads the name of this worker from the environment when it is loaded; bench.ts sets DBOS__VMID.
  const { DBOS } = await import("@dbos-inc/dbos-sdk");
  DBOS.setConfig({
    name: "spike",
    systemDatabaseUrl: url,
    systemDatabasePoolSize: concurrency + 6,
    // LISTEN/NOTIFY does not survive a transaction-mode pooler, so it is turned off there and DBOS polls instead.
    useListenNotify: !viaPooler,
    logLevel: "error",
    runAdminServer: false,
  });
  const payout = DBOS.registerWorkflow(
    async (jobId: string) => {
      await DBOS.runStep(() => job.started(jobId), { name: "started" });
      await DBOS.runStep(() => job.reserve(jobId), { name: "reserve" });
      await DBOS.runStep(() => job.provider(jobId), { name: "provider", retriesAllowed: true, maxAttempts: 10, intervalSeconds: 0.2, backoffRate: 1.5 });
      await DBOS.runStep(() => job.confirm(jobId), { name: "confirm" });
    },
    { name: "payout" },
  );
  void payout;
  await DBOS.launch();
  await DBOS.registerQueue("payout", { workerConcurrency: concurrency, onConflict: "always_update" });
  ready();
}

const engines: Record<string, () => Promise<void>> = { outbox: runOutbox, pgboss: runPgBoss, dbos: runDbos };
const run = engines[engine];
if (run === undefined) throw new Error(`unknown engine ${engine}`);
await run();
