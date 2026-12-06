import { err, ok, type Result } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { BREAKER_DEFAULTS, guarded } from "./guarded.js";
import type { PaymentProvider, ProviderError } from "./provider.js";
import { Simulator } from "./simulator.js";

/** A provider whose every call answers what `next` says, counting the calls that reach it. */
function scripted() {
  const state = { calls: 0, next: "answer" as "answer" | "down" | "throw" | "refuse" };
  const answer = async (): Promise<Result<string, ProviderError>> => {
    state.calls += 1;
    if (state.next === "throw") throw new Error("socket hang up");
    if (state.next === "down") return err({ code: "UNAVAILABLE" });
    if (state.next === "refuse") return err({ code: "REJECTED", reason: "no" });
    return ok("fine");
  };
  const sim = new Simulator({ secret: "s", now: () => 0 });
  const provider = new Proxy(sim, {
    get(target, property) {
      if (property === "code") return "scripted";
      if (property === "parseCallback") return target.parseCallback.bind(target);
      return answer;
    },
  }) as unknown as PaymentProvider;
  return { state, provider };
}

describe("the circuit breaker in front of the payment provider", () => {
  it("opens after so many calls in a row with no answer, answers UNAVAILABLE without calling, and lets one trial through later", async () => {
    const { state, provider } = scripted();
    const clock = { now: 0 };
    const changes: boolean[] = [];
    const breaker = guarded(provider, { failures: 3, openMs: 1_000, now: () => clock.now, onChange: (open) => void changes.push(open) });

    state.next = "down";
    for (let n = 0; n < 2; n += 1) expect(await breaker.verifyTransfer("r")).toEqual(err({ code: "UNAVAILABLE" }));
    // An answer in between starts the count again.
    state.next = "answer";
    expect((await breaker.verifyTransfer("r")).ok).toBe(true);
    state.next = "down";
    for (let n = 0; n < 3; n += 1) await breaker.verifyTransfer("r");
    expect(changes).toEqual([true]);
    expect(state.calls).toBe(6);

    // Open: nothing reaches the provider.
    expect(await breaker.createTransfer({} as never)).toEqual(err({ code: "UNAVAILABLE" }));
    expect(await breaker.getBalance()).toEqual(err({ code: "UNAVAILABLE" }));
    expect(state.calls).toBe(6);

    // After the wait, one trial; it fails, so the breaker stays open for another wait.
    clock.now = 1_000;
    expect(await breaker.verifyCollection("r")).toEqual(err({ code: "UNAVAILABLE" }));
    expect(state.calls).toBe(7);
    expect(await breaker.verifyCollection("r")).toEqual(err({ code: "UNAVAILABLE" }));
    expect(state.calls).toBe(7);
    clock.now = 1_999;
    await breaker.verifyCollection("r");
    expect(state.calls).toBe(7);

    // The next trial is answered, even with a refusal: the provider is up, and the breaker closes.
    clock.now = 2_000;
    state.next = "refuse";
    expect(await breaker.createRefund({} as never)).toEqual(err({ code: "REJECTED", reason: "no" }));
    expect(changes).toEqual([true, false]);
    state.next = "answer";
    expect(await breaker.fetchSettlementReport("2026-12-06")).toEqual(ok("fine"));
    expect(await breaker.createCollection({} as never)).toEqual(ok("fine"));
    expect(await breaker.createTransfer({} as never)).toEqual(ok("fine"));
    expect(await breaker.getBalance()).toEqual(ok("fine"));
    expect(state.calls).toBe(12);
  });

  it("counts a thrown error as no answer and passes it on, and refuses other calls while the trial is out", async () => {
    const { state, provider } = scripted();
    const clock = { now: 0 };
    const breaker = guarded(provider, { failures: 1, openMs: 10, now: () => clock.now });
    state.next = "throw";
    await expect(breaker.verifyRefund("r")).rejects.toThrow("socket hang up");
    expect(await breaker.verifyRefund("r")).toEqual(err({ code: "UNAVAILABLE" }));
    expect(state.calls).toBe(1);

    clock.now = 10;
    // The trial throws: open again.
    await expect(breaker.verifyRefund("r")).rejects.toThrow("socket hang up");
    clock.now = 20;
    state.next = "answer";
    const trial = breaker.verifyRefund("r");
    // While the trial is out, others are refused at once.
    expect(await breaker.verifyRefund("r")).toEqual(err({ code: "UNAVAILABLE" }));
    expect(await trial).toEqual(ok("fine"));
    expect(state.calls).toBe(3);
    expect((await breaker.verifyRefund("r")).ok).toBe(true);
  });

  it("is the provider in every other way: its code, its callbacks' check, and the account-name lookup only when it has one", async () => {
    const sim = new Simulator({ secret: "s", now: () => 0 });
    const breaker = guarded(sim, { ...BREAKER_DEFAULTS, now: () => 0 });
    expect(breaker.code).toBe(sim.code);
    expect(breaker.parseCallback(new TextEncoder().encode("{}"), {}).ok).toBe(false);
    expect("resolveAccountName" in breaker).toBe("resolveAccountName" in sim);

    const named = guarded(
      { ...(sim as unknown as PaymentProvider), resolveAccountName: () => Promise.resolve(ok("A Name")) },
      { ...BREAKER_DEFAULTS, now: () => 0 },
    );
    expect(await named.resolveAccountName?.({ kind: "bank", institution: "cbe", accountNumber: "1" })).toEqual(ok("A Name"));
    const unnamed = guarded({ ...(sim as unknown as PaymentProvider), resolveAccountName: undefined } as unknown as PaymentProvider, {
      ...BREAKER_DEFAULTS,
      now: () => 0,
    });
    expect(unnamed.resolveAccountName).toBeUndefined();
  });
});
