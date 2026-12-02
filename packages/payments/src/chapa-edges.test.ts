import { money, unwrap } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { ChapaProvider, chargeOf } from "./chapa.js";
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
    // A failed answer about another reference fails nothing of ours (review of #121).
    const { provider: other } = chapa([[200, { status: "success", data: { mode: "test", currency: "ETB", tx_ref: "q", status: "failed", amount: 1 } }]]);
    expect(await other.verifyCollection("r")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });

    const refund = async (status: unknown) => {
      const { provider } = chapa([[200, { status: "success", data: { amount: 1, currency: "ETB", status } }]], { refundIdOf: () => Promise.resolve("MERC-1") });
      const found = await provider.verifyRefund("rf");
      return found.ok ? found.value.state : found.error.code;
    };
    expect(await refund("refunded")).toBe("succeeded");
    for (const s of ["initiated", "processing", "pending"]) expect(await refund(s)).toBe("pending");
    for (const s of ["reversed", "failed"]) expect(await refund(s)).toBe("failed");
    // A payout's word on a refund is unknown.
    for (const s of ["success", "queued", "odd"]) expect(await refund(s)).toBe("UNAVAILABLE");

    const transfer = async (data: Record<string, unknown>) => {
      const { provider } = chapa([[200, { status: "success", data: { reference: "p", amount: "1", currency: "ETB", ...data } }]]);
      const found = await provider.verifyTransfer("p");
      return found.ok ? found.value.state : found.error.code;
    };
    expect(await transfer({ status: "success" })).toBe("succeeded");
    // A refund's word on a payout is not a payout's success: money come back is not money paid out (review of #121).
    expect(await transfer({ status: "refunded" })).toBe("UNAVAILABLE");
    for (const s of ["pending", "queued", "initiated", "processing"]) expect(await transfer({ status: s })).toBe("pending");
    for (const s of ["failed", "cancelled", "reversed"]) expect(await transfer({ status: s })).toBe("failed");
    expect(await transfer({ status: "failed", failure_reason: "account closed" })).toBe("failed");
    for (const data of [
      { status: "odd" },
      { status: 1 },
      { status: "success", amount: "x" },
      { status: "success", charge: "x" },
      { status: "success", currency: "USD" },
      // The currency must be named; a mode, if named, must be test (review of #121).
      { status: "success", currency: undefined },
      { status: "success", mode: "live" },
      // A state about another reference is not ours to act on.
      { status: "failed", reference: "q" },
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
    // Chapa's words for an unknown transfer are not documented: unknown until the probe shows them (review of #123).
    expect(await provider.verifyTransfer("p")).toEqual(UNAVAILABLE);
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
    // Without Chapa's id its answer to our request was lost: the refund may have been made, so it is unknown (review of #121).
    expect(await none.verifyRefund("rf")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    const { provider } = chapa(
      [
        [404, { message: "Refund not found" }],
        [200, { status: "success", data: { amount: 1, currency: "ETB", merchant_reference: "rf-9", status: "refunded" } }],
      ],
      { refundIdOf: () => Promise.resolve("MERC-1") },
    );
    // Chapa gave that id for our refund: "not found" about it contradicts that and is unknown (review of #123).
    expect(await provider.verifyRefund("rf")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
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

describe("answers read after the fifty-ninth review (of #121)", () => {
  it("takes a 404 as 'no such thing' only in Chapa's documented words, for a payment; anything else is unknown", async () => {
    const asked = async (answer: readonly [number, unknown], ask: (provider: ChapaProvider) => Promise<{ ok: boolean; error?: unknown }>) => {
      const { provider } = chapa([answer], { refundIdOf: () => Promise.resolve("MERC-1") });
      const found = await ask(provider);
      return found.ok ? "ok" : found.error;
    };
    const collection = (p: ChapaProvider) => p.verifyCollection("r");
    for (const message of ["Transaction not found", "Invalid transaction or Transaction not found"])
      expect(await asked([404, { message, status: "failed" }], collection)).toEqual({ code: "NOT_FOUND" });
    for (const ask of [(p: ChapaProvider) => p.verifyTransfer("p"), (p: ChapaProvider) => p.verifyRefund("rf"), collection]) {
      // A proxy's or framework's page ("Not Found"), a changed route, an empty or cut-off body, words not Chapa's: unknown.
      for (const body of [
        null,
        "<html>Not Found</html>",
        { message: "Route missing" },
        { message: "Not Found" },
        { message: "Not Found", statusCode: 404 },
        { message: "Transaction not found" },
      ])
        expect(await asked([404, body], ask)).toEqual({ code: "UNAVAILABLE" });
    }
    // A transfer or a refund is never "not found" until Chapa's words for it are known.
    for (const ask of [(p: ChapaProvider) => p.verifyTransfer("p"), (p: ChapaProvider) => p.verifyRefund("rf")])
      expect(await asked([404, { message: "Transaction not found", status: "failed" }], ask)).toEqual({ code: "UNAVAILABLE" });
  });

  it("reads a charge with more decimals rounded up to the santim, and never a malformed one", async () => {
    expect([chargeOf("3.7035"), chargeOf(3.7), chargeOf("3.70000"), chargeOf(null), chargeOf(undefined)]).toEqual([371n, 370n, 370n, 0n, 0n]);
    // Worked out in floating point: many decimals, still read, rounded up (review of #123).
    expect([chargeOf(10.01 * 0.03), chargeOf("0.300000000000000000000001")]).toEqual([31n, 31n]);
    for (const bad of ["1,000.00", "-1", "1e3", "x", Number.NaN]) expect(chargeOf(bad)).toBeNull();
    const { provider } = chapa([
      [200, { status: "success", data: { mode: "test", currency: "ETB", tx_ref: "r", status: "success", amount: "123.45", charge: "3.7035" } }],
    ]);
    expect(await provider.verifyCollection("r")).toMatchObject({ ok: true, value: { paid: birr(12_345n), charge: birr(371n) } });
  });

  it("takes a checkout address only on Chapa's checkout host", async () => {
    const started = async (address: string) => {
      const { provider } = chapa([[200, { status: "success", data: { checkout_url: address } }]]);
      return (await provider.createCollection({ reference: "r", amount: birr(100n), description: "x", expiresAt: 0 })).ok;
    };
    expect(await started("https://checkout.chapa.co/checkout/payment/abc")).toBe(true);
    for (const address of ["https://evil.example/checkout", "https://checkout.chapa.co.evil.example/x", "http://checkout.chapa.co/x", "not a url"])
      expect(await started(address)).toBe(false);
  });

  it("sends no transfer to a bank code with a leading zero, which a number would lose", async () => {
    const { provider, seen } = chapa([]);
    const made = await provider.createTransfer({
      reference: "p",
      amount: birr(100n),
      destination: { kind: "wallet", institution: "0855", accountNumber: "0900123456", accountName: "x" },
    });
    expect(made).toEqual({ ok: false, error: { code: "REJECTED", reason: "BANK_CODE_UNKNOWN" } });
    expect(seen).toEqual([]);
  });
});

describe("answers as Chapa's test mode really gives them (pnpm chapa:probe, 2 Dec 2026)", () => {
  it("a payment reference it never saw: HTTP 400, in its own words, is 'never heard of it'; other 400s are still refusals", async () => {
    const { provider } = chapa([
      [400, { message: "Invalid transaction reference", status: "failed", data: null }],
      [400, { message: "Invalid API Key", status: "failed", data: null }],
      [400, { message: "Invalid transaction reference" }],
    ]);
    expect(await provider.verifyCollection("r")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await provider.verifyCollection("r")).toEqual({ ok: false, error: { code: "REJECTED", reason: "CHAPA_400" } });
    // Not marked failed: not in Chapa's shape, so not taken as its words.
    expect(await provider.verifyCollection("r")).toEqual({ ok: false, error: { code: "REJECTED", reason: "CHAPA_400" } });
  });

  it("a started checkout not yet paid is pending, with no charge and no Chapa reference yet", async () => {
    const { provider } = chapa([
      [
        200,
        {
          message: "Payment details fetched successfully",
          status: "success",
          data: { currency: "ETB", amount: 10, charge: null, mode: "test", method: null, type: "Unknown", status: "pending", reference: null, tx_ref: "r" },
        },
      ],
    ]);
    expect(await provider.verifyCollection("r")).toEqual({
      ok: true,
      value: { reference: "r", providerReference: "r", state: "pending", requested: birr(1000n), paid: birr(0n), charge: birr(0n) },
    });
  });

  it("a transfer comes as a list: one transfer is read; [null], none or several are unknown, never 'never heard of it'", async () => {
    const transfer = { reference: "p", chapa_reference: "c-1", amount: "977.00", charge: "5.00", currency: "ETB", status: "success" };
    const { provider } = chapa([
      [200, { message: "Transfer details (Test Mode)", status: "success", data: [null] }],
      [200, { message: "Transfer details (Test Mode)", status: "success", data: [] }],
      [200, { message: "Transfer details (Test Mode)", status: "success", data: [transfer, transfer] }],
      [200, { message: "Transfer details (Test Mode)", status: "success", data: [transfer] }],
    ]);
    for (let i = 0; i < 3; i++) expect(await provider.verifyTransfer("p")).toEqual(UNAVAILABLE);
    expect(await provider.verifyTransfer("p")).toMatchObject({
      ok: true,
      value: { reference: "p", providerReference: "c-1", state: "succeeded", amount: birr(97_700n) },
    });
  });

  it("the balance is a list, read by its birr row", async () => {
    const { provider } = chapa([
      [200, { status: "success", message: "Balance fetched successfully", data: [{ currency: "ETB", available_balance: 0, ledger_balance: 0 }] }],
    ]);
    expect(await provider.getBalance()).toEqual({ ok: true, value: { available: birr(0n) } });
  });
});
