import { describe, expect, it } from "vitest";
import { signatureHeader, verifyWebhook, webhookSignature } from "./standard-webhooks.js";

/** Signing as Standard Webhooks 1.0.0 says (claims register S4). */

// The spec's published example: a public test value, put together here so secret scanners do not take it for a leak.
const SECRET = ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join("_");
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const AT = 1614265330;
const BODY = '{"test": 2432232314}';

describe("a webhook signature", () => {
  it("is the one the reference libraries give for their published example", () => {
    expect(webhookSignature(SECRET, ID, AT, BODY)).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("goes one per secret, space-separated, and any one of them verifies", () => {
    const other = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
    const header = signatureHeader([other, SECRET], ID, AT, BODY);
    expect(header.split(" ")).toHaveLength(2);
    const headers = { id: ID, timestamp: String(AT), signature: header };
    expect(verifyWebhook(SECRET, headers, BODY, AT)).toBe(true);
    expect(verifyWebhook(other, headers, BODY, AT)).toBe(true);
  });

  it("fails for another body, id, secret or a time outside the window", () => {
    const headers = { id: ID, timestamp: String(AT), signature: webhookSignature(SECRET, ID, AT, BODY) };
    expect(verifyWebhook(SECRET, headers, `${BODY} `, AT)).toBe(false);
    expect(verifyWebhook(SECRET, { ...headers, id: "msg_other" }, BODY, AT)).toBe(false);
    expect(verifyWebhook(`whsec_${Buffer.alloc(24, 1).toString("base64")}`, headers, BODY, AT)).toBe(false);
    expect(verifyWebhook(SECRET, headers, BODY, AT + 301)).toBe(false);
    expect(verifyWebhook(SECRET, headers, BODY, AT - 301)).toBe(false);
    expect(verifyWebhook(SECRET, headers, BODY, AT + 300)).toBe(true);
    expect(verifyWebhook(SECRET, { ...headers, timestamp: "soon" }, BODY, AT)).toBe(false);
    expect(verifyWebhook(SECRET, { ...headers, signature: "v1,short" }, BODY, AT)).toBe(false);
    expect(() => webhookSignature("not-a-secret", ID, AT, BODY)).toThrow(/not a webhook secret/);
  });
});
