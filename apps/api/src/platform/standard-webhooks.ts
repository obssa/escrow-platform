import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signing as Standard Webhooks 1.0.0 says (claims register S4): `v1,` and the base64 HMAC-SHA256 of
 * `<message id>.<timestamp>.<body>`, keyed with the base64 part of a `whsec_` secret. Several signatures go in one
 * header, space-separated, so a receiver keeps working while a secret is rotated. The body is signed exactly as sent.
 */

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

function keyOf(secret: string): Buffer {
  const base64 = SECRET.exec(secret)?.[1];
  if (base64 === undefined) throw new Error("not a webhook secret");
  return Buffer.from(base64, "base64");
}

export function webhookSignature(secret: string, messageId: string, timestamp: number, body: string): string {
  return `v1,${createHmac("sha256", keyOf(secret)).update(`${messageId}.${timestamp}.${body}`).digest("base64")}`;
}

/** The `webhook-signature` header: one signature per secret, space-separated. */
export function signatureHeader(secrets: readonly string[], messageId: string, timestamp: number, body: string): string {
  return secrets.map((secret) => webhookSignature(secret, messageId, timestamp, body)).join(" ");
}

/**
 * Whether a message is signed with this secret and recent: the receiver's side, for tests and the SDK. The spec leaves
 * the window to the receiver; five minutes either way unless told otherwise.
 */
export function verifyWebhook(
  secret: string,
  headers: { readonly id: string; readonly timestamp: string; readonly signature: string },
  body: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): boolean {
  if (!/^\d{1,12}$/.test(headers.timestamp)) return false;
  const timestamp = Number(headers.timestamp);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(webhookSignature(secret, headers.id, timestamp, body));
  return headers.signature.split(" ").some((given) => {
    const candidate = Buffer.from(given);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
}
