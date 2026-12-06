import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CheckedAnswers, checkAnswers } from "../../test/answers.js";
import { createKit, terms } from "../../test/kit.js";
import { either, sessionAuthenticator } from "../accounts/authenticator.js";
import { allMigrations } from "../platform/migrations.js";
import { testAuthenticator } from "./auth.js";
import { buildServer, routes } from "./server.js";

/** An organisation's API key as a way in (R4 step 2; docs/adr/0007-developer-platform.md, sections 1 and 2). */

let db: TestDatabase;
let app: FastifyInstance;
/** Every success answer of a route the document describes, checked against it (R6 step 2). */
let answers: CheckedAnswers;
const kit = createKit(() => db);
const { context, key, person } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: either(testAuthenticator(), sessionAuthenticator(context())) });
  answers = checkAnswers(app);
});

afterAll(async () => {
  await app.close();
  await db.close();
});

async function call(method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown) {
  const all = { "idempotency-key": key(), ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const response = await app.inject({ method, url, headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  return { status: response.statusCode, body: response.body === "" ? null : JSON.parse(response.body) };
}

const as = (user: string) => ({ "x-test-user": user });
const withKey = (presented: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${presented}`, ...extra });

async function business(name: string) {
  const owner = person();
  const made = await call("POST", "/v1/orgs", as(owner), { name });
  kit.levels.set(made.body.id as string, "L2");
  return { owner, id: made.body.id as string };
}

async function keyFor(org: { owner: string; id: string }, scopes: string[], by = org.owner): Promise<{ presented: string; id: string }> {
  const made = await call("POST", `/v1/orgs/${org.id}/keys`, as(by), { name: "Shop", scopes });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { presented: made.body.key as string, id: made.body.view.id as string };
}

describe("an API key over HTTP", () => {
  it("reads its own organisation's deals with the scope for it, and nothing else", async () => {
    const shop = await business("Key Shop PLC");
    const other = await business("Other Key Shop PLC");
    const sold = await call(
      "POST",
      "/v1/deals",
      { ...as(shop.owner), "x-escrow-organisation": shop.id },
      { side: "seller", counterpartyId: person(), terms: terms() },
    );
    expect(sold.status).toBe(201);
    const dealId = sold.body.id as string;
    const reader = await keyFor(shop, ["deals.read"]);

    // Its organisation's deals, its dashboard and one of its deals.
    const listed = await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(reader.presented));
    expect(listed.status).toBe(200);
    expect(listed.body.deals.map((d: { id: string }) => d.id)).toEqual([dealId]);
    expect((await call("GET", `/v1/orgs/${shop.id}/summary`, withKey(reader.presented))).status).toBe(200);
    const deal = await call("GET", `/v1/deals/${dealId}`, withKey(reader.presented));
    expect([deal.status, deal.body.id]).toEqual([200, dealId]);
    // With its own organisation named in the header too; never another.
    expect((await call("GET", `/v1/deals/${dealId}`, withKey(reader.presented, { "x-escrow-organisation": shop.id }))).status).toBe(200);
    expect((await call("GET", `/v1/deals/${dealId}`, withKey(reader.presented, { "x-escrow-organisation": other.id }))).body.code).toBe("FORBIDDEN");

    // Another organisation's: not there. A route that takes no key: refused, whatever it is.
    expect((await call("GET", `/v1/orgs/${other.id}/deals`, withKey(reader.presented))).body.code).toBe("NOT_FOUND");
    for (const [method, url] of [
      ["GET", "/v1/orgs"],
      ["GET", `/v1/orgs/${shop.id}/keys`],
      ["POST", `/v1/orgs/${shop.id}/keys`],
      ["POST", `/v1/orgs/${shop.id}/invites`],
      ["POST", `/v1/deals/${dealId}/payments`],
      ["POST", `/v1/deals/${dealId}/accept-delivery`],
      ["POST", `/v1/deals/${dealId}/cancel-requests`],
    ] as const) {
      const refused = await call(method, url, withKey(reader.presented), method === "POST" ? { name: "x", scopes: ["deals.read"] } : undefined);
      expect([url, refused.status, refused.body.code]).toEqual([url, 403, "NOT_FOR_API_KEYS"]);
    }
  });

  it("is refused without the scope, once revoked, once its maker leaves, and when it is not a key at all", async () => {
    const shop = await business("Scoped Shop PLC");
    const linksOnly = await keyFor(shop, ["links.read"]);
    expect((await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(linksOnly.presented))).body.code).toBe("FORBIDDEN");

    const reader = await keyFor(shop, ["deals.read"]);
    expect((await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(reader.presented))).status).toBe(200);
    expect((await call("POST", `/v1/orgs/${shop.id}/keys/${reader.id}/revoke`, as(shop.owner))).status).toBe(200);
    const revoked = await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(reader.presented));
    expect([revoked.status, revoked.body.code]).toEqual([401, "UNAUTHENTICATED"]);
    for (const junk of ["esk_test_nothing", `esk_test_${"A".repeat(43)}`, `esk_live_${"A".repeat(43)}`]) {
      const answer = await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(junk));
      expect([junk, answer.status]).toEqual([junk, 401]);
    }

    // A developer's key reads; once the developer is removed, it reads nothing.
    const invited = await call("POST", `/v1/orgs/${shop.id}/invites`, as(shop.owner), { role: "developer" });
    const developer = person();
    expect((await call("POST", "/v1/orgs/join", as(developer), { invite: invited.body.invite })).status).toBe(200);
    const theirs = await keyFor(shop, ["deals.read"], developer);
    expect((await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(theirs.presented))).status).toBe(200);
    expect((await call("POST", `/v1/orgs/${shop.id}/members/${developer}/remove`, as(shop.owner))).status).toBe(200);
    // Removed, their keys are revoked with them: they still hold them, and joining again must not bring them back.
    const gone = await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(theirs.presented));
    expect([gone.status, gone.body.code]).toEqual([401, "UNAUTHENTICATED"]);
    const again = await call("POST", `/v1/orgs/${shop.id}/invites`, as(shop.owner), { role: "developer" });
    expect((await call("POST", "/v1/orgs/join", as(developer), { invite: again.body.invite })).status).toBe(200);
    expect((await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(theirs.presented))).status).toBe(401);
  });

  it("is switched off with every other key of its organisation by staff in an incident, with a reason, and only there", async () => {
    const shop = await business("Leaky Shop PLC");
    const other = await business("Bystander PLC");
    const first = await keyFor(shop, ["deals.read"]);
    const second = await keyFor(shop, ["links.read", "webhooks.manage"]);
    const theirs = await keyFor(other, ["deals.read"]);
    // An address registered with a key that leaked could be the attacker's; one a member registered is theirs.
    const hook = (by: Record<string, string>, url: string) => call("POST", `/v1/orgs/${shop.id}/webhooks`, by, { url, events: ["deal.funded"] });
    const byKey = await hook(withKey(second.presented), "https://hooks.example.com/maybe-theirs");
    const byMember = await hook(as(shop.owner), "https://hooks.example.com/ours");
    expect([byKey.status, byMember.status]).toEqual([201, 201]);
    const off = (staff: string, body: unknown, org = shop.id, k = key()) =>
      call("POST", `/v1/staff/orgs/${org}/keys/revoke-all`, { "x-test-staff": staff, "idempotency-key": k }, body);

    expect((await off("staff_1:finance", { reason: "key_leaked" })).status).toBe(403);
    expect((await off("staff_2:compliance", { reason: "because" })).status).toBe(400);
    expect((await off("staff_2:compliance", { reason: "key_leaked" }, "00000000-0000-7000-8000-000000000000")).body.code).toBe("NOT_FOUND");
    expect((await off("staff_2:compliance", { reason: "key_leaked" }, "not-an-id")).body.code).toBe("NOT_FOUND");

    const once = key();
    const done = await off("staff_2:compliance", { reason: "key_leaked" }, shop.id, once);
    expect([done.status, done.body]).toEqual([200, { organisationId: shop.id, revoked: [first.id, second.id].sort(), endpointsOff: [byKey.body.endpoint.id] }]);
    const endpoints = (await call("GET", `/v1/orgs/${shop.id}/webhooks`, as(shop.owner))).body.endpoints as { id: string; disabledReason: string | null }[];
    expect(Object.fromEntries(endpoints.map((each) => [each.id, each.disabledReason]))).toEqual({
      [byKey.body.endpoint.id]: "by_staff",
      [byMember.body.endpoint.id]: null,
    });
    // Asked again with the same key: the same answer, recorded once.
    expect((await off("staff_2:compliance", { reason: "key_leaked" }, shop.id, once)).body.revoked).toHaveLength(2);
    for (const gone of [first, second]) expect((await call("GET", `/v1/orgs/${shop.id}/deals`, withKey(gone.presented))).status).toBe(401);
    // Another organisation's key is untouched.
    expect((await call("GET", `/v1/orgs/${other.id}/deals`, withKey(theirs.presented))).status).toBe(200);
    // The organisation's history says who and why; its members see the keys as revoked by staff.
    const told = await db.owner.query(
      "SELECT by_id, key_id::text, reason FROM app.organisation_events WHERE organisation_id = $1 AND event = 'key_revoked' ORDER BY key_id",
      [shop.id],
    );
    expect(told.rows).toEqual([first.id, second.id].sort().map((id) => ({ by_id: "staff:staff_2", key_id: id, reason: "key_leaked" })));
    const listed = (await call("GET", `/v1/orgs/${shop.id}/keys`, as(shop.owner))).body.keys as { id: string; staffReason: string | null }[];
    expect(listed.map((each) => each.staffReason)).toEqual(["key_leaked", "key_leaked"]);
    // The members can make a new key; switching off again takes only what is left.
    const fresh = await keyFor(shop, ["deals.read"]);
    expect((await off("staff_3:administrator", { reason: "abuse" })).body.revoked).toEqual([fresh.id]);
    // A key a member revoked shows no staff reason.
    const mine = await keyFor(shop, ["deals.read"]);
    expect((await call("POST", `/v1/orgs/${shop.id}/keys/${mine.id}/revoke`, as(shop.owner))).status).toBe(200);
    const afterwards = (await call("GET", `/v1/orgs/${shop.id}/keys`, as(shop.owner))).body.keys as { id: string; staffReason: string | null }[];
    expect(afterwards.find((each) => each.id === mine.id)?.staffReason).toBeNull();
    expect((await off("staff_3:administrator", { reason: "abuse" })).body.revoked).toEqual([]);
  });

  it("never reaches its maker's own deals, only the organisation's (review of #141)", async () => {
    const shop = await business("Own Deals PLC");
    const reader = await keyFor(shop, ["deals.read", "deals.write"]);
    // The owner buys something for themselves, as a person.
    const personal = await call("POST", "/v1/deals", as(shop.owner), { side: "buyer", counterpartyId: person(), terms: terms() });
    expect(personal.status).toBe(201);
    expect((await call("GET", `/v1/deals/${personal.body.id as string}`, as(shop.owner))).status).toBe(200);
    for (const [method, path] of [
      ["GET", ""],
      ["POST", "/cancel"],
    ] as const) {
      const seen = await call(method, `/v1/deals/${personal.body.id as string}${path}`, withKey(reader.presented));
      expect([path, seen.status, seen.body.code]).toEqual([path, 404, "NOT_FOUND"]);
    }
  });

  it("does the organisation's work with the scopes for it: makes and agrees a deal, makes a link, exports a statement", async () => {
    const shop = await business("Working Key PLC");
    const worker = await keyFor(shop, ["deals.read", "deals.write", "links.write", "statements.read"]);
    const buyer = person();
    const made = await call("POST", "/v1/deals", withKey(worker.presented), { side: "seller", counterpartyId: buyer, terms: terms() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const dealId = made.body.id as string;
    // The organisation is the seller; the key's maker is who acted for it.
    const party = (await db.owner.query("SELECT seller_id, organisation_id FROM app.deals WHERE id = $1", [dealId])).rows[0];
    expect(party).toEqual({ seller_id: shop.id, organisation_id: shop.id });
    // The same request again, with the same idempotency key: the same deal, nothing new. Another under that key: refused.
    const send = (body: unknown, headers: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/v1/deals",
        headers: { ...headers, "idempotency-key": "same-key-twice", "content-type": "application/json" },
        payload: JSON.stringify(body),
      });
    const asked = { side: "seller", counterpartyId: person(), terms: terms() };
    const first = await send(asked, withKey(worker.presented));
    const repeat = await send(asked, withKey(worker.presented));
    expect(first.statusCode).toBe(201);
    expect(JSON.parse(repeat.body).id).toBe(JSON.parse(first.body).id);
    expect((await send({ ...asked, counterpartyId: person() }, withKey(worker.presented))).statusCode).toBe(409);
    // The maker's own key space, acting for the same organisation, is apart from the key's: the same idempotency key and
    // the same request make a new deal, not the key's again (review of #142).
    const theirs = await send(asked, { ...as(shop.owner), "x-escrow-organisation": shop.id });
    expect(theirs.statusCode).toBe(201);
    expect(JSON.parse(theirs.body).id).not.toBe(JSON.parse(first.body).id);

    const { delivery: _delivery, ...rest } = terms();
    const link = await call("POST", `/v1/orgs/${shop.id}/links`, withKey(worker.presented), { terms: { ...rest, delivery: { method: "shipped", hours: 48 } } });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const exported = await call("POST", `/v1/orgs/${shop.id}/exports`, withKey(worker.presented), { kind: "deals", from: "2026-01-01", to: "2026-12-31" });
    expect(exported.status, JSON.stringify(exported.body)).toBe(200);
    // The records of what it did name the key, beside its maker; what the maker did themselves names no key (review of
    // #141).
    const one = async (sql: string, values: unknown[]) => (await db.owner.query(sql, values)).rows;
    expect(await one("SELECT member_id, api_key_id FROM app.organisation_exports WHERE organisation_id = $1", [shop.id])).toEqual([
      { member_id: shop.owner, api_key_id: worker.id },
    ]);
    expect(await one("SELECT DISTINCT api_key_id FROM app.deal_events WHERE deal_id = $1", [dealId])).toEqual([{ api_key_id: worker.id }]);
    expect(await one("SELECT DISTINCT user_id, api_key_id FROM app.agreement_evidence WHERE deal_id = $1 AND side = 'seller'", [dealId])).toEqual([
      { user_id: shop.owner, api_key_id: worker.id },
    ]);
    expect(await one("SELECT api_key_id FROM app.payment_links WHERE id = $1", [link.body.id])).toEqual([{ api_key_id: worker.id }]);
    expect(await one("SELECT api_key_id FROM app.payment_link_versions WHERE link_id = $1", [link.body.id])).toEqual([{ api_key_id: worker.id }]);
    expect(await one("SELECT DISTINCT api_key_id FROM app.deal_events WHERE deal_id = $1", [JSON.parse(theirs.body).id])).toEqual([{ api_key_id: null }]);
  });

  it("registers the organisation's webhook endpoints with the scope for it, named as the key's", async () => {
    const shop = await business("Hooks Key PLC");
    const hooks = await keyFor(shop, ["webhooks.manage"]);
    const made = await call("POST", `/v1/orgs/${shop.id}/webhooks`, withKey(hooks.presented), {
      url: "https://hooks.example.com/escrow",
      events: ["deal.funded"],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.secret).toMatch(/^whsec_/);
    const row = (await db.owner.query("SELECT made_by, api_key_id FROM app.webhook_endpoints WHERE id = $1", [made.body.endpoint.id])).rows[0];
    expect(row).toEqual({ made_by: shop.owner, api_key_id: hooks.id });
    expect((await call("GET", `/v1/orgs/${shop.id}/webhooks`, withKey(hooks.presented))).body.endpoints).toHaveLength(1);
    // Without the scope, refused.
    const reader = await keyFor(shop, ["deals.read"]);
    expect((await call("GET", `/v1/orgs/${shop.id}/webhooks`, withKey(reader.presented))).body.code).toBe("FORBIDDEN");
  });

  it("is named on the routes that take one, each with a scope, and only on routes for a person", () => {
    const taking = routes.filter((route) => route.apiKey !== undefined);
    expect(taking.map((route) => `${route.method} ${route.path} ${route.apiKey}`).sort()).toEqual(
      [
        "GET /v1/deals/:id deals.read",
        "GET /v1/orgs/:id/deals deals.read",
        "GET /v1/orgs/:id/summary deals.read",
        "POST /v1/deals deals.write",
        "POST /v1/deals/:id/key-points/:point/confirm deals.write",
        "POST /v1/deals/:id/accept deals.write",
        "POST /v1/deals/:id/terms deals.write",
        "POST /v1/deals/:id/cancel deals.write",
        "POST /v1/deals/:id/deliver deals.write",
        "POST /v1/deals/:id/handover deals.write",
        "GET /v1/orgs/:id/links links.read",
        "GET /v1/orgs/:id/links/:linkId links.read",
        "POST /v1/orgs/:id/links links.write",
        "POST /v1/orgs/:id/links/:linkId/terms links.write",
        "POST /v1/orgs/:id/links/:linkId/disable links.write",
        "GET /v1/orgs/:id/statement statements.read",
        "POST /v1/orgs/:id/exports statements.read",
        "GET /v1/orgs/:id/exports statements.read",
        "POST /v1/orgs/:id/webhooks webhooks.manage",
        "GET /v1/orgs/:id/webhooks webhooks.manage",
        "GET /v1/orgs/:id/webhooks/:endpointId webhooks.manage",
        "POST /v1/orgs/:id/webhooks/:endpointId/disable webhooks.manage",
        "GET /v1/orgs/:id/webhooks/:endpointId/deliveries webhooks.manage",
        "GET /v1/orgs/:id/webhook-deliveries/:deliveryId webhooks.manage",
        "POST /v1/orgs/:id/webhook-deliveries/:deliveryId/resend webhooks.manage",
      ].sort(),
    );
    // Never what only a person may do: pay, accept as the buyer, answer a request to cancel or an offer, or change the
    // organisation's members, keys or payout account.
    for (const route of taking)
      expect(route.stepUp === undefined || route.path.startsWith("/v1/orgs/:id/links") || route.path.startsWith("/v1/orgs/:id/webhooks"), route.path).toBe(
        true,
      );
    for (const route of taking) expect(route.access).toBe("user");
  });
});

describe("what the API answered here", () => {
  it("is what its document says, field for field (R6 step 2)", () => {
    expect(answers.wrong).toEqual([]);
    expect(answers.seen.size).toBeGreaterThan(0);
  });
});
