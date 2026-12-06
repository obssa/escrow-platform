import { err, money, ok, type Result, unwrap } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { ChapaProvider } from "./chapa.js";
import { BREAKER_DEFAULTS, guarded } from "./guarded.js";
import type { PaymentProvider, ProviderError } from "./provider.js";
import { Simulator } from "./simulator.js";

const DOWN = { code: "UNAVAILABLE", noAnswer: true } as const;

/** A provider whose every call answers what `next` says, counting the calls that reach it. */
function scripted() {
  const state = { calls: 0, next: "answer" as "answer" | "down" | "unusable" | "throw" | "refuse" };
  const answer = async (): Promise<Result<string, ProviderError>> => {
    state.calls += 1;
    if (state.next === "throw") throw new Error("socket hang up");
    if (state.next === "down") return err({ code: "UNAVAILABLE", noAnswer: true });
    if (state.next === "unusable") return err({ code: "UNAVAILABLE" });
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
    for (let n = 0; n < 2; n += 1) expect(await breaker.verifyTransfer("r")).toEqual(err(DOWN));
    // An answer in between starts the count again.
    state.next = "answer";
    expect((await breaker.verifyTransfer("r")).ok).toBe(true);
    state.next = "down";
    for (let n = 0; n < 3; n += 1) await breaker.verifyTransfer("r");
    expect(changes).toEqual([true]);
    expect(state.calls).toBe(6);

    // Open: nothing reaches the provider.
    expect(await breaker.createTransfer({} as never)).toEqual(err(DOWN));
    expect(await breaker.getBalance()).toEqual(err(DOWN));
    expect(state.calls).toBe(6);

    // After the wait, one trial; it fails, so the breaker stays open for another wait.
    clock.now = 1_000;
    expect(await breaker.verifyCollection("r")).toEqual(err(DOWN));
    expect(state.calls).toBe(7);
    expect(await breaker.verifyCollection("r")).toEqual(err(DOWN));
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
    expect(await breaker.verifyRefund("r")).toEqual(err(DOWN));
    expect(state.calls).toBe(1);

    clock.now = 10;
    // The trial throws: open again.
    await expect(breaker.verifyRefund("r")).rejects.toThrow("socket hang up");
    clock.now = 20;
    state.next = "answer";
    const trial = breaker.verifyRefund("r");
    // While the trial is out, others are refused at once.
    expect(await breaker.verifyRefund("r")).toEqual(err(DOWN));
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

  it("is not opened, nor closed, by an answer that is not usable or a call never made (review of #175)", async () => {
    const { state, provider } = scripted();
    const clock = { now: 0 };
    const changes: boolean[] = [];
    const breaker = guarded(provider, { failures: 2, openMs: 100, now: () => clock.now, onChange: (open) => void changes.push(open) });
    state.next = "unusable";
    for (let n = 0; n < 10; n += 1) expect(await breaker.createTransfer({} as never)).toEqual(err({ code: "UNAVAILABLE" }));
    expect(changes).toEqual([]);
    // Nor does it start the count again: one silence, one unusable answer, one silence opens it.
    state.next = "down";
    await breaker.verifyTransfer("r");
    state.next = "unusable";
    await breaker.verifyTransfer("r");
    state.next = "down";
    await breaker.verifyTransfer("r");
    expect(changes).toEqual([true]);
    // A trial answered unusably leaves it open, and the next call is the next trial.
    clock.now = 100;
    state.next = "unusable";
    await breaker.verifyTransfer("r");
    expect(changes).toEqual([true]);
    state.next = "answer";
    expect((await breaker.verifyTransfer("r")).ok).toBe(true);
    expect(changes).toEqual([true, false]);
  });

  it("starts the count again on a refusal while closed", async () => {
    const { state, provider } = scripted();
    const changes: boolean[] = [];
    const breaker = guarded(provider, { failures: 2, openMs: 100, now: () => 0, onChange: (open) => void changes.push(open) });
    for (const next of ["down", "refuse", "down", "refuse", "down"] as const) {
      state.next = next;
      await breaker.verifyTransfer("r");
    }
    expect(changes).toEqual([]);
  });

  it("ends the wait when the clock is set back while it is open, rather than waiting as much longer", async () => {
    const { state, provider } = scripted();
    const clock = { now: 10_000 };
    const breaker = guarded(provider, { failures: 1, openMs: 1_000, now: () => clock.now });
    state.next = "down";
    await breaker.verifyTransfer("r");
    expect(await breaker.verifyTransfer("r")).toEqual(err(DOWN));
    expect(state.calls).toBe(1);
    // An hour back: before it opened, so the wait is over and a trial goes.
    clock.now = 10_000 - 3_600_000;
    state.next = "answer";
    expect((await breaker.verifyTransfer("r")).ok).toBe(true);
    expect(state.calls).toBe(2);
  });

  it("takes no account of calls begun before it last opened or closed", async () => {
    const clock = { now: 0 };
    const changes: boolean[] = [];
    const pending: ((result: Result<string, ProviderError>) => void)[] = [];
    let calls = 0;
    const slow = new Proxy(new Simulator({ secret: "s", now: () => 0 }), {
      get(target, property) {
        if (property === "code") return "slow";
        if (property === "parseCallback") return target.parseCallback.bind(target);
        return () => {
          calls += 1;
          return new Promise<Result<string, ProviderError>>((resolve) => pending.push(resolve));
        };
      },
    }) as unknown as PaymentProvider;
    const breaker = guarded(slow, { failures: 2, openMs: 100, now: () => clock.now, onChange: (open) => void changes.push(open) });
    // Four calls out at once; two fail and open it.
    const early = [breaker.verifyTransfer("a"), breaker.verifyTransfer("b"), breaker.verifyTransfer("c"), breaker.verifyTransfer("d")];
    pending[0]?.(err(DOWN));
    pending[1]?.(err(DOWN));
    await Promise.all(early.slice(0, 2));
    expect(changes).toEqual([true]);
    // A slow answer from before it opened does not close it.
    pending[2]?.(ok("late"));
    await early[2];
    expect(changes).toEqual([true]);
    // The trial is answered and closes it; a failure from before then does not count towards opening it again.
    clock.now = 100;
    const trial = breaker.verifyTransfer("e");
    pending[4]?.(ok("fine"));
    await trial;
    expect(changes).toEqual([true, false]);
    pending[3]?.(err(DOWN));
    await early[3];
    const after = breaker.verifyTransfer("f");
    pending[5]?.(err(DOWN));
    await after;
    expect(changes).toEqual([true, false]);
    expect(calls).toBe(6);
  });

  it("over Chapa: outside its transfer hours it is answering, so the breaker stays closed; no connection opens it", async () => {
    let next: "hours" | "down" = "hours";
    const fetched = (): Promise<Response> =>
      next === "down"
        ? Promise.reject(new TypeError("fetch failed"))
        : Promise.resolve(new Response(JSON.stringify({ status: "failed", message: "Transfers are only allowed within transfer hours" }), { status: 400 }));
    const changes: boolean[] = [];
    const chapa = new ChapaProvider({ secretKey: "CHASECK_TEST-abcdefghijklmnop", fetch: fetched as typeof fetch });
    const breaker = guarded(chapa, { failures: 3, openMs: 100, now: () => 0, onChange: (open) => void changes.push(open) });
    const transfer = { reference: "p1", amount: unwrap(money(100n)), destination: { kind: "bank", institution: "128", accountNumber: "1", accountName: "A" } };
    for (let n = 0; n < 6; n += 1) expect(await breaker.createTransfer(transfer as never)).toEqual(err({ code: "UNAVAILABLE" }));
    expect(changes).toEqual([]);
    next = "down";
    for (let n = 0; n < 3; n += 1) expect(await breaker.createTransfer(transfer as never)).toEqual(err(DOWN));
    expect(changes).toEqual([true]);
  });
});
