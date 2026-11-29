import { writeFileSync } from "node:fs";
import { checkLedger } from "@escrow/ledger";
import pg from "pg";

/**
 * The first load run (docs/07, R1 step 9). Drives many whole deals at once through the running sandbox:
 * the real API, worker and database, with the simulated provider. Then checks that every deal finished
 * and the books balance.
 *
 *   pnpm sandbox:db
 *   WORKER_INTERVAL_MS=200 pnpm sandbox            (in one terminal)
 *   USERS=50 DEALS=4 pnpm --filter @escrow/api load-run
 *
 * This is not the 30,000-user proof (that is the R6 load test on production-like servers). It shows how
 * one machine behaves under concurrency and where waiting starts.
 */

const API = process.env["SANDBOX_URL"] ?? "http://127.0.0.1:8080";
const OWNER = process.env["MIGRATION_DATABASE_URL"] ?? "postgres://escrow_owner:local-owner@127.0.0.1:54329/escrow";
const APP = process.env["DATABASE_URL"] ?? "postgres://escrow_api:local-app@127.0.0.1:54329/escrow";
const USERS = Number(process.env["USERS"] ?? 50);
const DEALS = Number(process.env["DEALS"] ?? 4);
const PRICE = "50000"; // 500.00 birr: small, so the placeholder launch caps are not reached
const POINTS = ["price", "item", "deadline", "release", "problem", "safety"];
const run = Date.now().toString(36);

const timings = new Map<string, number[]>();
let failures = 0;
let requests = 0;

async function call(name: string, method: string, path: string, user: string, body?: unknown, key?: string): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { "x-test-user": user };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key !== undefined) headers["idempotency-key"] = key;
  const began = performance.now();
  const response = await fetch(`${API}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = (await response.json()) as Record<string, unknown>;
  requests += 1;
  const list = timings.get(name) ?? [];
  list.push(performance.now() - began);
  timings.set(name, list);
  if (!response.ok) {
    failures += 1;
    throw new Error(`${name} failed: ${response.status} ${String(json["code"])}`);
  }
  return json;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(dealId: string, user: string, state: string, timeoutMs: number): Promise<number> {
  const began = performance.now();
  while (performance.now() - began < timeoutMs) {
    const deal = await call("read deal", "GET", `/v1/deals/${dealId}`, user);
    if (deal["state"] === state) return performance.now() - began;
    await pause(250);
  }
  throw new Error(`deal ${dealId} did not reach ${state}`);
}

const waits = { funded: [] as number[], completed: [] as number[] };

async function oneDeal(user: number, n: number): Promise<void> {
  const buyer = `load_${run}_b${user}_${n}`;
  const seller = `load_${run}_s${user}_${n}`;
  const k = (step: string) => `${run}-${user}-${n}-${step}`;
  const terms = {
    category: "other",
    item: { title: "Load test item", condition: "New", included: "" },
    price: { amount: PRICE, currency: "ETB" },
    feePayer: "seller",
    delivery: { method: "shipped", deadline: Date.now() + 7 * 86_400_000 },
    inspectionHours: 24,
    acceptancePoints: ["It is as described"],
    returnRule: "return_for_refund",
  };
  const deal = await call("propose", "POST", "/v1/deals", buyer, { side: "buyer", counterpartyId: seller, terms }, k("propose"));
  const id = String(deal["id"]);
  for (const point of POINTS) await call("confirm point", "POST", `/v1/deals/${id}/key-points/${point}/confirm`, seller, { version: 1 }, k(point));
  await call("accept", "POST", `/v1/deals/${id}/accept`, seller, { version: 1 }, k("accept"));
  const payment = await call("start payment", "POST", `/v1/deals/${id}/payments`, buyer);
  await call("pay (simulated)", "POST", `/v1/test/payments/${String(payment["paymentId"])}/pay`, buyer);
  waits.funded.push(await until(id, buyer, "ACTIVE", 60_000));
  await call("deliver", "POST", `/v1/deals/${id}/deliver`, seller, undefined, k("deliver"));
  await call("accept delivery", "POST", `/v1/deals/${id}/accept-delivery`, buyer, undefined, k("release"));
  waits.completed.push(await until(id, seller, "COMPLETED", 120_000));
}

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0);
};

const began = performance.now();
const results = await Promise.allSettled(
  Array.from({ length: USERS }, async (_, user) => {
    for (let n = 0; n < DEALS; n += 1) await oneDeal(user, n);
  }),
);
const seconds = (performance.now() - began) / 1000;
const failedUsers = results.filter((r) => r.status === "rejected");

const owner = new pg.Client({ connectionString: OWNER });
await owner.connect();
const finished = await owner.query("SELECT state, count(*)::int AS n FROM app.deals WHERE buyer_id LIKE $1 GROUP BY state ORDER BY state", [`load_${run}_%`]);
await owner.end();
const app = new pg.Client({ connectionString: APP });
await app.connect();
const books = await checkLedger(app);
await app.end();

const summary = {
  when: new Date().toISOString(),
  users: USERS,
  dealsPerUser: DEALS,
  deals: USERS * DEALS,
  seconds: Math.round(seconds * 10) / 10,
  requests,
  requestsPerSecond: Math.round(requests / seconds),
  failedRequests: failures,
  failedUsers: failedUsers.length,
  firstFailure: failedUsers[0]?.status === "rejected" ? String((failedUsers[0] as PromiseRejectedResult).reason).slice(0, 200) : null,
  dealsByState: Object.fromEntries(finished.rows.map((r) => [r.state, r.n])),
  booksBalance: books.ok,
  latencyMs: Object.fromEntries(
    [...timings].map(([name, values]) => [
      name,
      { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99) },
    ]),
  ),
  paymentToMoneyHeldMs: { p50: percentile(waits.funded, 50), p95: percentile(waits.funded, 95) },
  releaseToSellerPaidMs: { p50: percentile(waits.completed, 50), p95: percentile(waits.completed, 95) },
};
console.log(JSON.stringify(summary, null, 2));
writeFileSync(new URL(`./load-run-${USERS}x${DEALS}.json`, import.meta.url), `${JSON.stringify(summary, null, 2)}\n`);
process.exit(failedUsers.length === 0 && books.ok ? 0 : 1);
