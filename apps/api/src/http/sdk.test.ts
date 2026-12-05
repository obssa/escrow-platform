import type { AddressInfo } from "node:net";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { Escrow, EscrowError, ROUTES, verifyWebhook } from "@escrow/sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CheckedAnswers, checkAnswers, missingFrom } from "../../test/answers.js";
import { createKit, START, terms } from "../../test/kit.js";
import { deliverWebhooks } from "../organisations/webhook-delivery.js";
import { allMigrations } from "../platform/migrations.js";
import { testAuthenticator } from "./auth.js";
import { buildServer, routes } from "./server.js";

/**
 * The SDK against the real API (R4 step 6; docs/adr/0007-developer-platform.md, sections 4 and 7): its route table is
 * the API's own routes that take a key, each with its scope; and over real HTTP it makes and follows a deal, a link, a
 * webhook address and an export, and verifies a webhook the worker sent.
 */

let db: TestDatabase;
let app: FastifyInstance;
/** Every success answer of a route the document describes, checked against it (R6 step 2). */
let answers: CheckedAnswers;
let base = "";
const kit = createKit(() => db);
const { context, person, hooks } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: testAuthenticator() });
  answers = checkAnswers(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
  await db.close();
});

async function asPerson(user: string, method: "GET" | "POST", path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "x-test-user": user, "idempotency-key": crypto.randomUUID(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function organisationWithKey(scopes: readonly string[]) {
  const owner = person();
  const org = await asPerson(owner, "POST", "/v1/orgs", { name: `SDK Shop ${owner}` });
  const id = org.body["id"] as string;
  kit.levels.set(id, "L2");
  const made = await asPerson(owner, "POST", `/v1/orgs/${id}/keys`, { name: "SDK", scopes });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { owner, id, sdk: new Escrow({ apiKey: made.body["key"] as string, organisationId: id, baseUrl: base }) };
}

describe("the SDK against the API", () => {
  it("names every route that takes a key, with its method and scope, and nothing else", () => {
    const api = routes.filter((route) => route.apiKey !== undefined).map((route) => `${route.method} ${route.path} ${route.apiKey}`);
    const sdk = Object.values(ROUTES).map(([method, path, scope]) => `${method} ${path} ${scope}`);
    expect(sdk.sort()).toEqual(api.sort());
  });

  it("makes and follows the organisation's deal, link, webhook address and export over HTTP, and verifies what was sent", async () => {
    const shop = await organisationWithKey(["deals.read", "deals.write", "links.read", "links.write", "statements.read", "webhooks.manage"]);
    const buyer = person();
    const made = await shop.sdk.deals.create({ counterpartyId: buyer, terms: terms() as never }, { idempotencyKey: "order-1" });
    // Sent again after a lost answer: the same deal.
    const again = await shop.sdk.deals.create({ counterpartyId: buyer, terms: terms() as never }, { idempotencyKey: "order-1" });
    expect(again["id"]).toBe(made["id"]);
    const dealId = made["id"] as string;
    expect((await shop.sdk.deals.get(dealId))["id"]).toBe(dealId);
    expect((await shop.sdk.deals.list()).deals.map((deal) => deal["id"])).toEqual([dealId]);
    // Proposed and not yet paid: it waits for payment.
    expect(await shop.sdk.deals.summary()).toMatchObject({ unpaid: { deals: 1 } });

    const { delivery: _delivery, ...rest } = terms();
    const link = await shop.sdk.links.create({ terms: { ...rest, delivery: { method: "shipped", hours: 48 } } as never });
    expect((await shop.sdk.links.get(link["id"] as string))["code"]).toBe(link["code"]);
    expect((await shop.sdk.links.list()).links).toHaveLength(1);

    const hook = await shop.sdk.webhooks.add({ url: "https://hooks.example.com/sdk", events: ["deal.cancelled"] });
    const secret = hook["secret"] as string;
    expect(secret).toMatch(/^whsec_/);

    hooks.sent.length = 0;
    await shop.sdk.deals.cancel(dealId);
    await deliverWebhooks(context(), 50);
    const sent = hooks.sent.at(-1);
    const event = verifyWebhook(secret, sent?.headers ?? {}, sent?.body ?? "", { now: START });
    expect([event.type, event.data["dealId"], event.data["state"]]).toEqual(["deal.cancelled", dealId, "CANCELLED"]);
    const endpointId = (hook["endpoint"] as { id: string }).id;
    const deliveries = await shop.sdk.webhooks.deliveries(endpointId);
    expect(deliveries.deliveries.map((d) => d["state"])).toEqual(["delivered"]);
    // Every other way a key reads and changes them, each answer checked against the document (R6 step 2).
    const deliveryId = deliveries.deliveries[0]?.["id"] as string;
    expect((await shop.sdk.webhooks.delivery(deliveryId))["delivery"]).toMatchObject({ id: deliveryId });
    expect((await shop.sdk.webhooks.resend(deliveryId))["id"]).toBe(deliveryId);
    expect((await shop.sdk.webhooks.list()).endpoints.map((each) => each["id"])).toEqual([endpointId]);
    expect((await shop.sdk.webhooks.get(endpointId))["id"]).toBe(endpointId);
    expect((await shop.sdk.webhooks.disable(endpointId))["id"]).toBe(endpointId);
    const linkId = link["id"] as string;
    expect((await shop.sdk.links.changeTerms(linkId, { ...rest, delivery: { method: "shipped", hours: 72 } } as never))["id"]).toBe(linkId);
    expect((await shop.sdk.links.disable(linkId))["id"]).toBe(linkId);
    expect(await shop.sdk.statements.get({ from: "2026-01-01", to: "2026-12-31" })).toBeTypeOf("object");

    const exported = await shop.sdk.statements.export({ kind: "deals", from: "2026-01-01", to: "2026-12-31" });
    expect(exported["kind"]).toBe("deals");
    expect(await shop.sdk.statements.exports()).toHaveLength(1);
  });

  it("gives the API's refusals as EscrowErrors: another organisation's deal, a scope the key lacks", async () => {
    const one = await organisationWithKey(["deals.read", "deals.write"]);
    const other = await organisationWithKey(["deals.read"]);
    const theirs = await one.sdk.deals.create({ counterpartyId: person(), terms: terms() as never });
    const notThere = await other.sdk.deals.get(theirs["id"] as string).catch((error: unknown) => error);
    expect(notThere).toBeInstanceOf(EscrowError);
    expect(notThere).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const lacking = await other.sdk.links.list().catch((error: unknown) => error);
    expect(lacking).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });
});

describe("what the API answered here", () => {
  it("is what its document says, field for field (R6 step 2)", () => {
    expect(answers.wrong).toEqual([]);
    expect(missingFrom(answers, "sdk.test.ts")).toEqual([]);
  });
});
