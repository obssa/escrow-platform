import { err, ok } from "@escrow/domain";
import type { PaymentProvider } from "@escrow/payments";
import { afterEach, describe, expect, it } from "vitest";
import { tracedProvider } from "./traced-provider.js";
import { type FinishedSpan, inSpan, startTracing, stopTracing } from "./tracing.js";

const kept: FinishedSpan[] = [];
afterEach(() => {
  stopTracing();
  kept.length = 0;
});

/** A provider that answers every call at once, and says which were made. */
function fake(withNames: boolean) {
  const made: string[] = [];
  const answer =
    (call: string, failing = false) =>
    async (...args: unknown[]) => {
      made.push(`${call}(${args.length})`);
      return failing ? err({ code: "UNAVAILABLE" as const }) : ok({ secret: "account 1000123" });
    };
  const provider = {
    code: "sim",
    createCollection: answer("createCollection"),
    verifyCollection: answer("verifyCollection"),
    parseCallback: () => ok({ eventId: "e1", kind: "collection", reference: "r1" }),
    createTransfer: answer("createTransfer", true),
    verifyTransfer: answer("verifyTransfer"),
    createRefund: answer("createRefund"),
    verifyRefund: answer("verifyRefund"),
    getBalance: answer("getBalance"),
    fetchSettlementReport: answer("fetchSettlementReport"),
    ...(withNames ? { resolveAccountName: answer("resolveAccountName") } : {}),
  } as unknown as PaymentProvider;
  return { provider, made };
}

describe("the traced provider", () => {
  it("puts each call in a span of its own, with its answer by code only, and passes everything through as it was", async () => {
    startTracing({ add: (span) => void kept.push(span) }, 1);
    const { provider, made } = fake(true);
    const traced = tracedProvider(provider);
    expect(traced.code).toBe("sim");
    await inSpan("outbox payout.send", "consumer", {}, async () => {
      expect(await traced.verifyCollection("r1")).toEqual(ok({ secret: "account 1000123" }));
      expect(await traced.createTransfer({} as never)).toEqual(err({ code: "UNAVAILABLE" }));
      await traced.resolveAccountName?.({ kind: "bank", institution: "x", accountNumber: "1" });
    });
    expect(traced.parseCallback(new Uint8Array(), {})).toEqual(ok({ eventId: "e1", kind: "collection", reference: "r1" }));
    expect(made).toEqual(["verifyCollection(1)", "createTransfer(1)", "resolveAccountName(1)"]);
    const [verify, transfer, name, outer] = kept as [FinishedSpan, FinishedSpan, FinishedSpan, FinishedSpan];
    expect(verify).toMatchObject({ name: "provider verifyCollection", kind: "client", parentSpanId: outer.spanId });
    expect(verify.attributes).toEqual({ "escrow.provider": "sim", "escrow.call": "verifyCollection", "escrow.outcome": "ok" });
    expect([transfer.attributes["escrow.outcome"], transfer.failed, name.name]).toEqual(["UNAVAILABLE", false, "provider resolveAccountName"]);
    expect(JSON.stringify(kept)).not.toContain("1000123");
  });

  it("offers no account-name lookup where the provider has none", () => {
    expect(tracedProvider(fake(false).provider).resolveAccountName).toBeUndefined();
  });
});
