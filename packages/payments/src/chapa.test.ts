import { money, unwrap } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { birrOf, ChapaProvider, santimOf } from "./chapa.js";
import { confirmCollection, confirmTransfer } from "./confirm.js";
import { sign } from "./signature.js";

/** Chapa's test mode, against answers shaped as its documentation describes them (docs/claims-register.md, C1-C12). */

const KEY = "CHASECK_TEST-abcdefghijklmnop";
const birr = (santim: bigint) => unwrap(money(santim));

type Seen = { method: string; url: string; body: unknown; authorization: string | null };

/** A fetch that answers each call with the next of `answers`, and records what was asked. */
function chapa(answers: readonly (readonly [number, unknown] | "down")[], options: Partial<ConstructorParameters<typeof ChapaProvider>[0]> = {}) {
  const seen: Seen[] = [];
  let next = 0;
  const fake = (async (url: string | URL, init?: RequestInit) => {
    seen.push({
      method: init?.method ?? "GET",
      url: String(url),
      body: init?.body === undefined ? null : JSON.parse(String(init.body)),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    const answer = answers[next++];
    if (answer === undefined || answer === "down") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(answer[1]), { status: answer[0], headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { provider: new ChapaProvider({ secretKey: KEY, fetch: fake, ...options }), seen };
}

const verified = (data: Record<string, unknown>) =>
  [
    200,
    { message: "Payment details", status: "success", data: { mode: "test", currency: "ETB", tx_ref: "ref-1", reference: "6jnheVKQEmy", ...data } },
  ] as const;

describe("Chapa, test mode only", () => {
  it("takes only a test secret key", () => {
    // A live key's shape, put together here so no key-shaped text sits in the repository.
    const live = ["CHASECK", "not", "a", "real", "key"].join("-");
    expect(() => new ChapaProvider({ secretKey: live })).toThrow(/only a test secret key/);
    expect(() => new ChapaProvider({ secretKey: "" })).toThrow();
    expect(new ChapaProvider({ secretKey: KEY }).code).toBe("chapa");
  });

  it("reads amounts exactly, as whole santim, and refuses anything else", () => {
    expect(santimOf(100)).toBe(10_000n);
    expect(santimOf(3.5)).toBe(350n);
    expect(santimOf("400.00")).toBe(40_000n);
    expect(santimOf("0.07")).toBe(7n);
    for (const bad of ["1.234", "-1", "1e3", "", null, undefined, Number.NaN, "abc", 1e21]) expect(santimOf(bad), String(bad)).toBeNull();
    expect(birrOf(birr(123_456n))).toBe("1234.56");
    expect(birrOf(birr(7n))).toBe("0.07");
  });
});

describe("collecting a payment", () => {
  it("starts a checkout with our reference and the amount in birr", async () => {
    const { provider, seen } = chapa(
      [[200, { message: "Hosted Link", status: "success", data: { checkout_url: "https://checkout.chapa.co/checkout/payment/abc" } }]],
      {
        returnUrl: "http://localhost:5173",
      },
    );
    const made = unwrap(
      await provider.createCollection({ reference: "ref-1", amount: birr(10_050n), description: "Deal 1 (phone)!", expiresAt: 5, returnPath: "/deals/d-1" }),
    );
    expect(made).toEqual({ reference: "ref-1", providerReference: "ref-1", checkoutUrl: "https://checkout.chapa.co/checkout/payment/abc", expiresAt: 5 });
    expect(seen[0]).toMatchObject({ method: "POST", url: "https://api.chapa.co/v1/transaction/initialize", authorization: `Bearer ${KEY}` });
    expect(seen[0]?.body).toEqual({
      amount: "100.50",
      currency: "ETB",
      tx_ref: "ref-1",
      // The buyer comes back to their own deal.
      return_url: "http://localhost:5173/deals/d-1",
      customization: { title: "Escrow", description: "Deal 1 phone" },
    });
  });

  it("says a reused reference, a refusal and no answer apart", async () => {
    const input = { reference: "ref-1", amount: birr(100n), description: "x", expiresAt: 5 };
    const { provider } = chapa([
      [400, { message: "Transaction reference has been used before", status: "failed", data: null }],
      [401, { message: "Invalid API Key", status: "failed", data: null }],
      [500, {}],
      "down",
      [200, { status: "success", data: { checkout_url: "http://not-https" } }],
    ]);
    expect(await provider.createCollection(input)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    expect(await provider.createCollection(input)).toEqual({ ok: false, error: { code: "REJECTED", reason: "CHAPA_401" } });
    // A server error and no connection are no answer; an answer that cannot be used is unknown, but an answer (guarded.ts).
    for (let i = 0; i < 2; i++) expect(await provider.createCollection(input)).toEqual({ ok: false, error: { code: "UNAVAILABLE", noAnswer: true } });
    expect(await provider.createCollection(input)).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
  });

  it("funds only on a verified success for our reference, in test mode, for the exact amount", async () => {
    const expected = { reference: "ref-1", amount: birr(10_000n) };
    const { provider } = chapa([
      verified({ status: "success", amount: 100, charge: 3.5 }),
      verified({ status: "success", amount: "99.99", charge: 0 }),
      verified({ status: "success", amount: 100, charge: 0, tx_ref: "ref-2" }),
      verified({ status: "success", amount: 100, charge: 0, mode: "live" }),
      verified({ status: "pending", amount: 100 }),
      [404, { message: "Payment not paid yet", status: null, data: null }],
      [404, { message: "Invalid transaction or Transaction not found", status: "failed", data: null }],
      verified({ status: "failed/cancelled", amount: 100 }),
      verified({ status: "something new", amount: 100 }),
    ]);
    expect(await confirmCollection(provider, expected)).toEqual({
      outcome: "funded",
      paid: birr(10_000n),
      providerCharge: birr(350n),
      providerReference: "6jnheVKQEmy",
    });
    expect(await confirmCollection(provider, expected)).toMatchObject({ outcome: "mismatch", reason: "AMOUNT" });
    expect(await confirmCollection(provider, expected)).toMatchObject({ outcome: "mismatch", reason: "REFERENCE" });
    // An answer about live money is never read as ours.
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "retry", error: { code: "UNAVAILABLE" } });
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "not_yet" });
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "not_yet" });
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "retry", error: { code: "NOT_FOUND" } });
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "failed", state: "failed" });
    expect(await confirmCollection(provider, expected)).toEqual({ outcome: "retry", error: { code: "UNAVAILABLE" } });
  });
});

describe("callbacks", () => {
  const body = new TextEncoder().encode(JSON.stringify({ event: "charge.success", tx_ref: "ref-1", status: "success", amount: "100.00" }));

  it("are taken only with the dashboard's secret over the raw bytes, and say only which reference to look at", () => {
    const { provider } = chapa([], { webhookSecret: "hash-secret" });
    expect(provider.parseCallback(body, { "x-chapa-signature": sign("hash-secret", body) })).toMatchObject({
      ok: true,
      value: { kind: "collection", reference: "ref-1" },
    });
    expect(provider.parseCallback(body, { "x-chapa-signature": sign("other", body) })).toEqual({ ok: false, error: { code: "BAD_SIGNATURE" } });
    expect(provider.parseCallback(body, {})).toEqual({ ok: false, error: { code: "BAD_SIGNATURE" } });
    const payout = new TextEncoder().encode(JSON.stringify({ event: "payout.success", reference: "pay-1" }));
    expect(provider.parseCallback(payout, { "x-chapa-signature": sign("hash-secret", payout) })).toMatchObject({
      ok: true,
      value: { kind: "transfer", reference: "pay-1" },
    });
  });

  it("are all refused when no secret is set", () => {
    const { provider } = chapa([]);
    expect(provider.parseCallback(body, { "x-chapa-signature": sign("", body) })).toEqual({ ok: false, error: { code: "BAD_SIGNATURE" } });
  });
});

describe("payouts", () => {
  const destination = { kind: "wallet" as const, institution: "855", accountNumber: "0900123456", accountName: "Abebe" };

  it("sends to Chapa's bank code, and keeps its answer to the transfer", async () => {
    const { provider, seen } = chapa([[200, { message: "Transfer Queued Successfully in Test Mode.", status: "success", data: "chapa-ref-1" }]]);
    const sent = unwrap(await provider.createTransfer({ reference: "pay-1", amount: birr(97_700n), destination }));
    expect(sent).toMatchObject({ reference: "pay-1", providerReference: "chapa-ref-1", state: "pending" });
    expect(seen[0]?.body).toEqual({
      account_name: "Abebe",
      account_number: "0900123456",
      amount: "977.00",
      currency: "ETB",
      reference: "pay-1",
      bank_code: 855,
    });
  });

  it("tries again outside Chapa's transfer hours, and says a definite refusal", async () => {
    const input = { reference: "pay-1", amount: birr(100n), destination };
    const { provider } = chapa([
      [401, { message: "Our Transfer hours are Mon-Sat from 08:30 AM - 04:30 PM only", status: "failed", data: null }],
      [400, { message: "Insufficient Balance", status: "failed", data: null }],
      [400, { message: "TThe reference number has been used before", status: "failed", data: null }],
    ]);
    expect(await provider.createTransfer(input)).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await provider.createTransfer(input)).toEqual({ ok: false, error: { code: "INSUFFICIENT_BALANCE" } });
    expect(await provider.createTransfer(input)).toEqual({ ok: false, error: { code: "REFERENCE_REUSED" } });
    expect(await provider.createTransfer({ ...input, destination: { ...destination, institution: "sandbox-bank" } })).toEqual({
      ok: false,
      error: { code: "REJECTED", reason: "BANK_CODE_UNKNOWN" },
    });
  });

  it("confirms a transfer only for our reference and amount", async () => {
    const expected = { reference: "pay-1", amount: birr(97_700n) };
    const answer = (data: Record<string, unknown>) =>
      [200, { status: "success", data: { reference: "pay-1", chapa_reference: "c-1", amount: "977.00", charge: "5.00", currency: "ETB", ...data } }] as const;
    const { provider } = chapa([
      answer({ status: "success" }),
      answer({ status: "pending" }),
      answer({ status: "failed/cancelled" }),
      answer({ status: "success", amount: "1" }),
    ]);
    expect(await confirmTransfer(provider, "transfer", expected)).toEqual({
      outcome: "confirmed",
      amount: birr(97_700n),
      providerCharge: birr(500n),
      providerReference: "c-1",
    });
    expect(await confirmTransfer(provider, "transfer", expected)).toEqual({ outcome: "not_yet" });
    expect(await confirmTransfer(provider, "transfer", expected)).toEqual({ outcome: "failed", reason: "failed/cancelled" });
    expect(await confirmTransfer(provider, "transfer", expected)).toEqual({ outcome: "mismatch", reason: "AMOUNT" });
  });
});

describe("refunds", () => {
  it("refunds a payment by its reference, and verifies by Chapa's own id", async () => {
    const ids = new Map<string, string>();
    const { provider, seen } = chapa(
      [
        [200, { message: "Refund initiated", status: "success", data: { ref_id: "MERC-DIS-REF-1" } }],
        [
          200,
          {
            message: "Refund verified successfully",
            status: "success",
            data: { amount: 100, currency: "ETB", ref_id: "MERC-DIS-REF-1", merchant_reference: null, status: "refunded" },
          },
        ],
      ],
      { refundIdOf: (reference) => Promise.resolve(ids.get(reference) ?? null) },
    );
    const made = unwrap(await provider.createRefund({ reference: "rf-1", collectionReference: "ref-1", amount: birr(10_000n) }));
    expect(made.providerReference).toBe("MERC-DIS-REF-1");
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "https://api.chapa.co/v1/refund/ref-1",
      body: { amount: "100.00", reference: "rf-1", reason: "Escrow refund" },
    });
    // Until our side has kept Chapa's id, there is nothing to ask by: unknown, never "not found" (review of #121).
    expect(await provider.verifyRefund("rf-1")).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    ids.set("rf-1", made.providerReference);
    expect(await confirmTransfer(provider, "refund", { reference: "rf-1", amount: birr(10_000n) })).toMatchObject({
      outcome: "confirmed",
      providerReference: "MERC-DIS-REF-1",
    });
    expect(seen[1]?.url).toBe("https://api.chapa.co/v1/refund/MERC-DIS-REF-1/verify");
  });
});

describe("the balance", () => {
  it("is the available balance in birr, never the ledger balance", async () => {
    const { provider } = chapa([
      [200, { status: "success", message: "Balance", data: [{ currency: "ETB", available_balance: 1234.5, ledger_balance: 9999 }] }],
      [200, { status: "success", data: [{ currency: "USD", available_balance: 1 }] }],
    ]);
    expect(await provider.getBalance()).toEqual({ ok: true, value: { available: birr(123_450n) } });
    expect(await provider.getBalance()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
  });
});

describe("coming back from the checkout", () => {
  it("adds only a plain path of our own to the return address", async () => {
    const returned = async (returnPath: string | undefined) => {
      const { provider, seen } = chapa([[200, { status: "success", data: { checkout_url: "https://checkout.chapa.co/x" } }]], {
        returnUrl: "https://app.example.et",
      });
      await provider.createCollection({
        reference: "r",
        amount: birr(100n),
        description: "x",
        expiresAt: 5,
        ...(returnPath === undefined ? {} : { returnPath }),
      });
      return (seen[0]?.body as { return_url?: string } | undefined)?.return_url;
    };
    expect(await returned("/deals/0f8b2c1e-5d4a-4f3b-9c2d-1a2b3c4d5e6f")).toBe("https://app.example.et/deals/0f8b2c1e-5d4a-4f3b-9c2d-1a2b3c4d5e6f");
    for (const path of [undefined, "//evil.example", "https://evil.example", "/deals?x=1", "/a b", "deals/1"])
      expect(await returned(path)).toBe("https://app.example.et");
  });
});
