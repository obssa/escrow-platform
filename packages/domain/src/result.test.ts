import { describe, expect, it } from "vitest";
import { err, ok, unwrap } from "./result.js";

describe("Result", () => {
  it("carries a value on success", () => {
    const r = ok(42);
    expect(r).toEqual({ ok: true, value: 42 });
    expect(unwrap(r)).toBe(42);
  });

  it("carries an error on failure", () => {
    const r = err({ code: "NOT_ALLOWED" });
    expect(r).toEqual({ ok: false, error: { code: "NOT_ALLOWED" } });
  });

  it("unwrap throws on a failure and names the error", () => {
    expect(() => unwrap(err({ code: "NOT_ALLOWED" }))).toThrow(/NOT_ALLOWED/);
  });
});
