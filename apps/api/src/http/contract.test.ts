import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CHECKED_BY } from "../../test/answers.js";
import { createKit } from "../../test/kit.js";
import { resetAddressLimits } from "../accounts/address-limits.js";
import { allMigrations } from "../platform/migrations.js";
import { ANSWERS } from "./answers.js";
import { testAuthenticator } from "./auth.js";
import { buildServer, forDocument, openApi, type Route, routes } from "./server.js";

/**
 * The R4 gate's contract (docs/adr/0007-developer-platform.md, section 7): what the API says of itself, in its OpenAPI
 * document, is what it does with an organisation's API key. Every route that takes a key names its scope there and
 * answers as the document says: a key that is not one, 401; one without the scope, 403; both as RFC 9457 problems of
 * the documented shape. Every other route for people refuses a key outright. A route added without its place in the
 * document fails here.
 */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { context, person } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: testAuthenticator() });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

type Operation = { readonly "x-api-key-scope"?: string; readonly security?: readonly Record<string, readonly string[]>[]; readonly requestBody?: unknown };
const document = openApi() as {
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
  readonly components: { readonly schemas: { readonly Problem: { readonly required: readonly string[] } }; readonly securitySchemes: Record<string, unknown> };
};
const operationOf = (route: Route) => document.paths[route.path.replace(/:([A-Za-z]+)/g, "{$1}")]?.[route.method.toLowerCase()];

const SOME_ID = "0193a8f0-0000-7000-8000-0000000000aa";

async function call(route: Route, org: string, authorization: string) {
  const url = route.path
    .replace(":id", route.path.startsWith("/v1/orgs/") ? org : SOME_ID)
    .replace(/:([A-Za-z]+)/g, (_, name: string) => (name === "point" ? "price" : name === "code" ? "abcdefghij" : SOME_ID));
  const response = await app.inject({ method: route.method, url, headers: { authorization, "idempotency-key": crypto.randomUUID() } });
  return { status: response.statusCode, type: String(response.headers["content-type"] ?? ""), body: response.body === "" ? null : JSON.parse(response.body) };
}

/** A refusal as the document's Problem says: its required fields, of their types, the status repeated, a code. */
function expectProblem(name: string, answer: Awaited<ReturnType<typeof call>>, status: number, code: string) {
  expect([name, answer.status, answer.body?.code]).toEqual([name, status, code]);
  expect(answer.type, name).toContain("application/problem+json");
  for (const field of document.components.schemas.Problem.required) expect(answer.body?.[field], `${name}: ${field}`).toBeDefined();
  expect([typeof answer.body.type, typeof answer.body.title, answer.body.status]).toEqual(["string", "string", status]);
}

async function organisationWithKey(scopes: readonly string[]) {
  const owner = person();
  const made = await app.inject({
    method: "POST",
    url: "/v1/orgs",
    headers: { "x-test-user": owner, "idempotency-key": crypto.randomUUID() },
    payload: { name: `Contract ${owner}` },
  });
  const org = JSON.parse(made.body).id as string;
  const key = await app.inject({
    method: "POST",
    url: `/v1/orgs/${org}/keys`,
    headers: { "x-test-user": owner, "idempotency-key": crypto.randomUUID() },
    payload: { name: "Contract", scopes },
  });
  return { org, key: JSON.parse(key.body).key as string };
}

describe("the API's contract with an organisation's key", () => {
  const keyRoutes = routes.filter((route) => route.apiKey !== undefined);

  it("is in the document: each route that takes a key names its scope and the key's scheme; each body its schema", () => {
    expect(Object.keys(document.components.securitySchemes).sort()).toEqual(["apiKey", "session", "staffSession"]);
    expect(keyRoutes.length).toBeGreaterThan(20);
    for (const route of routes) {
      const operation = operationOf(route);
      const name = `${route.method} ${route.path}`;
      expect(operation, name).toBeDefined();
      expect(operation?.["x-api-key-scope"], name).toBe(route.apiKey);
      const security =
        route.access === "user"
          ? [{ session: [] }, ...(route.apiKey === undefined ? [] : [{ apiKey: [route.apiKey] }])]
          : route.access === "staff"
            ? [{ staffSession: [] }]
            : [];
      expect(operation?.security, name).toEqual(security);
      expect(operation?.requestBody !== undefined, name).toBe(route.body !== undefined);
    }
  });

  it("refuses a key that is not one, and one without the route's scope, as the document says", async () => {
    const reading = await organisationWithKey(["deals.read"]);
    const hooks = await organisationWithKey(["webhooks.manage"]);
    for (const route of keyRoutes) {
      // Every route from one address: more keys that are not keys than an address may show (R6), so counted afresh.
      resetAddressLimits();
      const name = `${route.method} ${route.path}`;
      expectProblem(`${name} (no such key)`, await call(route, reading.org, `Bearer esk_test_${"A".repeat(43)}`), 401, "UNAUTHENTICATED");
      const lacking = route.apiKey === "deals.read" ? hooks : reading;
      expectProblem(`${name} (without its scope)`, await call(route, lacking.org, `Bearer ${lacking.key}`), 403, "FORBIDDEN");
    }
  });

  it("describes what each route that takes a key answers on success, as a schema (R6 step 2)", () => {
    for (const route of keyRoutes) {
      const success = (operationOf(route) as { readonly responses?: Record<string, { readonly content?: Record<string, { readonly schema?: unknown }> }> })
        ?.responses?.["2XX"];
      expect([`${route.method} ${route.path}`, typeof success?.content?.["application/json"]?.schema]).toEqual([`${route.method} ${route.path}`, "object"]);
    }
  });

  it("refers only to schemas it has, and every route's answer is checked against a real one in some test (review of #162)", () => {
    const text = JSON.stringify(document);
    expect(text).not.toContain("$defs");
    const schemas = document.components.schemas as unknown as Record<string, unknown>;
    for (const [, name] of text.matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) expect(schemas[name as string], name).toBeDefined();
    // A schema repeated inside an answer other than a JSON value would need a component of its own: refused, not lost.
    type Tree = { readonly children: readonly Tree[] };
    const tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(tree) }));
    expect(() => forDocument(z.object({ tree }))).toThrow(/a component of its own/);
    const checked = new Set(Object.values(CHECKED_BY).flat());
    expect(Object.keys(ANSWERS).filter((route) => !checked.has(route as never))).toEqual([]);
  });

  it("lets a key with the scope reach each route: whatever it answers then, it is not a refusal of the key", async () => {
    const all = await organisationWithKey(["deals.read", "deals.write", "links.read", "links.write", "statements.read", "webhooks.manage"]);
    for (const route of keyRoutes) {
      const answer = await call(route, all.org, `Bearer ${all.key}`);
      const name = `${route.method} ${route.path}`;
      // Past the key: never 401 or 403, whatever the route then says of what it was sent (not there, a body it cannot
      // read); and the organisation's own lists, which need nothing more, answer 200.
      expect([name, answer.status === 401 || answer.status === 403], JSON.stringify(answer.body)).toEqual([name, false]);
      if (route.method === "GET" && !/:(endpointId|deliveryId|linkId)/.test(route.path) && route.query === undefined && route.path.startsWith("/v1/orgs/:id"))
        expect([name, answer.status]).toEqual([name, 200]);
    }
  });

  it("refuses a key on every other route, for people, staff, providers or anyone, outright", async () => {
    const all = await organisationWithKey(["deals.read"]);
    for (const route of routes.filter((each) => each.apiKey === undefined))
      expectProblem(`${route.method} ${route.path}`, await call(route, all.org, `Bearer ${all.key}`), 403, "NOT_FOR_API_KEYS");
  });
});
