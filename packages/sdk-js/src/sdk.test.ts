import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Escrow, EscrowError, ROUTES, verifyWebhook, WebhookVerificationError } from "./index.js";

/** The SDK on its own (R4 step 6): how it calls the API and checks webhooks. Against the real API: the API's own tests. */

const KEY = `esk_test_${"A".repeat(43)}`;
const ORG = "0193a8f0-0000-7000-8000-0000000000aa";

function recorder(answers: { status: number; body: unknown }[] = []) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const answer = answers.shift() ?? { status: 200, body: { ok: true } };
    const text = answer.body === null ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(text, { status: answer.status });
  }) as unknown as typeof globalThis.fetch;
  let n = 0;
  const client = new Escrow({
    apiKey: KEY,
    organisationId: ORG,
    baseUrl: "https://api.example.com/",
    fetch,
    idempotencyKey: () => {
      n += 1;
      return `key-${n}`;
    },
  });
  return { client, calls };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

describe("the client", () => {
  it("calls each route with the key, the organisation in its address, and an idempotency key on every POST", async () => {
    const { client, calls } = recorder();
    await client.deals.list({ view: "going", after: undefined });
    await client.deals.create({ counterpartyId: "buyer_1", terms: { item: "x" } });
    await client.deals.deliver("deal 1", { idempotencyKey: "mine" });
    await client.deals.confirmPoint("d2", "price", 1);
    await client.links.get("l1");
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", `https://api.example.com/v1/orgs/${ORG}/deals?view=going`],
      ["POST", "https://api.example.com/v1/deals"],
      ["POST", "https://api.example.com/v1/deals/deal%201/deliver"],
      ["POST", "https://api.example.com/v1/deals/d2/key-points/price/confirm"],
      ["GET", `https://api.example.com/v1/orgs/${ORG}/links/l1`],
    ]);
    expect(headersOf(calls[0]?.init ?? {})).toEqual({ authorization: `Bearer ${KEY}`, accept: "application/json" });
    expect(headersOf(calls[1]?.init ?? {})).toMatchObject({ "idempotency-key": "key-1", "content-type": "application/json" });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ side: "seller", counterpartyId: "buyer_1", terms: { item: "x" } });
    expect(headersOf(calls[2]?.init ?? {})["idempotency-key"]).toBe("mine");
    expect(calls[2]?.init.body).toBeUndefined();
    expect(calls.every((c) => c.init.redirect === "error")).toBe(true);
  });

  it("has a method for every route it names, each called as named", async () => {
    const { client, calls } = recorder(Array.from({ length: 30 }, () => ({ status: 200, body: {} })));
    const ids = { deal: "d", link: "l", endpoint: "e", delivery: "v" };
    const made = [
      ["deals.get", () => client.deals.get(ids.deal)],
      ["deals.list", () => client.deals.list()],
      ["deals.summary", () => client.deals.summary()],
      ["deals.create", () => client.deals.create({ counterpartyId: "b", terms: {} })],
      ["deals.confirmPoint", () => client.deals.confirmPoint(ids.deal, "item", 1)],
      ["deals.accept", () => client.deals.accept(ids.deal, 1)],
      ["deals.changeTerms", () => client.deals.changeTerms(ids.deal, {}, "why")],
      ["deals.cancel", () => client.deals.cancel(ids.deal)],
      ["deals.deliver", () => client.deals.deliver(ids.deal)],
      ["deals.handover", () => client.deals.handover(ids.deal, "123456")],
      ["links.list", () => client.links.list()],
      ["links.get", () => client.links.get(ids.link)],
      ["links.create", () => client.links.create({ terms: {} })],
      ["links.changeTerms", () => client.links.changeTerms(ids.link, {})],
      ["links.disable", () => client.links.disable(ids.link)],
      ["statements.get", () => client.statements.get({ from: "2026-01-01", to: "2026-01-31" })],
      ["statements.export", () => client.statements.export({ kind: "deals", from: "2026-01-01", to: "2026-01-31" })],
      ["statements.exports", () => client.statements.exports()],
      ["webhooks.list", () => client.webhooks.list()],
      ["webhooks.add", () => client.webhooks.add({ url: "https://hooks.example.com", events: ["deal.funded"] })],
      ["webhooks.get", () => client.webhooks.get(ids.endpoint)],
      ["webhooks.disable", () => client.webhooks.disable(ids.endpoint)],
      ["webhooks.deliveries", () => client.webhooks.deliveries(ids.endpoint)],
      ["webhooks.delivery", () => client.webhooks.delivery(ids.delivery)],
      ["webhooks.resend", () => client.webhooks.resend(ids.delivery)],
    ] as const;
    expect(made.map(([name]) => name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const [name, call] of made) {
      await call();
      const [method, template] = ROUTES[name];
      const path = template
        .replace(":id", template.startsWith("/v1/orgs") ? ORG : ids.deal)
        .replace(":point", "item")
        .replace(":linkId", ids.link)
        .replace(":endpointId", ids.endpoint)
        .replace(":deliveryId", ids.delivery);
      const last = calls.at(-1);
      expect([name, last?.init.method, new URL(last?.url ?? "").pathname]).toEqual([name, method, path]);
    }
  });

  it("gives a refusal as an EscrowError with the API's problem, and an empty answer as nothing", async () => {
    const { client } = recorder([
      { status: 403, body: { code: "FORBIDDEN", title: "Not allowed", status: 403 } },
      { status: 500, body: null },
      { status: 200, body: null },
    ]);
    const refused = await client.deals.get("d").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EscrowError);
    expect(refused).toMatchObject({ status: 403, code: "FORBIDDEN", message: "FORBIDDEN: Not allowed", details: { title: "Not allowed" } });
    expect(await client.deals.get("d").catch((error: EscrowError) => [error.code, error.message])).toEqual(["UNEXPECTED", "UNEXPECTED"]);
    expect(await client.deals.get("d")).toBeNull();
  });

  it("gives an answer that is not the API's as an EscrowError, and sends once more under the same key when nothing answered", async () => {
    const { client } = recorder([
      { status: 502, body: "<html>Bad gateway</html>" as unknown },
      { status: 200, body: "not json" as unknown },
    ]);
    const gateway = await client.deals.get("d").catch((error: unknown) => error);
    expect(gateway).toMatchObject({ name: "EscrowError", status: 502, code: "UNEXPECTED" });
    const unreadable = await client.deals.get("d").catch((error: unknown) => error);
    expect(unreadable).toMatchObject({ status: 502, code: "UNEXPECTED" });

    // The first try never reaches the API; the second, under the same idempotency key, does.
    const seen: { key: string | undefined }[] = [];
    let tries = 0;
    const flaky = (async (_url: string, init: RequestInit) => {
      tries += 1;
      seen.push({ key: (init.headers as Record<string, string>)["idempotency-key"] });
      if (tries === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ id: "deal-1" }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    const retrying = new Escrow({ apiKey: KEY, organisationId: ORG, fetch: flaky });
    expect(await retrying.deals.create({ counterpartyId: "b", terms: {} })).toEqual({ id: "deal-1" });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.key).toBe(seen[1]?.key);
    // Twice nothing: the caller is told.
    const down = new Escrow({ apiKey: KEY, organisationId: ORG, fetch: (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch });
    await expect(down.deals.get("d")).rejects.toThrow("fetch failed");
  });

  it("never lets an id be a dot segment, which would be read as another route", async () => {
    const { client, calls } = recorder();
    for (const id of ["", ".", ".."]) await expect(client.links.get(id)).rejects.toThrow(/is not an id/);
    await expect(client.deals.handover("..", "123456")).rejects.toThrow(/is not an id/);
    expect(calls).toHaveLength(0);
    await client.links.get("a/b");
    expect(calls[0]?.url).toBe(`https://api.example.com/v1/orgs/${ORG}/links/a%2Fb`);
  });

  it("takes only an escrow API key, and says which part of an address is missing", async () => {
    expect(() => new Escrow({ apiKey: "sk_live_x", organisationId: ORG })).toThrow(/not an escrow API key/);
    const { client } = recorder();
    await expect(client.call("links.get")).rejects.toThrow(/links.get needs linkId/);
    // The defaults: the sandbox's address, the platform's fetch, a fresh idempotency key.
    const plain = new Escrow({ apiKey: KEY, organisationId: ORG });
    expect(plain).toBeInstanceOf(Escrow);
  });
});

describe("a webhook from escrow", () => {
  const secret = ["whsec", Buffer.alloc(32, 9).toString("base64")].join("_");
  const body = '{"type":"deal.funded","timestamp":"2026-12-03T10:00:00.000Z","data":{"dealId":"d1","state":"ACTIVE"}}';
  const at = 1_796_292_000;
  const sign = (key: string, id: string, stamp: number, text: string) =>
    `v1,${createHmac("sha256", Buffer.from(key.slice(6), "base64"))
      .update(`${id}.${stamp}.${text}`)
      .digest("base64")}`;
  const headers = { "webhook-id": "msg_1", "webhook-timestamp": String(at), "webhook-signature": sign(secret, "msg_1", at, body) };

  it("is read when signed with the secret and recent, from plain headers, Fetch's, or Node's", () => {
    expect(verifyWebhook(secret, headers, body, { now: at * 1_000 })).toEqual({
      id: "msg_1",
      type: "deal.funded",
      timestamp: "2026-12-03T10:00:00.000Z",
      data: { dealId: "d1", state: "ACTIVE" },
    });
    expect(verifyWebhook(secret, new Headers(headers), body, { now: at * 1_000 }).id).toBe("msg_1");
    const node = { "webhook-id": ["msg_1"], "webhook-timestamp": [String(at)], "webhook-signature": [headers["webhook-signature"]] };
    expect(verifyWebhook(secret, node, body, { now: at * 1_000 }).type).toBe("deal.funded");
    // While a secret is rotated, one of two signatures matches.
    const other = ["whsec", Buffer.alloc(32, 1).toString("base64")].join("_");
    const both = { ...headers, "webhook-signature": `${sign(other, "msg_1", at, body)} ${headers["webhook-signature"]}` };
    expect(verifyWebhook(secret, both, body, { now: at * 1_000 }).id).toBe("msg_1");
  });

  it("is refused when changed, old, unsigned, or the secret is not one", () => {
    const refused = (fn: () => unknown) => {
      try {
        fn();
        return "accepted";
      } catch (error) {
        return error instanceof WebhookVerificationError ? error.message : "other";
      }
    };
    expect(refused(() => verifyWebhook(secret, headers, `${body} `, { now: at * 1_000 }))).toBe("signature does not match");
    expect(refused(() => verifyWebhook(secret, headers, body, { now: (at + 301) * 1_000 }))).toBe("message too old or too new");
    expect(refused(() => verifyWebhook(secret, headers, body, { now: (at + 600) * 1_000, toleranceSeconds: 900 }))).toBe("accepted");
    expect(refused(() => verifyWebhook(secret, { ...headers, "webhook-signature": "" }, body, { now: at * 1_000 }))).toBe("missing webhook headers");
    expect(refused(() => verifyWebhook(secret, { ...headers, "webhook-timestamp": "soon" }, body, { now: at * 1_000 }))).toBe("missing webhook headers");
    expect(refused(() => verifyWebhook(secret, {}, body))).toBe("missing webhook headers");
    expect(refused(() => verifyWebhook("not-a-secret", headers, body))).toBe("not a webhook secret");
    expect(refused(() => verifyWebhook(secret, { ...headers, "webhook-signature": "v1,short" }, body, { now: at * 1_000 }))).toBe("signature does not match");
  });
});
