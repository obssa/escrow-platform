import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Checking a webhook from escrow, as Standard Webhooks 1.0.0 says: the `webhook-signature` header holds one or more
 * `v1,<base64 HMAC-SHA256 of id.timestamp.body>`, keyed with the base64 part of your endpoint's `whsec_` secret; any one
 * of them may match (two while a secret is rotated). Check the body exactly as it arrived, before parsing it, and refuse
 * a message older or newer than the window: five minutes unless you say otherwise. Use `webhook-id` to drop repeats.
 */

export interface WebhookHeaders {
  readonly "webhook-id"?: string | null;
  readonly "webhook-timestamp"?: string | null;
  readonly "webhook-signature"?: string | null;
}

export type WebhookEvent = {
  readonly id: string;
  readonly type: string;
  readonly timestamp: string;
  readonly data: { readonly [key: string]: unknown };
};

export class WebhookVerificationError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WebhookVerificationError";
  }
}

/** The headers as Node, the Fetch API or a plain object gives them. */
function header(headers: WebhookHeaders | Headers | Readonly<Record<string, string | string[] | undefined>>, name: keyof WebhookHeaders): string {
  const value = typeof (headers as Headers).get === "function" ? (headers as Headers).get(name) : (headers as Record<string, unknown>)[name];
  return typeof value === "string" ? value : Array.isArray(value) && typeof value[0] === "string" ? value[0] : "";
}

/** The event, if the message is signed with `secret` and recent; otherwise a WebhookVerificationError. */
export function verifyWebhook(
  secret: string,
  headers: WebhookHeaders | Headers | Readonly<Record<string, string | string[] | undefined>>,
  rawBody: string,
  options: { readonly toleranceSeconds?: number; readonly now?: number } = {},
): WebhookEvent {
  const key = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1];
  if (key === undefined) throw new WebhookVerificationError("not a webhook secret");
  const id = header(headers, "webhook-id");
  const stamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (id === "" || !/^\d{1,12}$/.test(stamp) || signatures === "") throw new WebhookVerificationError("missing webhook headers");
  const now = Math.floor((options.now ?? Date.now()) / 1_000);
  if (Math.abs(now - Number(stamp)) > (options.toleranceSeconds ?? 300)) throw new WebhookVerificationError("message too old or too new");
  const expected = Buffer.from(`v1,${createHmac("sha256", Buffer.from(key, "base64")).update(`${id}.${stamp}.${rawBody}`).digest("base64")}`);
  const signed = signatures.split(" ").some((given) => {
    const candidate = Buffer.from(given);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
  if (!signed) throw new WebhookVerificationError("signature does not match");
  const event = JSON.parse(rawBody) as Omit<WebhookEvent, "id">;
  return { id, type: event.type, timestamp: event.timestamp, data: event.data };
}
