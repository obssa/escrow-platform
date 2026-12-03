/**
 * A client for the escrow API with an organisation's API key (docs/adr/0007-developer-platform.md, sections 2 and 4).
 * Every method is one route that takes a key, named with its scope in ROUTES: the API's own tests check the table
 * against its routes, so the two cannot drift apart. Each POST carries an idempotency key, made here unless given; a
 * request that never reached the API (no answer at all) is sent once more under the same key, so it does its work once.
 * Sending your own key for an order (say, its id) keeps that true across your own retries too. A refusal comes back as
 * an EscrowError with the API's problem details, whatever was in the way answered. Nothing beyond the platform's fetch
 * and crypto.
 */

export type Scope = "deals.read" | "deals.write" | "links.read" | "links.write" | "statements.read" | "webhooks.manage";

/** Each method: how it calls the API, and the scope its key needs. `:id` is always the client's organisation or deal. */
export const ROUTES = {
  "deals.get": ["GET", "/v1/deals/:id", "deals.read"],
  "deals.list": ["GET", "/v1/orgs/:id/deals", "deals.read"],
  "deals.summary": ["GET", "/v1/orgs/:id/summary", "deals.read"],
  "deals.create": ["POST", "/v1/deals", "deals.write"],
  "deals.confirmPoint": ["POST", "/v1/deals/:id/key-points/:point/confirm", "deals.write"],
  "deals.accept": ["POST", "/v1/deals/:id/accept", "deals.write"],
  "deals.changeTerms": ["POST", "/v1/deals/:id/terms", "deals.write"],
  "deals.cancel": ["POST", "/v1/deals/:id/cancel", "deals.write"],
  "deals.deliver": ["POST", "/v1/deals/:id/deliver", "deals.write"],
  "deals.handover": ["POST", "/v1/deals/:id/handover", "deals.write"],
  "links.list": ["GET", "/v1/orgs/:id/links", "links.read"],
  "links.get": ["GET", "/v1/orgs/:id/links/:linkId", "links.read"],
  "links.create": ["POST", "/v1/orgs/:id/links", "links.write"],
  "links.changeTerms": ["POST", "/v1/orgs/:id/links/:linkId/terms", "links.write"],
  "links.disable": ["POST", "/v1/orgs/:id/links/:linkId/disable", "links.write"],
  "statements.get": ["GET", "/v1/orgs/:id/statement", "statements.read"],
  "statements.export": ["POST", "/v1/orgs/:id/exports", "statements.read"],
  "statements.exports": ["GET", "/v1/orgs/:id/exports", "statements.read"],
  "webhooks.list": ["GET", "/v1/orgs/:id/webhooks", "webhooks.manage"],
  "webhooks.add": ["POST", "/v1/orgs/:id/webhooks", "webhooks.manage"],
  "webhooks.get": ["GET", "/v1/orgs/:id/webhooks/:endpointId", "webhooks.manage"],
  "webhooks.disable": ["POST", "/v1/orgs/:id/webhooks/:endpointId/disable", "webhooks.manage"],
  "webhooks.deliveries": ["GET", "/v1/orgs/:id/webhooks/:endpointId/deliveries", "webhooks.manage"],
  "webhooks.delivery": ["GET", "/v1/orgs/:id/webhook-deliveries/:deliveryId", "webhooks.manage"],
  "webhooks.resend": ["POST", "/v1/orgs/:id/webhook-deliveries/:deliveryId/resend", "webhooks.manage"],
} as const satisfies Record<string, readonly ["GET" | "POST", string, Scope]>;

export type RouteName = keyof typeof ROUTES;

/** Whole santim, as a string of digits, and the currency: never a floating-point number. */
export type Money = { readonly amount: string; readonly currency: "ETB" };
/** What the API answers: JSON, its shape as the OpenAPI document (`GET /v1/openapi.json`) describes it. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Page<T extends string> = { readonly [K in T]: readonly { readonly [key: string]: Json }[] } & { readonly next: string | null };

/** A refusal, as RFC 9457 problem details: `code` says which, the rest what the API added. */
export class EscrowError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: { readonly [key: string]: Json };
  constructor(status: number, body: { readonly [key: string]: Json } | null) {
    const code = typeof body?.["code"] === "string" ? body["code"] : "UNEXPECTED";
    super(typeof body?.["title"] === "string" ? `${code}: ${body["title"]}` : code);
    this.name = "EscrowError";
    this.status = status;
    this.code = code;
    this.details = body ?? {};
  }
}

export interface EscrowOptions {
  /** The organisation's API key, `esk_test_…`. Keep it on your server. */
  readonly apiKey: string;
  /** The organisation the key is for. */
  readonly organisationId: string;
  /** The API's address; the sandbox's by default. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Makes an idempotency key for a POST that was given none. */
  readonly idempotencyKey?: () => string;
}

type Options = { readonly idempotencyKey?: string };

/** The address without the slashes at its end, however many. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

export class Escrow {
  readonly #options: Required<Omit<EscrowOptions, "baseUrl">> & { readonly baseUrl: string };

  constructor(options: EscrowOptions) {
    if (!/^esk_(test|live)_[A-Za-z0-9_-]{43}$/.test(options.apiKey)) throw new Error("not an escrow API key");
    this.#options = {
      baseUrl: withoutTrailingSlashes(options.baseUrl ?? "http://127.0.0.1:8080"),
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      idempotencyKey: options.idempotencyKey ?? (() => globalThis.crypto.randomUUID()),
      apiKey: options.apiKey,
      organisationId: options.organisationId,
    };
  }

  /** Calls one route by its name. The methods below are this, with their arguments in place. */
  async call<T = { readonly [key: string]: Json }>(
    name: RouteName,
    params: Readonly<Record<string, string>> = {},
    input: { readonly body?: unknown; readonly query?: Readonly<Record<string, string | undefined>>; readonly idempotencyKey?: string } = {},
  ): Promise<T> {
    const [method, template] = ROUTES[name];
    const values: Record<string, string> = { id: this.#options.organisationId, ...params };
    const path = template.replace(/:([A-Za-z]+)/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`${name} needs ${key}`);
      // Never a dot segment: the address would be read as another route's.
      if (value === "" || value === "." || value === "..") throw new Error(`${name}: ${key} is not an id`);
      return encodeURIComponent(value);
    });
    const query = new URLSearchParams(Object.entries(input.query ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString();
    const headers: Record<string, string> = { authorization: `Bearer ${this.#options.apiKey}`, accept: "application/json" };
    if (method === "POST") headers["idempotency-key"] = input.idempotencyKey ?? this.#options.idempotencyKey();
    if (input.body !== undefined) headers["content-type"] = "application/json";
    const send = () =>
      this.#options.fetch(`${this.#options.baseUrl}${path}${query === "" ? "" : `?${query}`}`, {
        method,
        headers,
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        redirect: "error",
      });
    // No answer at all (the network, not the API): once more, under the same idempotency key.
    const response = await send().catch(() => send());
    const text = await response.text();
    let body: { readonly [key: string]: Json } | null = null;
    try {
      body = text === "" ? null : (JSON.parse(text) as { readonly [key: string]: Json });
    } catch {
      // Not the API's answer (a proxy's page, say): a refusal without details, or a success that cannot be read.
      throw new EscrowError(response.ok ? 502 : response.status, null);
    }
    if (!response.ok) throw new EscrowError(response.status, body);
    return body as T;
  }

  readonly deals = {
    get: (dealId: string) => this.call("deals.get", { id: dealId }),
    list: (query: { readonly view?: string | undefined; readonly after?: string | undefined } = {}) => this.call<Page<"deals">>("deals.list", {}, { query }),
    summary: () => this.call("deals.summary"),
    /** A deal the organisation sells; the buyer agrees in the web app. */
    create: (body: { readonly counterpartyId: string; readonly terms: Json }, options: Options = {}) =>
      this.call("deals.create", {}, { body: { side: "seller", ...body }, ...options }),
    confirmPoint: (dealId: string, point: string, version: number, options: Options = {}) =>
      this.call("deals.confirmPoint", { id: dealId, point }, { body: { version }, ...options }),
    accept: (dealId: string, version: number, options: Options = {}) => this.call("deals.accept", { id: dealId }, { body: { version }, ...options }),
    changeTerms: (dealId: string, terms: Json, reason: string, options: Options = {}) =>
      this.call("deals.changeTerms", { id: dealId }, { body: { terms, reason }, ...options }),
    cancel: (dealId: string, options: Options = {}) => this.call("deals.cancel", { id: dealId }, options),
    deliver: (dealId: string, options: Options = {}) => this.call("deals.deliver", { id: dealId }, options),
    /** The six-digit code the buyer shows at an in-person handover. */
    handover: (dealId: string, code: string, options: Options = {}) => this.call("deals.handover", { id: dealId }, { body: { code }, ...options }),
  };

  readonly links = {
    list: (query: { readonly after?: string | undefined } = {}) => this.call<Page<"links">>("links.list", {}, { query }),
    get: (linkId: string) => this.call("links.get", { linkId }),
    create: (body: { readonly terms: Json; readonly maxDeals?: number | null; readonly endsAt?: number | null }, options: Options = {}) =>
      this.call("links.create", {}, { body, ...options }),
    changeTerms: (linkId: string, terms: Json, options: Options = {}) => this.call("links.changeTerms", { linkId }, { body: { terms }, ...options }),
    disable: (linkId: string, options: Options = {}) => this.call("links.disable", { linkId }, options),
  };

  readonly statements = {
    get: (period: { readonly from: string; readonly to: string }) => this.call("statements.get", {}, { query: period }),
    export: (body: { readonly kind: "deals" | "movements"; readonly from: string; readonly to: string }, options: Options = {}) =>
      this.call("statements.export", {}, { body, ...options }),
    exports: () => this.call<readonly { readonly [key: string]: Json }[]>("statements.exports"),
  };

  readonly webhooks = {
    list: (query: { readonly after?: string | undefined } = {}) => this.call<Page<"endpoints">>("webhooks.list", {}, { query }),
    /** The secret is in the answer once: keep it, to verify each message (`verifyWebhook`). */
    add: (body: { readonly url: string; readonly events: readonly string[] }, options: Options = {}) => this.call("webhooks.add", {}, { body, ...options }),
    /** One address, never its secret. Its secret is rotated by a person, with the PIN: never with a key. */
    get: (endpointId: string) => this.call("webhooks.get", { endpointId }),
    disable: (endpointId: string, options: Options = {}) => this.call("webhooks.disable", { endpointId }, options),
    deliveries: (endpointId: string, query: { readonly after?: string | undefined } = {}) =>
      this.call<Page<"deliveries">>("webhooks.deliveries", { endpointId }, { query }),
    delivery: (deliveryId: string) => this.call("webhooks.delivery", { deliveryId }),
    resend: (deliveryId: string, options: Options = {}) => this.call("webhooks.resend", { deliveryId }, options),
  };
}
