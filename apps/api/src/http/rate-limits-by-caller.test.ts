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
 * Limits by who is asking (audit S3, Dec 2026; docs/04, section 5; ADR 0009): every signed-in person, every
 * organisation, the routes that make deals, start payments, export and stream, and payment link codes that are no link.
 */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { clock, context, key, person } = kit;
/** Each count the server asked for: which limit, and for whom. */
const counted: { readonly name: string; readonly partition: string }[] = [];
/** A limit the next requests are refused by, whatever its count, to see each one answered. */
let refusing: string | null = null;
const counting = memoryLimiter();
const recording: RateLimiter = async (limit, partition, nowMs) => {
  counted.push({ name: limit.name, partition });
  if (limit.name === refusing) return { limit, allowed: false, available: 0, resetSeconds: 42 };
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
  refusing = null;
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

async function business(name: string) {
  const owner = person();
  const org = (await call("POST", "/v1/orgs", as(owner), { name })).body.id as string;
  kit.levels.set(org, "L2");
  return { owner, org };
}

describe("limits by who is asking", () => {
  it("counts each person, then their organisation, before anything is read or written", async () => {
    const { owner, org } = await business("Counted Shop PLC");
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

    // Acting for the organisation: its members' count too, after the person's. Deals made count for whoever makes them.
    const made = await countsOf(() =>
      call("POST", "/v1/deals", as(owner, { "x-escrow-organisation": org }), { side: "seller", counterpartyId: person(), terms: terms() }),
    );
    expect(made).toEqual([
      { name: "person", partition: owner },
      { name: "deals_made", partition: owner },
      { name: "organisation", partition: `members:${org}` },
    ]);

    // Someone who is not a member is refused before anything is counted for the organisation: they cannot use it up.
    const outsider = person();
    const refused = await countsOf(async () =>
      expect((await call("GET", `/v1/deals/${someId}`, as(outsider, { "x-escrow-organisation": org }))).status).toBe(403),
    );
    expect(refused.some((each) => each.partition.endsWith(org))).toBe(false);

    // A key: its own count and its organisation's keys', never a person's, and never the members'.
    const issued = await call("POST", `/v1/orgs/${org}/keys`, as(owner), { name: "Shop", scopes: ["deals.read"] });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const byKey = await countsOf(() => call("GET", `/v1/orgs/${org}/deals`, { authorization: `Bearer ${issued.body.key as string}` }));
    expect(byKey).toEqual([
      { name: "api_key", partition: issued.body.view.id as string },
      { name: "organisation", partition: `keys:${org}` },
    ]);
  });

  it("answers 429 for each limit once it is spent, naming it, and spends nothing wider on the way", async () => {
    const { owner, org } = await business("Refused Shop PLC");
    const someId = randomUUID();
    const cases: [string, () => ReturnType<typeof call>][] = [
      ["person", () => call("GET", `/v1/orgs/${org}`, as(owner))],
      ["deals_made", () => call("POST", "/v1/deals", as(owner), { side: "buyer", counterpartyId: person(), terms: terms() })],
      ["payments", () => call("POST", `/v1/deals/${someId}/payments`, as(owner))],
      ["exports", () => call("POST", `/v1/orgs/${org}/exports`, as(owner), {})],
      ["streams", () => call("GET", `/v1/deals/${someId}/live`, as(owner))],
      ["organisation", () => call("GET", `/v1/deals/${someId}`, as(owner, { "x-escrow-organisation": org }))],
      ["link_miss", () => call("GET", "/v1/links/nosuchcode")],
    ];
    for (const [name, request] of cases) {
      refusing = name;
      const answer = await request();
      expect([name, answer.status, answer.body.code]).toEqual([name, 429, "TOO_MANY_REQUESTS"]);
      expect(answer.headers["ratelimit-policy"]).toContain(`"${name}"`);
      expect(answer.headers["retry-after"]).toBe("42");
    }
    // A person refused acting for their organisation: nothing was counted for the organisation.
    refusing = "person";
    const spent = await countsOf(() => call("GET", `/v1/deals/${someId}`, as(owner, { "x-escrow-organisation": org })));
    expect(spent).toEqual([{ name: "person", partition: owner }]);
  });

  it("refuses the 31st deal one person makes in an hour, but never a request sent again whose deal was made", async () => {
    const buyer = person();
    const keys: string[] = [];
    const propose = (who: string, idempotency = key()) =>
      call("POST", "/v1/deals", { ...as(who), "idempotency-key": idempotency }, { side: "buyer", counterpartyId: person(), terms: terms() });
    const sellers = Array.from({ length: LIMITS.dealsMade.quota + 1 }, () => person());
    const ids: string[] = [];
    for (let n = 0; n < LIMITS.dealsMade.quota; n += 1) {
      const idempotency = key();
      const made = await call(
        "POST",
        "/v1/deals",
        { ...as(buyer), "idempotency-key": idempotency },
        { side: "buyer", counterpartyId: sellers[n] as string, terms: terms() },
      );
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      keys.push(idempotency);
      ids.push(made.body.id as string);
    }

    const over = await propose(buyer);
    expect([over.status, over.body.code]).toEqual([429, "TOO_MANY_REQUESTS"]);
    expect(over.headers["ratelimit-policy"]).toBe(`"deals_made";q=${LIMITS.dealsMade.quota};w=${LIMITS.dealsMade.windowSeconds}`);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    const deals = await db.owner.query("SELECT count(*)::int AS n FROM app.deals WHERE buyer_id = $1", [buyer]);
    expect(deals.rows[0].n).toBe(LIMITS.dealsMade.quota);

    // The last proposal, sent again with its key (its answer was lost on the way): the same deal, not a refusal.
    const again = await call(
      "POST",
      "/v1/deals",
      { ...as(buyer), "idempotency-key": keys.at(-1) as string },
      { side: "buyer", counterpartyId: sellers[LIMITS.dealsMade.quota - 1] as string, terms: terms() },
    );
    expect([again.status, again.body.id]).toEqual([201, ids.at(-1)]);

    // Everyone else is untouched, and an hour later the buyer may again.
    expect((await propose(person())).status).toBe(201);
    clock.now = START + 2 * HOUR;
    expect((await propose(buyer)).status).toBe(201);
  });

  it("counts only link codes that are no link: a real link is shown to everyone behind one address", async () => {
    const { owner, org } = await business("Shared Address Shop PLC");
    const { delivery: _delivery, ...rest } = terms();
    const link = await call("POST", `/v1/orgs/${org}/links`, as(owner), { terms: { ...rest, delivery: { method: "shipped", hours: 48 } }, maxDeals: 5 });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const code = link.body.code as string;
    for (let n = 0; n < LIMITS.linkMisses.quota * 2; n += 1) expect((await call("GET", `/v1/links/${code}`)).status).toBe(200);
    expect(counted.some((each) => each.name === "link_miss")).toBe(false);

    for (let n = 0; n < LIMITS.linkMisses.quota; n += 1) expect((await call("GET", `/v1/links/nosuchcode${n}`)).status).toBe(404);
    expect((await call("GET", "/v1/links/nosuchcodeagain")).status).toBe(429);
    // The guesser's address is slowed; the real link is still shown to it.
    expect((await call("GET", `/v1/links/${code}`)).status).toBe(200);
  });

  it("is set on the routes that make deals, start payments, export or stream, all of them a person's", () => {
    const rateOf = (method: string, path: string) => routes.find((route) => route.method === method && route.path === path)?.rate;
    expect(rateOf("POST", "/v1/deals")).toBe(LIMITS.dealsMade);
    expect(rateOf("POST", "/v1/links/:code/deals")).toBe(LIMITS.dealsMade);
    expect(rateOf("POST", "/v1/deals/:id/payments")).toBe(LIMITS.payments);
    expect(rateOf("POST", "/v1/orgs/:id/exports")).toBe(LIMITS.exports);
    expect(rateOf("GET", "/v1/deals/:id/live")).toBe(LIMITS.streams);
    for (const route of routes.filter((each) => each.rate !== undefined)) expect(route.access).toBe("user");
    // An idempotent route with a limit of its own knows where its answers are kept, or a retry would be refused.
    for (const route of routes.filter((each) => each.rate !== undefined && each.idempotent === true && each.path !== "/v1/orgs/:id/exports"))
      expect(route.replayScope, route.path).toBeDefined();
  });
});
