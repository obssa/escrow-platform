import type { OrgRole } from "./business.js";

/**
 * The developer screens (R4 step 5; docs/adr/0007-developer-platform.md): an organisation's API keys and webhook
 * endpoints, and what was sent to each. The API decides; this only words, checks forms and hides what it would refuse.
 */

export const API_SCOPES = ["deals.read", "deals.write", "links.read", "links.write", "statements.read", "webhooks.manage"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const WEBHOOK_EVENTS = [
  "deal.agreed",
  "deal.funded",
  "deal.delivered",
  "deal.released",
  "deal.cancelled",
  "deal.disputed",
  "deal.dispute_decided",
  "payout.sent",
  "payout.paid",
  "refund.paid",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export type ApiKey = {
  readonly id: string;
  readonly name: string;
  readonly lastFour: string;
  readonly scopes: readonly ApiScope[];
  readonly madeBy: string;
  readonly madeAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /** Why staff switched it off, when they did; null otherwise. */
  readonly staffReason: "key_leaked" | "abuse" | "organisation_asked" | "other" | null;
};

export type Endpoint = {
  readonly id: string;
  readonly url: string;
  readonly events: readonly WebhookEvent[];
  readonly madeBy: string;
  readonly madeAt: number;
  readonly secretRotatedAt: number | null;
  readonly disabledAt: number | null;
  readonly disabledReason: "by_member" | "gone" | "by_staff" | null;
};

export type Delivery = {
  readonly id: string;
  readonly endpointId: string;
  readonly type: string;
  readonly dealId: string;
  readonly body: string;
  readonly madeAt: number;
  readonly state: "pending" | "delivered" | "failed";
  readonly attempts: number;
  readonly nextAt: number | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
};

export type Attempt = {
  readonly n: number;
  readonly at: number;
  readonly status: number | null;
  readonly durationMs: number;
  readonly error: string | null;
  readonly excerpt: string | null;
};

/** Who may manage keys and webhooks: the API's "keys.manage". */
export function mayManageKeys(role: OrgRole): boolean {
  return role === "owner" || role === "admin" || role === "developer";
}

/** What a member's role must allow for each scope (the API's SCOPE_NEEDS): a key never does more than its maker. */
export function scopesGivable(role: OrgRole): readonly ApiScope[] {
  const acts = role === "owner" || role === "admin";
  const reads = role === "owner" || role === "admin" || role === "finance";
  return API_SCOPES.filter((scope) => {
    if (scope === "deals.write" || scope === "links.write") return acts;
    if (scope === "statements.read") return reads;
    if (scope === "webhooks.manage") return mayManageKeys(role);
    return true;
  });
}

/** The scopes or events a form asked for, only known ones, each once. */
export function chosen<T extends string>(values: readonly unknown[], known: readonly T[]): readonly T[] {
  return known.filter((each) => values.includes(each));
}

export const ENTITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A page's place, as the API gives it. */
export const PAGE_AFTER = /^\d{1,15}\.[0-9a-f-]{36}$/;

/** A key as people tell keys apart: its name and its last four characters. */
export function keyLabel(key: Pick<ApiKey, "name" | "lastFour">): string {
  return `${key.name} (…${key.lastFour})`;
}

/** A delivery's body, laid out for reading; as it was if it is not JSON. */
export function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
