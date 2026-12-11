import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKit, failure, HOUR, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { LIMITS, sendCode, signInOnDevice, signInWithProof, stepUp, verifyCode } from "./account-flow.js";
import { hashPin } from "./pin.js";

/**
 * Argon2 (19 MiB, two passes) only for a request that can succeed (security audit, Dec 2026, S6): a proof that is not
 * good, or a PIN that is locked or blocked, is refused on cheap checks, so nobody can make the server hash for free.
 */

vi.mock("./pin.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pin.js")>();
  return { ...real, hashPin: vi.fn(real.hashPin) };
});

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, sms } = kit;
let serial = 0;
const phone = (): string => `+2517${String(20_000_000 + ++serial * 7919).slice(-8)}`;
const hashes = vi.mocked(hashPin);

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  clock.now += 2 * HOUR;
});

async function prove(number: string): Promise<string> {
  const { challengeId } = value(await sendCode(context(), { phone: number }));
  return value(await verifyCode(context(), { challengeId, code: sms.lastCodeTo(number) ?? "" })).proof;
}

/** How many times Argon2 ran during one call. */
async function counted<T>(work: () => Promise<T>): Promise<{ result: T; argon: number }> {
  hashes.mockClear();
  const result = await work();
  return { result, argon: hashes.mock.calls.length };
}

describe("Argon2 only when the answer can be yes", () => {
  it("refuses a proof that is not good without hashing, and hashes once for a new account and once for a known one", async () => {
    const refused = await counted(() => signInWithProof(context(), { proof: "z".repeat(43), pin: "583920" }));
    expect([failure(refused.result), refused.argon]).toEqual([{ code: "PROOF_INVALID" }, 0]);

    const number = phone();
    const made = await counted(async () => signInWithProof(context(), { proof: await prove(number), pin: "583920" }));
    expect([value(made.result).created, made.argon]).toEqual([true, 1]);
    // A proof used once is not good again: refused before hashing.
    clock.now += 2 * HOUR;
    const proof = await prove(number);
    value(await signInWithProof(context(), { proof, pin: "583920" }));
    const reused = await counted(() => signInWithProof(context(), { proof, pin: "583920" }));
    expect([failure(reused.result), reused.argon]).toEqual([{ code: "PROOF_INVALID" }, 0]);

    // A known account: its PIN judged, no new one made.
    clock.now += 2 * HOUR;
    const known = await prove(number);
    const signedIn = await counted(() => signInWithProof(context(), { proof: known, pin: "583920" }));
    expect([value(signedIn.result).created, signedIn.argon]).toEqual([false, 1]);
  });

  it("refuses a locked or blocked PIN on a device, on a new proof and at step-up without hashing", async () => {
    const number = phone();
    const person = value(await signInWithProof(context(), { proof: await prove(number), pin: "583920" }));
    const device = person.device ?? "";
    for (let n = 0; n < LIMITS.pinLockAfter; n += 1) await signInOnDevice(context(), { device, pin: "000001" });
    const locked = await counted(() => signInOnDevice(context(), { device, pin: "583920" }));
    expect([failure(locked.result).code, locked.argon]).toEqual(["PIN_LOCKED", 0]);
    const session = { accountId: person.accountId, sessionId: "unused", provenAt: 0 };
    const stepped = await counted(() => stepUp(context(), session, { pin: "583920" }));
    expect([failure(stepped.result).code, stepped.argon]).toEqual(["PIN_LOCKED", 0]);
    clock.now += 2 * 60_000;
    const proof = await prove(number);
    const viaProof = await counted(() => signInWithProof(context(), { proof, pin: "583920" }));
    expect([failure(viaProof.result).code, viaProof.argon]).toEqual(["PIN_LOCKED", 0]);

    // Once the lock is over the PIN is judged again, and the right one still works.
    clock.now += LIMITS.pinLockMinutes * 60_000 + 1;
    const after = await counted(() => signInOnDevice(context(), { device, pin: "583920" }));
    expect([value(after.result).accountId, after.argon]).toEqual([person.accountId, 1]);

    await db.owner.query("UPDATE app.accounts SET pin_blocked = true WHERE id = $1", [person.accountId]);
    const blocked = await counted(() => signInOnDevice(context(), { device, pin: "583920" }));
    expect([failure(blocked.result).code, blocked.argon]).toEqual(["PIN_BLOCKED", 0]);
  });
});
