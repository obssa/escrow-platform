import { describe, expect, it } from "vitest";
import { bounded, PROVIDER_CALL_MS, SEND_CLAIM_MS } from "./sending.js";

describe("the time limit on a provider call", () => {
  it("answers in time when the call does, and gives the fallback when it does not", async () => {
    expect(await bounded(Promise.resolve("answer"), 1_000, "late")).toBe("answer");
    expect(await bounded(new Promise<string>(() => {}), 5, "late")).toBe("late");
    await expect(bounded(Promise.reject(new Error("broke")), 1_000, "late")).rejects.toThrow("broke");
  });

  it("two calls of one send fit well inside a send claim", () => {
    expect(2 * PROVIDER_CALL_MS).toBeLessThan(SEND_CLAIM_MS);
  });
});
