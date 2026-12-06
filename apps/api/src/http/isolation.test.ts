import { KEY_POINTS } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, terms } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { testAuthenticator } from "./auth.js";
import { buildServer, routes } from "./server.js";

/**
 * The R3 gate over HTTP (ADR 0006, section 2): every organisation route, and every deal route a member may use for an
 * organisation, is tried by a member of one organisation against another's. None succeeds, none changes anything, and
 * each answers as if the other did not exist: 404. A route added later without a case here fails this test. This tests
 * the service's own checks (membership, the party to a deal); `organisations/isolation.test.ts` tests the database's
 * row-level security beneath them, which holds even where a check is missed.
 */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { context, key, person } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: testAuthenticator() });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

interface Sent {
  readonly user: string;
  readonly org?: string;
  readonly body?: unknown;
  /** An organisation's API key, sent instead of the person. */
  readonly apiKey?: string;
}

async function call(method: string, url: string, sent: Sent) {
  const headers: Record<string, string> = {
    ...(sent.apiKey === undefined ? { "x-test-user": sent.user } : { authorization: `Bearer ${sent.apiKey}` }),
    "idempotency-key": key(),
  };
  if (sent.org !== undefined) headers["x-escrow-organisation"] = sent.org;
  if (sent.body !== undefined) headers["content-type"] = "application/json";
  const response = await app.inject({
    method: method as "GET" | "POST",
    url,
    headers,
    ...(sent.body === undefined ? {} : { payload: JSON.stringify(sent.body) }),
  });
  return { status: response.statusCode, body: response.body === "" ? null : JSON.parse(response.body) };
}

const { delivery: _delivery, ...rest } = terms();
const LINK_TERMS = { ...rest, delivery: { method: "shipped", hours: 48 } };
const SOME_ID = "0193a8f0-0000-7000-8000-0000000000aa";

/** A body each organisation route takes, so the request reaches the organisation's check rather than a schema's. */
const ORG_ROUTES: Readonly<Record<string, { readonly body?: unknown; readonly query?: string }>> = {
  "GET /v1/orgs/:id": {},
  "POST /v1/orgs/:id/invites": { body: { role: "viewer" } },
  "POST /v1/orgs/:id/invites/:inviteId/revoke": {},
  "POST /v1/orgs/:id/members/:memberId/role": { body: { role: "admin" } },
  "POST /v1/orgs/:id/members/:memberId/remove": {},
  "POST /v1/orgs/:id/links": { body: { terms: LINK_TERMS } },
  "GET /v1/orgs/:id/links": {},
  "GET /v1/orgs/:id/links/:linkId": {},
  "GET /v1/orgs/:id/deals": { query: "?view=all" },
  "GET /v1/orgs/:id/summary": {},
  "GET /v1/orgs/:id/statement": { query: "?from=2026-01-01&to=2026-12-31" },
  "POST /v1/orgs/:id/exports": { body: { kind: "deals", from: "2026-01-01", to: "2026-12-31" } },
  "GET /v1/orgs/:id/exports": {},
  "POST /v1/orgs/:id/links/:linkId/terms": { body: { terms: LINK_TERMS } },
  "POST /v1/orgs/:id/links/:linkId/disable": {},
  "POST /v1/orgs/:id/keys": { body: { name: "Shop", scopes: ["deals.read"] } },
  "GET /v1/orgs/:id/keys": {},
  "POST /v1/orgs/:id/keys/:keyId/revoke": {},
  "POST /v1/orgs/:id/webhooks": { body: { url: "https://hooks.example.com/escrow", events: ["deal.funded"] } },
  "GET /v1/orgs/:id/webhooks": {},
  "POST /v1/orgs/:id/webhooks/:endpointId/rotate-secret": {},
  "GET /v1/orgs/:id/webhooks/:endpointId": {},
  "POST /v1/orgs/:id/webhooks/:endpointId/disable": {},
  "GET /v1/orgs/:id/webhooks/:endpointId/deliveries": {},
  "GET /v1/orgs/:id/webhook-deliveries/:deliveryId": {},
  "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend": {},
};

/** A body each deal route a member may use for an organisation takes. Making a deal is not about another's: left out. */
const DEAL_ROUTES: Readonly<Record<string, { readonly body?: unknown }>> = {
  "GET /v1/deals/:id": {},
  "GET /v1/deals/:id/live": {},
  "POST /v1/deals/:id/key-points/:point/confirm": { body: { version: 1 } },
  "POST /v1/deals/:id/accept": { body: { version: 1 } },
  "POST /v1/deals/:id/terms": { body: { terms: terms(), reason: "A better price" } },
  "POST /v1/deals/:id/cancel": {},
  "POST /v1/deals/:id/cancel-requests": {},
  "POST /v1/deals/:id/cancel-requests/:requestId/answer": { body: { agree: true } },
  "POST /v1/deals/:id/cancel-requests/:requestId/withdraw": {},
  "POST /v1/deals/:id/disputes": { body: { reason: "NOT_AS_DESCRIBED", point: 0, statement: "The screen is cracked." } },
  "POST /v1/deals/:id/dispute-offers": { body: { kind: "REFUND" } },
  "POST /v1/deals/:id/dispute-offers/:offerId/answer": { body: { accept: true } },
  "POST /v1/deals/:id/dispute-offers/:offerId/withdraw": {},
  "POST /v1/deals/:id/disputes/appeal": { body: { statement: "The decision missed the photos." } },
  "POST /v1/deals/:id/deliver": {},
  "POST /v1/deals/:id/handover": { body: { code: "123456" } },
};

const named = (route: { method: string; path: string }) => `${route.method} ${route.path}`;

async function business(name: string) {
  const owner = person();
  const made = await call("POST", "/v1/orgs", { user: owner, body: { name } });
  expect(made.status).toBe(201);
  const id = made.body.id as string;
  kit.levels.set(id, "L2");
  return { owner, id };
}

describe("one organisation against another, on every route", () => {
  it("covers every organisation route, and every deal route that acts for one", () => {
    const orgRoutes = routes.filter((r) => r.path.startsWith("/v1/orgs/:id")).map(named);
    expect(orgRoutes.sort()).toEqual(Object.keys(ORG_ROUTES).sort());
    const acting = routes.filter((r) => r.actsFor !== undefined && named(r) !== "POST /v1/deals").map(named);
    expect(acting.sort()).toEqual(Object.keys(DEAL_ROUTES).sort());
  });

  it("answers a member of A, on B's organisation and on B's things, as if they were not there, and changes nothing", async () => {
    const a = await business("Gate A PLC");
    const b = await business("Gate B PLC");
    // B's things: a link, an open invitation, a member, a deal, an export.
    const link = await call("POST", `/v1/orgs/${b.id}/links`, { user: b.owner, body: { terms: LINK_TERMS } });
    expect(link.status).toBe(201);
    expect((await call("POST", `/v1/orgs/${b.id}/invites`, { user: b.owner, body: { role: "viewer" } })).status).toBe(201);
    const joining = await call("POST", `/v1/orgs/${b.id}/invites`, { user: b.owner, body: { role: "finance" } });
    const member = person();
    expect((await call("POST", "/v1/orgs/join", { user: member, body: { invite: joining.body.invite } })).status).toBe(200);
    const invite = (await db.owner.query("SELECT id FROM app.organisation_invites WHERE organisation_id = $1 AND used_at IS NULL", [b.id])).rows[0] as {
      id: string;
    };
    const deal = await call("POST", "/v1/deals", { user: b.owner, org: b.id, body: { side: "seller", counterpartyId: person(), terms: terms() } });
    expect(deal.status).toBe(201);
    expect((await call("POST", `/v1/orgs/${b.id}/exports`, { user: b.owner, body: ORG_ROUTES["POST /v1/orgs/:id/exports"]?.body })).status).toBe(200);
    const madeKey = await call("POST", `/v1/orgs/${b.id}/keys`, { user: b.owner, body: { name: "B's shop", scopes: ["deals.read"] } });
    expect(madeKey.status).toBe(201);
    const hook = await call("POST", `/v1/orgs/${b.id}/webhooks`, { user: b.owner, body: ORG_ROUTES["POST /v1/orgs/:id/webhooks"]?.body });
    expect(hook.status, JSON.stringify(hook.body)).toBe(201);
    const before = await snapshot(b.id);

    const ids = {
      linkId: link.body.id as string,
      inviteId: invite.id,
      memberId: member,
      keyId: madeKey.body.view.id as string,
      endpointId: hook.body.endpoint.id as string,
    };
    const url = (path: string, org: string, query = "") =>
      `${path.replace(":id", org).replace(":linkId", ids.linkId).replace(":inviteId", ids.inviteId).replace(":memberId", ids.memberId).replace(":keyId", ids.keyId).replace(":endpointId", ids.endpointId)}${query}`;

    for (const [name, sample] of Object.entries(ORG_ROUTES)) {
      const [method, path] = name.split(" ") as [string, string];
      // A's owner, on B: B is not there.
      const onB = await call(method, url(path, b.id, sample.query), { user: a.owner, ...(sample.body === undefined ? {} : { body: sample.body }) });
      expect([name, onB.status, onB.body?.code]).toEqual([name, 404, "NOT_FOUND"]);
      // A's owner, on A, naming B's link, invitation or member: not A's, so not there either.
      if (/:(linkId|inviteId|memberId|keyId|endpointId)/.test(path)) {
        const crossed = await call(method, url(path, a.id, sample.query), { user: a.owner, ...(sample.body === undefined ? {} : { body: sample.body }) });
        expect([`${name} (B's, through A)`, crossed.status, crossed.body?.code]).toEqual([`${name} (B's, through A)`, 404, "NOT_FOUND"]);
      }
    }

    for (const [name, sample] of Object.entries(DEAL_ROUTES)) {
      const [method, path] = name.split(" ") as [string, string];
      const target = path
        .replace(":id", deal.body.id as string)
        .replace(":point", KEY_POINTS[0] as string)
        .replace(":requestId", SOME_ID)
        .replace(":offerId", SOME_ID);
      // A's owner, acting for A, on B's deal: no such deal.
      const crossed = await call(method, target, { user: a.owner, org: a.id, ...(sample.body === undefined ? {} : { body: sample.body }) });
      expect([name, crossed.status, crossed.body?.code]).toEqual([name, 404, "NOT_FOUND"]);
    }

    // Naming B in the header, as if acting for it: refused before anything is read. It is the same answer for any
    // organisation the person is not in, real or not, so it says nothing about B (ADR 0006, section 1).
    const asB = await call("GET", `/v1/deals/${deal.body.id as string}`, { user: a.owner, org: b.id });
    const asNobody = await call("GET", `/v1/deals/${deal.body.id as string}`, { user: a.owner, org: SOME_ID });
    expect([asB.status, asB.body?.code]).toEqual([403, "FORBIDDEN"]);
    expect(asNobody).toEqual(asB);

    // A's API key, with every scope, on every route that takes a key: B's organisation and B's things are not there.
    const aKey = await call("POST", `/v1/orgs/${a.id}/keys`, {
      user: a.owner,
      body: { name: "A's shop", scopes: ["deals.read", "deals.write", "links.read", "links.write", "statements.read", "webhooks.manage"] },
    });
    expect(aKey.status).toBe(201);
    const presented = aKey.body.key as string;
    const keyRoutes = routes.filter((route) => route.apiKey !== undefined && named(route) !== "POST /v1/deals").map(named);
    expect(keyRoutes.length).toBeGreaterThan(10);
    for (const name of keyRoutes) {
      const [method, path] = name.split(" ") as [string, string];
      const sample = ORG_ROUTES[name] ?? DEAL_ROUTES[name];
      expect(sample, name).toBeDefined();
      const body = sample?.body === undefined ? {} : { body: sample.body };
      const query = sample !== undefined && "query" in sample ? (sample.query as string | undefined) : undefined;
      const target = path.startsWith("/v1/orgs/:id")
        ? url(path, b.id, query)
        : path
            .replace(":id", deal.body.id as string)
            .replace(":point", KEY_POINTS[0] as string)
            .replace(":requestId", SOME_ID)
            .replace(":offerId", SOME_ID);
      const crossed = await call(method, target, { user: "", apiKey: presented, ...body });
      expect([`${name} (A's key)`, crossed.status, crossed.body?.code]).toEqual([`${name} (A's key)`, 404, "NOT_FOUND"]);
      if (path.startsWith("/v1/orgs/:id") && /:(linkId|inviteId|memberId|keyId|endpointId)/.test(path)) {
        const through = await call(method, url(path, a.id, query), { user: "", apiKey: presented, ...body });
        expect([`${name} (A's key, B's thing)`, through.status, through.body?.code]).toEqual([`${name} (A's key, B's thing)`, 404, "NOT_FOUND"]);
      }
    }

    // Nothing of B's changed.
    expect(await snapshot(b.id)).toEqual(before);
  });
});

/** Everything of an organisation's that a crossing request could have changed, read as the database's owner. */
async function snapshot(organisationId: string) {
  const read = async (sql: string) => (await db.owner.query(sql, [organisationId])).rows;
  return {
    members: await read("SELECT member_id, role FROM app.organisation_members WHERE organisation_id = $1 ORDER BY member_id"),
    invites: await read("SELECT id, role, used_at, revoked_at FROM app.organisation_invites WHERE organisation_id = $1 ORDER BY id"),
    links: await read("SELECT id, version, disabled_at FROM app.payment_links WHERE organisation_id = $1 ORDER BY id"),
    exports: await read("SELECT id FROM app.organisation_exports WHERE organisation_id = $1 ORDER BY id"),
    keys: await read("SELECT id, revoked_at FROM app.api_keys WHERE organisation_id = $1 ORDER BY id"),
    webhooks: await read("SELECT id, secret_sealed, disabled_at FROM app.webhook_endpoints WHERE organisation_id = $1 ORDER BY id"),
    deals: await read("SELECT id, state, terms_version, updated_at FROM app.deals WHERE organisation_id = $1 ORDER BY id"),
    events: await read("SELECT count(*)::int AS n FROM app.deal_events e JOIN app.deals d ON d.id = e.deal_id WHERE d.organisation_id = $1"),
    disputes: await read("SELECT count(*)::int AS n FROM app.disputes x JOIN app.deals d ON d.id = x.deal_id WHERE d.organisation_id = $1"),
  };
}
