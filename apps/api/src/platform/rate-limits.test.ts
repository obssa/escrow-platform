import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit } from "../../test/kit.js";
import { resetAddressLimits } from "../accounts/address-limits.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer } from "../http/server.js";
import { allMigrations } from "./migrations.js";
import { databaseLimiter, forgetRateCounts, LIMITS, type Limit, memoryLimiter, rateLimitHeaders } from "./rate-limits.js";

/** Limits shared by every process (R6; docs/adr/0009-shared-limits.md), counted in a real PostgreSQL. */

let db: TestDatabase;
const kit = createKit(() => db);
const { context, person } = kit;
const FIVE: Limit = { name: "five", quota: 5, windowSeconds: 60 };
const T = 1_800_000_000_000;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  resetAddressLimits();
  await db.owner.query("DELETE FROM app.rate_counts");
});

describe("the shared limiter", () => {
  it("allows the limit once between two processes, not once each, and does not count what it refuses", async () => {
    const [one, two] = [databaseLimiter(db.app), databaseLimiter(db.app)];
    const seen = [];
    for (let n = 0; n < 3; n += 1) seen.push(await one(FIVE, "203.0.113.1", T));
    for (let n = 0; n < 3; n += 1) seen.push(await two(FIVE, "203.0.113.1", T));
    expect(seen.map((verdict) => [verdict.allowed, verdict.available])).toEqual([
      [true, 4],
      [true, 3],
      [true, 2],
      [true, 1],
      [true, 0],
      [false, 0],
    ]);
    const stored = await db.owner.query("SELECT hits FROM app.rate_counts");
    expect(stored.rows).toEqual([{ hits: 5 }]);
    // Another address has its own count.
    expect((await one(FIVE, "203.0.113.2", T)).allowed).toBe(true);
    // An IPv6 address counts by its /64.
    expect((await one(FIVE, "2001:db8:1:2::a", T)).available).toBe(4);
    expect((await two(FIVE, "2001:db8:1:2::b", T)).available).toBe(3);
  });

  it("slides: the last window still counts for the part of it that overlaps", async () => {
    const limiter = databaseLimiter(db.app);
    const start = Math.floor(T / 60_000) * 60_000;
    for (let n = 0; n < 5; n += 1) await limiter(FIVE, "a", start + 1_000);
    expect((await limiter(FIVE, "a", start + 59_000)).allowed).toBe(false);
    // A quarter into the next window: three quarters of the last one's five still count.
    const next = await limiter(FIVE, "a", start + 60_000 + 15_000);
    expect([next.allowed, next.available, next.resetSeconds]).toEqual([true, 0, 45]);
    // Two windows on, it is all forgotten.
    expect((await limiter(FIVE, "a", start + 180_000 + 1_000)).available).toBe(4);
  });

  it("can look without counting, and forgets counts too old to matter", async () => {
    const limiter = databaseLimiter(db.app);
    await limiter(FIVE, "b", T);
    expect((await limiter(FIVE, "b", T, false)).available).toBe(4);
    expect((await limiter(FIVE, "b", T, false)).available).toBe(4);
    for (let n = 0; n < 4; n += 1) await limiter(FIVE, "b", T);
    expect((await limiter(FIVE, "b", T, false)).allowed).toBe(false);
    expect(await forgetRateCounts(db.app, T)).toBe(0);
    expect(await forgetRateCounts(db.app, T + 3 * 3_600_000)).toBe(1);
  });

  it("counts in this process the same way when the service runs as one", async () => {
    const limiter = memoryLimiter();
    const seen = [];
    for (let n = 0; n < 6; n += 1) seen.push(await limiter(FIVE, "c", T + n * 1_000));
    expect(seen.map((verdict) => [verdict.allowed, verdict.available])).toEqual([
      [true, 4],
      [true, 3],
      [true, 2],
      [true, 1],
      [true, 0],
      [false, 0],
    ]);
    expect(seen[5]?.resetSeconds).toBe(55);
    expect((await limiter(FIVE, "d", T, false)).resetSeconds).toBe(60);
  });

  it("tells the client where it stands, as draft-ietf-httpapi-ratelimit-headers-12 says", () => {
    expect(rateLimitHeaders({ limit: LIMITS.apiKey, allowed: true, available: 599, resetSeconds: 60 })).toEqual({
      "RateLimit-Policy": '"api_key";q=600;w=60',
      RateLimit: '"api_key";a=599;w=60',
    });
    expect(rateLimitHeaders({ limit: LIMITS.codes, allowed: false, available: 0, resetSeconds: 1_200 })).toEqual({
      "RateLimit-Policy": '"code";q=10;w=3600',
      RateLimit: '"code";a=0;w=1200',
      "Retry-After": "1200",
    });
  });
});

describe("the service's limits, shared by its processes", () => {
  let first: FastifyInstance;
  let second: FastifyInstance;

  beforeAll(async () => {
    // Two processes of the service on one database.
    first = buildServer({ ctx: context({ limiter: databaseLimiter(db.app) }), auth: testAuthenticator() });
    second = buildServer({ ctx: context({ limiter: databaseLimiter(db.app) }), auth: testAuthenticator() });
  });

  afterAll(async () => {
    await first.close();
    await second.close();
  });

  const phone = () => `+2519${String(30_000_000 + Math.floor(Math.random() * 60_000_000))}`;
  const askCode = (server: FastifyInstance) =>
    server.inject({ method: "POST", url: "/v1/auth/codes", headers: { "content-type": "application/json" }, payload: { phone: phone() } });

  it("counts sign-in codes from an address across both, and says so in the answer", async () => {
    for (let n = 0; n < LIMITS.codes.quota; n += 1) expect((await askCode(n % 2 === 0 ? first : second)).statusCode).toBe(202);
    const last = await askCode(first);
    expect(last.statusCode).toBe(429);
    expect(last.headers["ratelimit-policy"]).toBe('"code";q=10;w=3600');
    expect(last.headers["ratelimit"]).toMatch(/^"code";a=0;w=\d+$/);
    expect(Number(last.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("limits each key, says how much is left on every answer, and stops guessing at keys from an address", async () => {
    const owner = person();
    const org = JSON.parse(
      (
        await first.inject({
          method: "POST",
          url: "/v1/orgs",
          headers: { "x-test-user": owner, "idempotency-key": crypto.randomUUID() },
          payload: { name: "Limits PLC" },
        })
      ).body,
    ).id as string;
    const key = JSON.parse(
      (
        await first.inject({
          method: "POST",
          url: `/v1/orgs/${org}/keys`,
          headers: { "x-test-user": owner, "idempotency-key": crypto.randomUUID() },
          payload: { name: "Limits", scopes: ["deals.read"] },
        })
      ).body,
    ).key as string;
    const read = (server: FastifyInstance, bearer: string) =>
      server.inject({ method: "GET", url: `/v1/orgs/${org}/deals`, headers: { authorization: `Bearer ${bearer}` } });

    const ok = await read(first, key);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["ratelimit-policy"]).toBe('"api_key";q=600;w=60');
    expect(ok.headers["ratelimit"]).toMatch(/^"api_key";a=599;w=\d+$/);
    expect((await read(second, key)).headers["ratelimit"]).toMatch(/^"api_key";a=598;w=\d+$/);

    // Keys that are not keys, from one address: after twenty, not even a real key is looked at from there for a while.
    const fake = `esk_test_${"A".repeat(43)}`;
    for (let n = 0; n < LIMITS.unknownKeys.quota; n += 1) expect((await read(n % 2 === 0 ? first : second, fake)).statusCode).toBe(401);
    const guessed = await read(first, fake);
    expect([guessed.statusCode, JSON.parse(guessed.body).code]).toEqual([429, "TOO_MANY_REQUESTS"]);
    expect((await read(second, key)).statusCode).toBe(429);
  });
});
