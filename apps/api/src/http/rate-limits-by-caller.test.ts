import { randomUUID } from "node:crypto";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, HOUR, START, terms } from "../../test/kit.js";
import { resetAddressLimits } from "../accounts/address-limits.js";
import { allMigrations } from "../platform/migrations.js";
import { LIMITS, memoryLimiter, type RateLimiter } from "../platform/rate-limits.js";
import { testAuthenticator } from "./auth.js";
import { buildServer, routes } from "./server.js";

/**
 * Limits by who is asking (audit S3, Dec 2026; docs/04, section 6): every signed-in person, every organisation, and the
 * routes that make deals, start payments, export, stream or read a payment link.
 */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { clock, context, key, person } = kit;
/** Each count the server asked for: which limit, and for whom. */
const counted: { readonly name: string; readonly partition: string }[] = [];
const counting = memoryLimiter();
const recording: RateLimiter = (limit, partition, nowMs) => {
  counted.push({ name: limit.name, partition });
  return counting(limit, partition, nowMs);
};

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: { ...context(), limiter: recording }, auth: testAuthenticator() });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(() => {
  clock.now = START;
  resetAddressLimits();
  counted.length = 0;
});

async function call(method: "GET" | "POST", url: string, headers: Record<string, string> = {}, body?: unknown) {
  const all = { "idempotency-key": key(), ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const response = await app.inject({
    method,
    url,
    headers: all,
    remoteAddress: "203.0.113.9",
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  return { status: response.statusCode, headers: response.headers, body: response.body === "" ? null : JSON.parse(response.body) };
}

const as = (user: string, extra: Record<string, string> = {}) => ({ "x-test-user": user, ...extra });

/** The counts one request asked for. */
async function countsOf(request: () => Promise<unknown>): Promise<{ readonly name: string; readonly partition: string }[]> {
  counted.length = 0;
  await request();
  return [...counted];
}

describe("limits by who is asking", () => {
  it("counts each person, each organisation and each address, before anything is read or written", async () => {
    const owner = person();
    const org = (await call("POST", "/v1/orgs", as(owner), { name: "Counted Shop PLC" })).body.id as string;
    kit.levels.set(org, "L2");
    const someId = randomUUID();

    // A person: on every route, and on the route's own limit, which counts the attempt whatever it then finds.
    expect(await countsOf(() => call("GET", `/v1/orgs/${org}`, as(owner)))).toEqual([{ name: "person", partition: owner }]);
    expect(await countsOf(() => call("POST", `/v1/deals/${someId}/payments`, as(owner)))).toEqual([
      { name: "person", partition: owner },
      { name: "payments", partition: owner },
    ]);
    expect(await countsOf(() => call("GET", `/v1/deals/${someId}/live`, as(owner)))).toEqual([
      { name: "person", partition: owner },
      { name: "streams", partition: owner },
    ]);
    expect(await countsOf(() => call("POST", `/v1/orgs/${org}/exports`, as(owner), {}))).toEqual([
      { name: "person", partition: owner },
      { name: "exports", partition: owner },
    ]);

    // Acting for the organisation: its own count too. Deals made count for the person who makes them.
    const made = await countsOf(() =>
      call("POST", "/v1/deals", as(owner, { "x-escrow-organisation": org }), { side: "seller", counterpartyId: person(), terms: terms() }),
    );
    expect(made).toEqual([
      { name: "organisation", partition: org },
      { name: "person", partition: owner },
      { name: "deals_made", partition: owner },
    ]);

    // Someone who is not a member is refused before anything is counted for the organisation: they cannot use it up.
    const outsider = person();
    const refused = await countsOf(async () =>
      expect((await call("GET", `/v1/deals/${someId}`, as(outsider, { "x-escrow-organisation": org }))).status).toBe(403),
    );
    expect(refused.some((each) => each.partition === org)).toBe(false);

    // A key: its own count and its organisation's, never a person's.
    const issued = await call("POST", `/v1/orgs/${org}/keys`, as(owner), { name: "Shop", scopes: ["deals.read"] });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const byKey = await countsOf(() => call("GET", `/v1/orgs/${org}/deals`, { authorization: `Bearer ${issued.body.key as string}` }));
    expect(byKey).toEqual([
      { name: "api_key", partition: issued.body.view.id as string },
      { name: "organisation", partition: org },
    ]);

    // A payment link read by anyone: its address, whether or not the code is a link's.
    expect(await countsOf(() => call("GET", "/v1/links/nosuchcode"))).toEqual([{ name: "link_read", partition: "203.0.113.9" }]);
  });

  it("refuses the 31st deal one person makes in an hour, says when to come back, and leaves everyone else alone", async () => {
    const buyer = person();
    const propose = (who: string) => call("POST", "/v1/deals", as(who), { side: "buyer", counterpartyId: person(), terms: terms() });
    const first = await propose(buyer);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    for (let n = 1; n < LIMITS.dealsMade.quota; n += 1) expect((await propose(buyer)).status).not.toBe(429);

    const over = await propose(buyer);
    expect([over.status, over.body.code]).toEqual([429, "TOO_MANY_REQUESTS"]);
    expect(over.headers["ratelimit-policy"]).toBe(`"deals_made";q=${LIMITS.dealsMade.quota};w=${LIMITS.dealsMade.windowSeconds}`);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    // Nothing was made by the refused request.
    const deals = await db.owner.query("SELECT count(*)::int AS n FROM app.deals WHERE buyer_id = $1 OR seller_id = $1", [buyer]);
    expect((deals.rows[0] as { n: number }).n).toBeLessThanOrEqual(LIMITS.dealsMade.quota);

    expect((await propose(person())).status).toBe(201);
    clock.now = START + 2 * HOUR;
    expect((await propose(buyer)).status).not.toBe(429);
  });

  it("is set on the routes that make deals, start payments, export, stream or read a link", () => {
    const rateOf = (method: string, path: string) => routes.find((route) => route.method === method && route.path === path)?.rate;
    expect(rateOf("POST", "/v1/deals")).toBe(LIMITS.dealsMade);
    expect(rateOf("POST", "/v1/links/:code/deals")).toBe(LIMITS.dealsMade);
    expect(rateOf("POST", "/v1/deals/:id/payments")).toBe(LIMITS.payments);
    expect(rateOf("POST", "/v1/orgs/:id/exports")).toBe(LIMITS.exports);
    expect(rateOf("GET", "/v1/deals/:id/live")).toBe(LIMITS.streams);
    expect(rateOf("GET", "/v1/links/:code")).toBe(LIMITS.linkReads);
    // Only on routes whose caller is a person or an address: a staff or callback route has its own guards.
    for (const route of routes.filter((each) => each.rate !== undefined)) expect(["user", "public"]).toContain(route.access);
  });
});
