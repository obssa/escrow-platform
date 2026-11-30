import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEYS, PLAIN } from "../../../api/src/accounts/addresses.test.js";
import { addressKey, plainAddress } from "./addresses.js";

/** The web app counts a person exactly as the API does: the same file, and the same table of cases. */

describe("addresses, as the API reads them", () => {
  it("is the same file as the API's", () => {
    const ours = readFileSync(new URL("./addresses.ts", import.meta.url), "utf8");
    const theirs = readFileSync(new URL("../../../api/src/accounts/addresses.ts", import.meta.url), "utf8");
    expect(ours).toBe(theirs);
  });

  it("gives the same answers on the same cases", () => {
    for (const [raw, plain] of PLAIN) expect(plainAddress(raw), raw).toBe(plain);
    for (const [raw, key] of KEYS) expect(addressKey(raw), raw).toBe(key);
  });
});
