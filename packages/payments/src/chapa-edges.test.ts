import { money, unwrap } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { ChapaProvider } from "./chapa.js";
import { confirmTransfer } from "./confirm.js";
import { sign } from "./signature.js";

/** Chapa: answers the adapter cannot be sure of are "ask again", never a guess (docs/claims-register.md, C1-C12). */

const KEY = "CHASECK_TEST-abcdefghijklmnop";
const birr = (santim: bigint) => unwrap(money(santim));
const destination = { kind: "bank" as const, institution: "65", accountNumber: "1000", accountName: "A" };

function chapa(answers: readonly (readonly [number, unknown])[], options: Partial<ConstructorParameters<typeof ChapaProvider>[0]> = {}) {
  const seen: unknown[] = [];
  let next = 0;
  const fake = (async (_url: string | URL, init?: RequestInit) => {
    seen.push(init?.body === undefined ? null : JSON.parse(String(init.body)));
    const answer = answers[next++];
    if (answer === undefined) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  }) as typeof fetch;
  return { provider: new ChapaProvider({ secretKey: KEY, fetch: fake, ...options }), seen };
}

const raw = (status: number, body: string) =>
  new ChapaProvider({ secretKey: KEY, fetch: (async () => new Response(body, { status })) as typeof fetch, refundIdOf: () => Promise.resolve("r") });

const UNAVAILABLE = { ok: false, error: { code: "UNAVAILABLE" } };

describe("answers the adapter cannot be sure of", () => {
  it("an unreadable body, or one that is not an object, is unavailable on every call", async () => {
    for (const body of ["not json", "[1,2]", "null", ""]) {
      const provider = raw(200, body);
      expect(await provider.createCollection({ reference: "r", amount: birr(1n), description: "", expiresAt: 1 })).toEqual(UNAVAILABLE);
      expect(await provider.verifyCollection("r")).toEqual(UNAVAILABLE);
      expect(await provider.createTransfer({ reference: "r", amount: birr(1n), destination })).toEqual(UNAVAILABLE);
      expect(await provider.verifyTransfer("r")).toEqual(UNAVAILABLE);
      expect(await provider.createRefund({ reference: "r", collectionReference: "c", amount: birr(1n) })).toEqual(UNAVAILABLE);
      expect(await provider.verifyRefund("r")).toEqual(UNAVAILABLE);
      expect(await provider.getBalance()).toEqual(UNAVAILABLE);
    }
    expect(await raw(200, "{}").fetchSettlementReport("2026-12-01")).toEqual(UNAVAILABLE);
  });

  it("names every status word it knows, and no other", async () => {
    const collection = async (status: unknown) => {
      const { provider } = chapa([[200, { status: "success", data: { mode: "test", currency: "ETB", tx_ref: "r", status, amount: 1, charge: null } }]]);
      const found = await provider.verifyCollection("r");
      return found.ok ? found.value.state : found.error.code;
    };
    expect(await collection("success")).toBe("succeeded");
    for (const s of ["failed", "cancelled", "failed/cancelled", "reversed"]) expect(await collection(s)).toBe("failed");
    for (const s of ["refunded", 7, undefined]) expect(await collection(s)).toBe("UNAVAILABLE");

    const transfer = async (data: Record<string, unknown>) => {
      const { provider } = chapa([[200, { status: "success", data: { reference: "p", amount: "1", ...data } }]]);
      const found = await provider.verifyTransfer("p");
      return found.ok ? found.value.state : found.error.code;
    };
    for (const s of ["success", "refunded"]) expect(await transfer({ status: s })).toBe("succeeded");
    for (const s of ["pending", "queued", "initiated", "processing"]) expect(await transfer({ status: s })).toBe("pending");
    for (const s of ["failed", "cancelled", "reversed"]) expect(await transfer({ status: s })).toBe("failed");
    expect(await transfer({ status: "failed", failure_reason: "account closed" })).toBe("failed");
    for (const data of [
      { status: "odd" },
      { status: 1 },
      { status: "success", amount: "x" },
      { status: "success", charge: "x" },
      { status: "success", currency: "USD" },
    ]) {
      expect(await transfer(data)).toBe("UNAVAILABLE");
    }
  });

  it("reads refusals and missing answers for what they are", async () => {
    const { provider } = chapa([
      [404, { message: "Transfer not found", status: "failed" }],
      [401, { message: "Invalid API Key", status: "failed" }],
      [403, { message: "Forbidden", status: "failed" }],
      [302, { message: "Moved" }],
      [400, { message: "Invalid currency", status: "failed" }],
      [200, { status: "failed", data: null }],
      [200, { status: "failed", data: null }],
      [400, { message: "no", status: "failed" }],
      [200, { status: "success", data: { amount: "1", currency: "ETB", status: "success", mode: "test", tx_ref: "r", charge: "x" } }],
      [200, { status: "success", data: { amount: "99999999999999", currency: "ETB", status: "success", mode: "test", tx_ref: "r" } }],
      [200, { status: "success", data: { currency: "ETB", available_balance: 5 } }],
      [401, { status: "failed" }],
    ]);
    expect(await provider.verifyTransfer("p")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await provider.verifyTransfer("p")).toEqual({ ok: false, error: { code: "REJECTED", reason: "CHAPA_401" } });
    expect(await provider.createTransfer({ reference: "p", amount: birr(1n), destination })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "CHAPA_403" },
    });
    expect(await provider.createTransfer({ reference: "p", amount: birr(1n), destination })).toEqual(UNAVAILABLE);
    expect(await provider.createRefund({ reference: "r", collectionReference: "c", amount: birr(1n) })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "CHAPA_400" },
    });
    expect(await provider.verifyCollection("r")).toEqual(UNAVAILABLE);
    expect(await provider.createRefund({ reference: "r", collectionReference: "c", amount: birr(1n) })).toEqual(UNAVAILABLE);
    expect(await provider.verifyCollection("r")).toEqual({ ok: false, error: { code: "REJECTED", reason: "CHAPA_400" } });
    expect(await provider.verifyCollection("r")).toEqual(UNAVAILABLE);
    expect(await provider.verifyCollection("r")).toEqual(UNAVAILABLE);
    expect(await provider.getBalance()).toEqual({ ok: true, value: { available: birr(500n) } });
    expect(await provider.getBalance()).toEqual(UNAVAILABLE);
  });

  it("asks nothing about a refund without Chapa's id, and passes on whose refund Chapa says it is", async () => {
    const none = new ChapaProvider({ secretKey: KEY, fetch: (() => Promise.reject(new Error("no"))) as typeof fetch });
    expect(await none.verifyRefund("rf")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    const { provider } = chapa(
      [
        [404, { message: "Refund not found" }],
        [200, { status: "success", data: { amount: 1, merchant_reference: "rf-9", status: "refunded" } }],
      ],
      { refundIdOf: () => Promise.resolve("MERC-1") },
    );
    expect(await provider.verifyRefund("rf")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await confirmTransfer(provider, "refund", { reference: "rf", amount: birr(100n) })).toEqual({ outcome: "mismatch", reason: "REFERENCE" });
  });

  it("refuses callbacks it cannot read, though signed", () => {
    const { provider } = chapa([], { webhookSecret: "s" });
    const bodies = [
      "not json",
      "null",
      JSON.stringify({ event: "charge.success" }),
      JSON.stringify({ event: "payout.success" }),
      JSON.stringify({ event: "other", tx_ref: "r" }),
      JSON.stringify({ tx_ref: "r" }),
    ];
    for (const body of bodies) {
      const bytes = new TextEncoder().encode(body);
      expect(provider.parseCallback(bytes, { "x-chapa-signature": sign("s", bytes) }), body).toEqual({ ok: false, error: { code: "MALFORMED" } });
    }
  });

  it("sends the callback address, and a plain description when the given one has nothing plain in it", async () => {
    const { provider, seen } = chapa([[200, { status: "success", data: { checkout_url: "https://checkout.chapa.co/x" } }]], {
      callbackUrl: "https://example.test/cb",
    });
    unwrap(await provider.createCollection({ reference: "r", amount: birr(1n), description: "!!!", expiresAt: 1 }));
    expect(seen[0]).toMatchObject({ callback_url: "https://example.test/cb", customization: { description: "Escrow payment" } });
  });
});
