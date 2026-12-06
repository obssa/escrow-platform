/**
 * The load test (docs/07, R6 step 4; docs/02, section 9), for k6. It models people as docs/02 estimates them: each
 * active person causes about one request every 20 seconds, one in ten of them a write. With USERS people active that is
 * USERS / 20 requests a second: reads of deals already made, and whole deals from proposal to release, through the real
 * API and worker with the simulated provider. The targets of docs/02 are its thresholds: a run that misses one fails.
 *
 *   USERS=30000 MINUTES=30 k6 run infra/load/k6/escrow.js     the R6 run, on production-like servers (waits on the owner)
 *   USERS=300 MINUTES=5 k6 run infra/load/k6/escrow.js         the nightly run in CI (.github/workflows/load.yml)
 *
 * Afterwards `pnpm --filter @escrow/api load-check` waits for every deal the run made to finish and checks the books.
 * It needs the sandbox in test mode: people are named with the test header, and the simulated customer pays.
 */
import { check, fail, sleep } from "k6";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";

const API = __ENV.API_URL || "http://127.0.0.1:8080";
const USERS = Number(__ENV.USERS || 300);
const MINUTES = Number(__ENV.MINUTES || 5);
/**
 * Each run's people and deals are its own, so runs never meet and the check afterwards finds only this run's. Named in
 * setup, which runs once: code out here runs again in every virtual user.
 */
const runName = () => __ENV.RUN || `k6_${Date.now().toString(36)}`;

/** docs/02, section 9: one request every 20 seconds a person; one in ten a write. A whole deal is about 12 writes. */
const REQUESTS_PER_SECOND = USERS / 20;
const DEALS_PER_MINUTE = Math.max(1, Math.round((REQUESTS_PER_SECOND * 0.1 * 60) / 12));
const READS_PER_SECOND = Math.max(1, Math.round(REQUESTS_PER_SECOND * 0.9));
/** Deals made before the run, for the reads to read. */
const READ_DEALS = Math.min(200, Math.max(10, Math.round(USERS / 50)));

const POINTS = ["price", "item", "deadline", "release", "problem", "safety"];
const PRICE = "50000"; // 500.00 birr: small, so the placeholder launch caps are not reached

/** From asking to pay until the deal is funded, as the buyer sees it (target: 99% under 5 s). */
const paymentToFunded = new Trend("payment_to_funded", true);
const dealsStarted = new Counter("deals_started");
const dealsReleased = new Counter("deals_released");
/** Deals that stopped part way (a refusal, or never funded): fail() alone ends the iteration but fails nothing (review of #185). */
const dealsFailed = new Counter("deals_failed");

export const options = {
  scenarios: {
    reading: {
      executor: "constant-arrival-rate",
      exec: "reading",
      rate: READS_PER_SECOND,
      timeUnit: "1s",
      duration: `${MINUTES}m`,
      preAllocatedVUs: Math.max(5, Math.ceil(READS_PER_SECOND / 2)),
      maxVUs: Math.max(20, READS_PER_SECOND * 4),
    },
    dealing: {
      executor: "constant-arrival-rate",
      exec: "dealing",
      rate: DEALS_PER_MINUTE,
      timeUnit: "1m",
      duration: `${MINUTES}m`,
      // A deal takes several seconds, most of it waiting for the money to be held.
      preAllocatedVUs: Math.max(5, Math.ceil(DEALS_PER_MINUTE / 4)),
      maxVUs: Math.max(20, DEALS_PER_MINUTE * 2),
      // A deal started near the end is let finish, so the check afterwards finds every deal finished.
      gracefulStop: "2m",
    },
  },
  thresholds: {
    "http_req_duration{kind:read}": ["p(95)<300"],
    "http_req_duration{kind:write}": ["p(95)<500"],
    payment_to_funded: ["p(99)<5000"],
    http_req_failed: ["rate<0.001"],
    checks: ["rate>0.999"],
    deals_failed: ["count==0"],
    // Fewer started than the model asked for: the load applied was less than claimed.
    dropped_iterations: ["count==0"],
  },
  summaryTrendStats: ["med", "p(95)", "p(99)", "max", "count"],
  // At 30,000 people, setup makes 200 deals one after another.
  setupTimeout: "10m",
};

function send(method, path, user, kind, name, body, key) {
  const headers = { "x-test-user": user };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key !== undefined) headers["idempotency-key"] = key;
  const response = http.request(method, `${API}${path}`, body === undefined ? null : JSON.stringify(body), { headers, tags: { kind, name } });
  if (!check(response, { [`${name}: ${response.status}`]: (r) => r.status >= 200 && r.status < 300 })) {
    fail(`${name} answered ${response.status}: ${String(response.body).slice(0, 200)}`);
  }
  return response.json();
}

function terms() {
  return {
    category: "other",
    item: { title: "Load test item", condition: "New", included: "" },
    price: { amount: PRICE, currency: "ETB" },
    feePayer: "seller",
    delivery: { method: "shipped", deadline: Date.now() + 7 * 86_400_000 },
    inspectionHours: 24,
    acceptancePoints: ["It is as described"],
    returnRule: "return_for_refund",
  };
}

/** One deal agreed by both sides; returns its id. */
function agreed(buyer, seller, key, kind) {
  const deal = send("POST", "/v1/deals", buyer, kind, "propose", { side: "buyer", counterpartyId: seller, terms: terms() }, key("propose"));
  for (const point of POINTS) send("POST", `/v1/deals/${deal.id}/key-points/${point}/confirm`, seller, kind, "confirm point", { version: 1 }, key(point));
  send("POST", `/v1/deals/${deal.id}/accept`, seller, kind, "accept", { version: 1 }, key("accept"));
  return deal.id;
}

function until(dealId, user, state, timeoutMs) {
  const began = Date.now();
  while (Date.now() - began < timeoutMs) {
    if (send("GET", `/v1/deals/${dealId}`, user, "read", "read deal").state === state) return Date.now() - began;
    sleep(0.25);
  }
  fail(`deal ${dealId} did not reach ${state} in ${timeoutMs} ms`);
}

export function setup() {
  const run = runName();
  const deals = [];
  for (let n = 0; n < READ_DEALS; n += 1) {
    const buyer = `${run}_rb${n}`;
    const seller = `${run}_rs${n}`;
    // Tagged apart: made one after another with nothing else running, they would flatter the writes' times (review of #185).
    deals.push({ id: agreed(buyer, seller, (step) => `${run}-r${n}-${step}`, "setup"), buyer, seller });
  }
  return { run, deals };
}

/** A person looking at one of their deals, as the app does while they wait on the other side. */
export function reading(data) {
  const deal = data.deals[Math.floor(Math.random() * data.deals.length)];
  send("GET", `/v1/deals/${deal.id}`, Math.random() < 0.5 ? deal.buyer : deal.seller, "read", "read deal");
}

/** A whole deal: agreed, paid, held, delivered and released. The payout to the seller is checked afterwards. */
export function dealing(data) {
  const id = `${__VU}_${__ITER}`;
  const buyer = `${data.run}_b${id}`;
  const seller = `${data.run}_s${id}`;
  const key = (step) => `${data.run}-${id}-${step}`;
  dealsStarted.add(1);
  try {
    wholeDeal(buyer, seller, key);
    dealsReleased.add(1);
  } catch (error) {
    dealsFailed.add(1);
    throw error;
  }
}

/**
 * Times from asking to pay until the deal shows funded, as the buyer sees it: the simulated customer's payment and up to
 * 250 ms of polling included, so it can only overstate docs/02's callback-to-funded time, never hide a miss.
 */
function wholeDeal(buyer, seller, key) {
  const dealId = agreed(buyer, seller, key, "write");
  const began = Date.now();
  const payment = send("POST", `/v1/deals/${dealId}/payments`, buyer, "write", "start payment");
  // The simulated customer pays at the provider: not one of ours, so not a write of ours.
  send("POST", `/v1/test/payments/${payment.paymentId}/pay`, buyer, "simulator", "pay (simulated)");
  until(dealId, buyer, "ACTIVE", 60_000);
  paymentToFunded.add(Date.now() - began);
  send("POST", `/v1/deals/${dealId}/deliver`, seller, "write", "deliver", undefined, key("deliver"));
  send("POST", `/v1/deals/${dealId}/accept-delivery`, buyer, "write", "accept delivery", undefined, key("release"));
}

export function handleSummary(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const ms = (value) => (value === undefined ? "-" : `${Math.round(value)} ms`);
  const failed = Object.entries(data.metrics)
    .filter(([, m]) => m.thresholds && Object.values(m.thresholds).some((t) => !t.ok))
    .map(([name]) => name);
  const run = data.setup_data?.run ?? "(setup failed)";
  const lines = [
    `Run ${run}: ${USERS} people for ${MINUTES} min (${READS_PER_SECOND} reads/s, ${DEALS_PER_MINUTE} deals/min)`,
    `Requests: ${metric("http_reqs").count ?? 0}, failed ${((metric("http_req_failed").rate ?? 0) * 100).toFixed(2)}%`,
    `Reads p95 ${ms(metric("http_req_duration{kind:read}")["p(95)"])} (target 300 ms)`,
    `Writes p95 ${ms(metric("http_req_duration{kind:write}")["p(95)"])} (target 500 ms)`,
    `Payment to funded p99 ${ms(metric("payment_to_funded")["p(99)"])} (target 5000 ms)`,
    `Deals: ${metric("deals_started").count ?? 0} started, ${metric("deals_released").count ?? 0} released, ${metric("deals_failed").count ?? 0} failed; dropped for want of time: ${metric("dropped_iterations").count ?? 0}`,
    failed.length === 0 ? "Every target met." : `Missed: ${failed.join(", ")}`,
    "",
  ];
  return { stdout: lines.join("\n"), "k6-summary.json": JSON.stringify({ run, users: USERS, minutes: MINUTES, metrics: data.metrics }, null, 2) };
}
