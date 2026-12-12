import { argon2Sync, createHmac } from "node:crypto";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { testAuthenticator } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import {
  endSession,
  forgetOldCodes,
  keyFingerprint,
  LIMITS,
  listSessions,
  pinsOnOtherKeys,
  type SessionInfo,
  sendCode,
  sessionFor,
  signInOnDevice,
  signInWithProof,
  signOut,
  steppedUp,
  stepUp,
  verifyCode,
} from "./account-flow.js";
import { either, sessionAuthenticator } from "./authenticator.js";
import { normalizePhone } from "./phone.js";
import { hashPin, pinProblem } from "./pin.js";
import { codeMessage, SimulatedSms } from "./sms.js";

/** People's accounts and sessions (R2 step 9, docs/adr/0005-sign-in.md), on a real PostgreSQL. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, sms } = kit;
const MINUTE = 60_000;
let serial = 0;
/** A different mobile number for each test, so the limits per number do not meet. */
const phone = (): string => `+2519${String(10_000_000 + ++serial * 7919).slice(-8)}`;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** Proves a number: sends a code, reads it from the simulated SMS, enters it. */
async function prove(number: string): Promise<{ proof: string; hasAccount: boolean }> {
  const { challengeId } = value(await sendCode(context(), { phone: number }));
  return value(await verifyCode(context(), { challengeId, code: sms.lastCodeTo(number) ?? "" }));
}

/** A new account with a PIN, signed in on one device. */
async function account(pin = "583920") {
  clock.now += 2 * HOUR;
  const number = phone();
  const signedIn = value(await signInWithProof(context(), { proof: (await prove(number)).proof, pin }));
  return { number, pin, ...signedIn };
}

const events = async (accountId: string): Promise<string[]> =>
  (await db.app.query("SELECT event FROM app.auth_events WHERE account_id = $1 ORDER BY id", [accountId])).rows.map((row) => row.event as string);

describe("the small parts", () => {
  it("reads Ethiopian mobile numbers however they are written, and nothing else", () => {
    for (const written of ["0911234567", "911234567", "+251911234567", "251 911 23 45 67", "+251-911-234567", "(0911) 234567", "0712345678"])
      expect(normalizePhone(written), written).toMatch(/^\+251[79]\d{8}$/);
    for (const wrong of ["", "0811234567", "091123456", "09112345678", "+1 202 555 0100", "abc"]) expect(normalizePhone(wrong), wrong).toBeNull();
  });

  it("refuses a PIN that is not six digits or is guessed first", () => {
    expect([pinProblem("583920"), pinProblem("12345"), pinProblem("12a456"), pinProblem("1234567")]).toEqual([
      null,
      "NOT_SIX_DIGITS",
      "NOT_SIX_DIGITS",
      "NOT_SIX_DIGITS",
    ]);
    for (const easy of ["000000", "111111", "123456", "234567", "987654", "654321", "121212", "123123", "909090"])
      expect(pinProblem(easy), easy).toBe("TOO_EASY");
    for (const fine of ["583920", "102938", "135792", "112358"]) expect(pinProblem(fine), fine).toBeNull();
  });

  it("writes the code in both languages, keeps a key per purpose, and can fail like a provider", async () => {
    expect(codeMessage("012345")).toMatch(/^012345 is your Escrow code[\s\S]*012345 የEscrow ኮድዎ ነው/);
    const broken = new SimulatedSms();
    broken.failing = true;
    expect(failure(await broken.send("+251911000000", "x"))).toEqual({ code: "SMS_UNAVAILABLE" });
    expect([broken.lastTo("+251911000000"), broken.lastCodeTo("+251911000000")]).toEqual([null, null]);
  });
});

describe("proving a phone number", () => {
  it("sends a six-digit code, at most one a minute and three an hour per number", async () => {
    clock.now = START;
    const number = phone();
    expect(failure(await sendCode(context(), { phone: "0811 000000" }))).toEqual({ code: "INVALID_PHONE" });
    value(await sendCode(context(), { phone: number.replace("+251", "0") }));
    expect(sms.lastCodeTo(number)).toMatch(/^\d{6}$/);
    expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "TOO_MANY_CODES" });
    for (let n = 2; n <= LIMITS.codesPerHour; n += 1) {
      clock.now += MINUTE + 1;
      value(await sendCode(context(), { phone: number }));
    }
    clock.now += MINUTE + 1;
    expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "TOO_MANY_CODES" });
    clock.now += HOUR;
    value(await sendCode(context(), { phone: number }));
    // The code is kept only as a keyed hash.
    const stored = await db.app.query("SELECT code_hash FROM app.phone_codes WHERE phone = $1", [number]);
    expect(stored.rows.every((row) => /^[0-9a-f]{64}$/.test(row.code_hash as string))).toBe(true);
  });

  it("says when the SMS could not be sent; the code still counts against the limit", async () => {
    const number = phone();
    sms.failing = true;
    try {
      expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "SMS_UNAVAILABLE" });
    } finally {
      sms.failing = false;
    }
    expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "TOO_MANY_CODES" });
  });

  it("counts wrong codes, uses the code up after five, and lets a code prove the number once", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const { challengeId } = value(await sendCode(context(), { phone: number }));
    const right = sms.lastCodeTo(number) ?? "";
    const wrong = right === "000000" ? "000001" : "000000";
    expect(failure(await verifyCode(context(), { challengeId: "not-an-id", code: right }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await verifyCode(context(), { challengeId: "01900000-0000-7000-8000-000000000000", code: right }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await verifyCode(context({ mode: "live" }), { challengeId, code: right }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await verifyCode(context(), { challengeId, code: wrong }))).toEqual({ code: "CODE_WRONG", triesLeft: 4 });
    expect(failure(await verifyCode(context(), { challengeId, code: "12" }))).toEqual({ code: "CODE_WRONG", triesLeft: 3 });
    const proven = value(await verifyCode(context(), { challengeId, code: right }));
    expect([proven.proof.length > 20, proven.hasAccount]).toEqual([true, false]);
    expect(failure(await verifyCode(context(), { challengeId, code: right }))).toEqual({ code: "CODE_EXPIRED" });

    // Five wrong tries use a code up (another number, as more wrong codes from here would stop this one for the day).
    const used = phone();
    const again = value(await sendCode(context(), { phone: used }));
    const usedWrong = sms.lastCodeTo(used) === "000000" ? "000001" : "000000";
    for (let n = 0; n < LIMITS.codeTries; n += 1) await verifyCode(context(), { challengeId: again.challengeId, code: usedWrong });
    expect(failure(await verifyCode(context(), { challengeId: again.challengeId, code: sms.lastCodeTo(used) ?? "" }))).toEqual({ code: "CODE_EXPIRED" });

    const other = phone();
    const late = value(await sendCode(context(), { phone: other }));
    clock.now += LIMITS.codeMinutes * MINUTE;
    expect(failure(await verifyCode(context(), { challengeId: late.challengeId, code: sms.lastCodeTo(other) ?? "" }))).toEqual({ code: "CODE_EXPIRED" });
  });
});

describe("the PIN, devices and sessions", () => {
  it("makes the account with a PIN that is not easy, trusts the device and starts a session; the proof works once", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const { proof } = await prove(number);
    expect(failure(await signInWithProof(context(), { proof, pin: "123456" }))).toEqual({ code: "WEAK_PIN", reason: "TOO_EASY" });
    const made = value(await signInWithProof(context(), { proof, pin: "583920" }));
    expect([made.created, typeof made.device, made.sessionExpiresAt]).toEqual([true, "string", clock.now + LIMITS.sessionIdleHours * HOUR]);
    expect(failure(await signInWithProof(context(), { proof, pin: "583920" }))).toEqual({ code: "PROOF_INVALID" });
    expect(failure(await signInWithProof(context(), { proof: "x".repeat(43), pin: "583920" }))).toEqual({ code: "PROOF_INVALID" });
    // The PIN is kept as Argon2id with its own salt; tokens only as hashes.
    const row = (await db.app.query("SELECT pin_hash, pin_salt FROM app.accounts WHERE id = $1", [made.accountId])).rows[0];
    expect([(row.pin_hash as Buffer).length, (row.pin_salt as Buffer).length]).toEqual([32, 16]);
    expect(await events(made.accountId)).toEqual(["account_created", "pin_set", "device_trusted", "signed_in"]);
    // No phone number in the history.
    const columns = await db.app.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'auth_events'");
    expect(columns.rows.map((c) => c.column_name)).not.toContain("phone");
  });

  it("on a new device, the code and the PIN; a wrong PIN leaves the proof usable; a proof expires after ten minutes", async () => {
    const first = await account();
    clock.now += 2 * MINUTE;
    const { proof, hasAccount } = await prove(first.number);
    expect(hasAccount).toBe(true);
    expect(failure(await signInWithProof(context(), { proof, pin: "111111" }))).toEqual({ code: "PIN_WRONG", triesLeft: 4 });
    const second = value(await signInWithProof(context(), { proof, pin: first.pin }));
    expect([second.accountId, second.created, second.device === first.device]).toEqual([first.accountId, false, false]);

    clock.now += 2 * MINUTE;
    const old = await prove(first.number);
    clock.now += LIMITS.proofMinutes * MINUTE + 1;
    expect(failure(await signInWithProof(context(), { proof: old.proof, pin: first.pin }))).toEqual({ code: "PROOF_INVALID" });
  });

  it("locks the PIN for fifteen minutes after five wrong, blocks it after ten, and a right one clears the count", async () => {
    const person = await account();
    const device = person.device ?? "";
    const tryPin = (pin: string) => signInOnDevice(context(), { device, pin });
    expect(failure(await tryPin("000001"))).toEqual({ code: "PIN_WRONG", triesLeft: 4 });
    value(await tryPin(person.pin));
    for (let n = 1; n < LIMITS.pinLockAfter; n += 1) expect(failure(await tryPin("000001"))).toMatchObject({ code: "PIN_WRONG" });
    expect(failure(await tryPin("000001"))).toEqual({ code: "PIN_LOCKED", until: clock.now + LIMITS.pinLockMinutes * MINUTE });
    // While locked, even the right PIN is refused.
    expect(failure(await tryPin(person.pin))).toMatchObject({ code: "PIN_LOCKED" });
    clock.now += LIMITS.pinLockMinutes * MINUTE + 1;
    for (let n = 1; n < LIMITS.pinLockAfter; n += 1) expect(failure(await tryPin("000001"))).toMatchObject({ code: "PIN_WRONG" });
    expect(failure(await tryPin("000001"))).toEqual({ code: "PIN_BLOCKED" });
    clock.now += HOUR;
    expect(failure(await tryPin(person.pin))).toEqual({ code: "PIN_BLOCKED" });
    expect(await events(person.accountId)).toContain("pin_blocked");
  });

  it("refuses a device it does not know, one that expired and one that was revoked", async () => {
    const person = await account();
    expect(failure(await signInOnDevice(context(), { device: "y".repeat(43), pin: person.pin }))).toEqual({ code: "DEVICE_UNKNOWN" });
    expect(failure(await signInOnDevice(context({ mode: "live" }), { device: person.device ?? "", pin: person.pin }))).toEqual({ code: "DEVICE_UNKNOWN" });
    const later = value(await signInOnDevice(context(), { device: person.device ?? "", pin: person.pin }));
    expect([later.created, later.device, later.accountId]).toEqual([false, null, person.accountId]);
    await db.owner.query("UPDATE app.devices SET revoked_at = now() WHERE account_id = $1", [person.accountId]);
    expect(failure(await signInOnDevice(context(), { device: person.device ?? "", pin: person.pin }))).toEqual({ code: "DEVICE_UNKNOWN" });
    const other = await account();
    clock.now += LIMITS.deviceDays * 24 * HOUR + 1;
    expect(failure(await signInOnDevice(context(), { device: other.device ?? "", pin: other.pin }))).toEqual({ code: "DEVICE_UNKNOWN" });
  });

  it("keeps a session for two hours without use and twelve in all, and ends it on signing out", async () => {
    const person = await account();
    const found = (await sessionFor(context(), person.session)) as SessionInfo;
    expect(found).toEqual({ accountId: person.accountId, sessionId: expect.any(String), provenAt: clock.now });
    expect(await sessionFor(context(), "z".repeat(43))).toBeNull();
    expect(await sessionFor(context(), "short")).toBeNull();
    expect(await sessionFor(context({ mode: "live" }), person.session)).toBeNull();
    // Used every 100 minutes it lasts, but not past twelve hours.
    for (let n = 0; n < 7; n += 1) {
      clock.now += 100 * MINUTE;
      expect(await sessionFor(context(), person.session), `use ${n}`).not.toBeNull();
    }
    clock.now += 100 * MINUTE;
    expect(await sessionFor(context(), person.session)).toBeNull();

    const idle = await account();
    clock.now += LIMITS.sessionIdleHours * HOUR + 1;
    expect(await sessionFor(context(), idle.session)).toBeNull();

    // A page only waiting to be told of a change is let in, but is not use: it never keeps an idle session alive (ADR 0010).
    const waiting = await account();
    for (let n = 0; n < 2; n += 1) {
      clock.now += 50 * MINUTE;
      expect(await sessionFor(context(), waiting.session, { touch: false }), `wait ${n}`).not.toBeNull();
    }
    // 150 minutes after it was last used: gone, though it was asked about every 50.
    clock.now += 50 * MINUTE;
    expect(await sessionFor(context(), waiting.session, { touch: false })).toBeNull();

    const leaving = await account();
    await signOut(context(), (await sessionFor(context(), leaving.session)) as SessionInfo);
    expect(await sessionFor(context(), leaving.session)).toBeNull();
    expect(await events(leaving.accountId)).toContain("signed_out");
  });

  it("asks for the PIN again before a money action, five minutes at a time", async () => {
    const person = await account();
    let session = (await sessionFor(context(), person.session)) as SessionInfo;
    expect(steppedUp(context(), session)).toBe(true);
    clock.now += LIMITS.stepUpMinutes * MINUTE + 1;
    expect(steppedUp(context(), session)).toBe(false);
    expect(failure(await stepUp(context(), session, { pin: "000001" }))).toEqual({ code: "PIN_WRONG", triesLeft: 4 });
    expect(value(await stepUp(context(), session, { pin: person.pin }))).toEqual({ provenAt: clock.now });
    session = (await sessionFor(context(), person.session)) as SessionInfo;
    expect(steppedUp(context(), session)).toBe(true);
  });

  it("lists a person's own sessions and ends any of them, never someone else's", async () => {
    // Made first: making an account moves the clock on two hours, which would end the others' sessions.
    const stranger = await account();
    const person = await account();
    const here = (await sessionFor(context(), person.session)) as SessionInfo;
    clock.now += MINUTE;
    const elsewhere = value(await signInOnDevice(context(), { device: person.device ?? "", pin: person.pin }));
    const listed = await listSessions(context(), here);
    expect(listed.map((s) => s.current)).toEqual([false, true]);
    const theirs = { accountId: stranger.accountId, sessionId: "", provenAt: 0 };
    expect(failure(await endSession(context(), theirs, listed[0]?.id ?? ""))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await endSession(context(), here, "nope"))).toEqual({ code: "NOT_FOUND" });
    value(await endSession(context(), here, listed[0]?.id ?? ""));
    expect(await sessionFor(context(), elsewhere.session)).toBeNull();
    expect((await listSessions(context(), here)).map((s) => s.id)).toEqual([here.sessionId]);
  });
});

describe("the authenticator", () => {
  it("names the person from a session token, beside the test header, and only in modes both allow", async () => {
    const person = await account();
    const real = sessionAuthenticator(context());
    expect(real.modes).toEqual(["test", "live"]);
    expect(await real.user({ authorization: `Bearer ${person.session}` })).toEqual({
      userId: person.accountId,
      session: { sessionId: expect.any(String), provenAt: expect.any(Number) },
    });
    expect(await real.user({ authorization: "Bearer not-a-real-session-token" })).toBeNull();
    expect(await real.user({ authorization: `Basic ${person.session}` })).toBeNull();
    expect(await real.user({})).toBeNull();
    expect(await real.staff({ authorization: `Bearer ${person.session}` })).toBeNull();
    const both = either(testAuthenticator(), real);
    expect(both.modes).toEqual(["test"]);
    expect(await both.user({ "x-test-user": "user_1" })).toEqual({ userId: "user_1", test: true });
    expect(await both.user({ authorization: `Bearer ${person.session}` })).toMatchObject({ userId: person.accountId });
    expect(await both.staff({ "x-test-staff": "s_1:finance" })).toEqual({ staffId: "s_1", role: "finance" });
  });
});

describe("review of #64: limits across codes, keys, races and least privilege", () => {
  it("hashes the PIN with Argon2id as configured: 19 MiB, two passes, one lane, the server secret", async () => {
    const salt = Buffer.alloc(16, 7);
    const expected = argon2Sync("argon2id", {
      message: "583920",
      nonce: salt,
      secret: Buffer.from("k".repeat(32)),
      memory: 19_456,
      passes: 2,
      parallelism: 1,
      tagLength: 32,
    });
    expect((await hashPin("583920", salt, "k".repeat(32))).equals(expected)).toBe(true);
    expect((await hashPin("583920", salt, "j".repeat(32))).equals(expected)).toBe(false);
  });

  it("counts wrong PINs sent at the same moment one by one, so a burst cannot get more tries", async () => {
    const person = await account();
    const burst = await Promise.all(Array.from({ length: 5 }, () => signInOnDevice(context(), { device: person.device ?? "", pin: "000001" })));
    expect(burst.filter((r) => !r.ok && r.error.code === "PIN_LOCKED")).toHaveLength(1);
    const row = (await db.app.query("SELECT pin_failures FROM app.accounts WHERE id = $1", [person.accountId])).rows[0];
    expect(row.pin_failures).toBe(5);
  });

  it("counts wrong codes sent at the same moment, and stops a number after five wrong in a day from one network", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const first = value(await sendCode(context(), { phone: number }));
    const wrong = sms.lastCodeTo(number) === "000000" ? "000001" : "000000";
    await Promise.all(Array.from({ length: 5 }, () => verifyCode(context(), { challengeId: first.challengeId, code: wrong })));
    expect((await db.app.query("SELECT tries FROM app.phone_codes WHERE id = $1", [first.challengeId])).rows[0].tries).toBe(LIMITS.wrongCodesPerDay);
    // Five wrong today: no new code, and a code already sent cannot be tried either.
    clock.now += 2 * MINUTE;
    expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "TOO_MANY_CODES" });
    // A fresh code, made as sendCode would (keyed with the kit's accounts key), still cannot be tried today.
    const fresh = await db.owner.query(
      "INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at) VALUES ('test', $1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0)) RETURNING id",
      [number, createHmac("sha256", "a".repeat(64)).update("code:135790").digest("hex"), clock.now + 10 * MINUTE, clock.now],
    );
    expect(failure(await verifyCode(context(), { challengeId: fresh.rows[0].id, code: "135790" }))).toEqual({ code: "TOO_MANY_CODES" });
  });

  it("sends at most five codes a day to a number, and a ceiling an hour for all numbers together", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    for (let n = 0; n < LIMITS.codesPerDay; n += 1) {
      value(await sendCode(context(), { phone: number }));
      clock.now += 21 * MINUTE;
    }
    expect(failure(await sendCode(context(), { phone: number }))).toEqual({ code: "TOO_MANY_CODES" });
    clock.now += 2 * HOUR;
    const holder = await account();
    clock.now += 2 * HOUR;
    await db.owner.query(
      `INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at)
       SELECT 'test', '+2519' || lpad(n::text, 8, '0'), repeat('a', 64), to_timestamp($1 / 1000.0), to_timestamp($1 / 1000.0) FROM generate_series(1, $2) n`,
      [clock.now, LIMITS.codesPerHourAll],
    );
    // Past the ceiling, a number without an account is answered as always, but nothing is sent (audit S4): refusing it
    // alone would tell who has an account.
    const unknown = phone();
    const held = value(await sendCode(context(), { phone: unknown }));
    expect(held.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sms.lastCodeTo(unknown)).toBeNull();
    const row = await db.app.query("SELECT withheld FROM app.phone_codes WHERE id = $1", [held.challengeId]);
    expect(row.rows[0].withheld).toBe(true);
    const recorded = await db.app.query("SELECT event FROM app.auth_events WHERE account_id IS NULL ORDER BY id DESC LIMIT 1");
    expect(recorded.rows[0].event).toBe("code_withheld");
    // A withheld code was never sent, so even its right digits are wrong; the try counts as any other (review of #198).
    const guessed = await db.owner.query(
      "INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at, withheld) VALUES ('test', $1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), true) RETURNING id",
      [phone(), createHmac("sha256", "a".repeat(64)).update("code:135790").digest("hex"), clock.now + 10 * MINUTE, clock.now],
    );
    expect(failure(await verifyCode(context(), { challengeId: guessed.rows[0].id, code: "135790" }))).toEqual({ code: "CODE_WRONG", triesLeft: 4 });
    // Someone who has an account still gets their code, so a flood of new numbers cannot stop everyone signing in; the
    // code that reaches them is the one for this challenge.
    const sent = value(await sendCode(context(), { phone: holder.number }));
    const proven = value(await verifyCode(context(), { challengeId: sent.challengeId, code: sms.lastCodeTo(holder.number) ?? "" }));
    expect(proven.hasAccount).toBe(true);
    // Past the ceiling, theirs is answered without waiting for the provider: a failed send does not say they have an
    // account where a withheld code would have answered at once (review of #198).
    clock.now += 2 * MINUTE;
    sms.failing = true;
    try {
      expect(value(await sendCode(context(), { phone: holder.number })).challengeId).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      sms.failing = false;
    }
    clock.now += 2 * HOUR;
  });

  it("counts codes for a number by the network that asked, so someone who knows only the number cannot lock its owner out", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const outsider = "198.51.100.7";
    // The outsider asks for codes all day, and enters wrong ones (fewer than would stop them sooner).
    for (let n = 0; n < LIMITS.codesPerDay; n += 1) {
      const { challengeId } = value(await sendCode(context(), { phone: number, sender: outsider }));
      if (n < 1)
        for (let t = 0; t < LIMITS.wrongCodesPerDay - 1; t += 1)
          await verifyCode(context(), { challengeId, code: sms.lastCodeTo(number) === "000000" ? "000001" : "000000" });
      clock.now += 21 * MINUTE;
    }
    expect(failure(await sendCode(context(), { phone: number, sender: outsider }))).toEqual({ code: "TOO_MANY_CODES" });
    // The owner, from their own network, still gets a code and can use it.
    const owner = value(await sendCode(context(), { phone: number, sender: "203.0.113.5" }));
    const proven = value(await verifyCode(context(), { challengeId: owner.challengeId, code: sms.lastCodeTo(number) ?? "" }));
    expect(proven.proof.length).toBeGreaterThan(20);
    // So does someone whose address the web app could not name: their own group.
    clock.now += 2 * MINUTE;
    value(await sendCode(context(), { phone: number }));
  });

  it("stops wrong codes from one network without stopping the owner, and holds every network together to a day's cap", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const wrongFrom = async (sender: string) => {
      const { challengeId } = value(await sendCode(context(), { phone: number, sender }));
      const wrong = sms.lastCodeTo(number) === "000000" ? "000001" : "000000";
      for (let t = 0; t < 5; t += 1) await verifyCode(context(), { challengeId, code: wrong });
      clock.now += 2 * MINUTE;
    };
    // Five wrong from one network: no more codes, and no more tries, from there today.
    await wrongFrom("198.51.100.8");
    expect(failure(await sendCode(context(), { phone: number, sender: "198.51.100.8" }))).toEqual({ code: "TOO_MANY_CODES" });
    const owner = value(await sendCode(context(), { phone: number, sender: "203.0.113.6" }));
    value(await verifyCode(context(), { challengeId: owner.challengeId, code: sms.lastCodeTo(number) ?? "" }));
    // Fifty wrong from anyone in a day stops the number from everywhere: a ceiling on guessing, which takes ten
    // networks to reach (review of #198).
    clock.now += 2 * MINUTE;
    const others = Array.from({ length: LIMITS.wrongCodesPerDayAnyone / LIMITS.wrongCodesPerDay - 1 }, (_, n) => `198.51.100.${9 + n}`);
    for (const sender of others.slice(0, -1)) await wrongFrom(sender);
    const late = value(await sendCode(context(), { phone: number, sender: "203.0.113.6" }));
    const lateCode = sms.lastCodeTo(number) ?? "";
    await wrongFrom(others.at(-1) as string);
    // Fifty now: a code already sent cannot be used, and no network gets a new one today.
    expect(failure(await verifyCode(context(), { challengeId: late.challengeId, code: lateCode }))).toEqual({ code: "TOO_MANY_CODES" });
    expect(failure(await sendCode(context(), { phone: number, sender: "203.0.113.7" }))).toEqual({ code: "TOO_MANY_CODES" });
  });

  it("sends at most forty codes a day to one number, however many networks ask", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    for (let n = 0; n < LIMITS.codesPerDayAnyone; n += 1) {
      value(await sendCode(context(), { phone: number, sender: `198.51.100.${20 + n}` }));
      clock.now += MINUTE;
    }
    expect(failure(await sendCode(context(), { phone: number, sender: "198.51.100.99" }))).toEqual({ code: "TOO_MANY_CODES" });
    clock.now += 2 * HOUR;
  });

  it("rotates the accounts key without locking anyone out: the old key is accepted and the PIN made again", async () => {
    const person = await account();
    const rotated = {
      secrets: { handoverCode: "h".repeat(32), payoutFingerprint: "f".repeat(32), accounts: "b".repeat(64), accountsPrevious: "a".repeat(64) },
    };
    const stored = async () => (await db.app.query("SELECT pin_hash FROM app.accounts WHERE id = $1", [person.accountId])).rows[0].pin_hash as Buffer;
    const before = await stored();
    value(await signInOnDevice(context(rotated), { device: person.device ?? "", pin: person.pin }));
    expect((await stored()).equals(before)).toBe(false);
    value(
      await signInOnDevice(context({ secrets: { handoverCode: "h".repeat(32), payoutFingerprint: "f".repeat(32), accounts: "b".repeat(64) } }), {
        device: person.device ?? "",
        pin: person.pin,
      }),
    );
    // A wrong PIN under rotation is only wrong.
    expect(failure(await signInOnDevice(context(rotated), { device: person.device ?? "", pin: "000001" }))).toMatchObject({ code: "PIN_WRONG" });
  });

  it("records which key made each PIN, so a rotation can be seen through before the old key is dropped", async () => {
    const person = await account();
    const row = async () => (await db.app.query("SELECT pin_key FROM app.accounts WHERE id = $1", [person.accountId])).rows[0].pin_key as string;
    expect(await row()).toBe(keyFingerprint("a".repeat(64)));
    expect(keyFingerprint("a".repeat(64))).toMatch(/^[0-9a-f]{16}$/);
    const rotated = context({
      secrets: { handoverCode: "h".repeat(32), payoutFingerprint: "f".repeat(32), accounts: "e".repeat(64), accountsPrevious: "a".repeat(64) },
    });
    const before = await pinsOnOtherKeys(rotated);
    expect(before).toBeGreaterThan(0);
    value(await signInOnDevice(rotated, { device: person.device ?? "", pin: person.pin }));
    expect(await row()).toBe(keyFingerprint("e".repeat(64)));
    expect(await pinsOnOtherKeys(rotated)).toBe(before - 1);
  });

  it("records the key of a PIN made before keys were recorded, once it is used with the current key", async () => {
    const person = await account();
    await db.owner.query("UPDATE app.accounts SET pin_key = NULL WHERE id = $1", [person.accountId]);
    value(await signInOnDevice(context(), { device: person.device ?? "", pin: person.pin }));
    expect((await db.app.query("SELECT pin_key FROM app.accounts WHERE id = $1", [person.accountId])).rows[0].pin_key).toBe(keyFingerprint("a".repeat(64)));
  });

  it("judges the PIN under the lock when its lock ended after the first look, and counts a wrong one (review of #199)", async () => {
    const person = await account();
    const device = person.device ?? "";
    for (let n = 0; n < LIMITS.pinLockAfter; n += 1) await signInOnDevice(context(), { device, pin: "000001" });
    // The first look sees the PIN locked; the lock ends before the row is locked.
    const pool = db.app;
    const ending = {
      connect: () => pool.connect(),
      query: async (text: string, values?: unknown[]) => {
        const result = await pool.query(text, values);
        if (text.startsWith("SELECT pin_hash, pin_salt, pin_blocked")) clock.now += LIMITS.pinLockMinutes * MINUTE + 1;
        return result;
      },
    } as unknown as typeof pool;
    expect(failure(await signInOnDevice(context({ pool: ending }), { device, pin: "000001" }))).toEqual({ code: "PIN_WRONG", triesLeft: 4 });
    expect((await db.app.query("SELECT pin_failures FROM app.accounts WHERE id = $1", [person.accountId])).rows[0].pin_failures).toBe(6);
    // Now unlocked: the right PIN works.
    value(await signInOnDevice(context(), { device, pin: person.pin }));
  });

  it("refuses a device revoked while its PIN was being checked", async () => {
    const person = await account();
    // The revoke lands between judging the PIN (no lock held) and the locked check of the device.
    const pool = db.app;
    const racing = {
      connect: () => pool.connect(),
      query: async (text: string, values?: unknown[]) => {
        const result = await pool.query(text, values);
        if (text.startsWith("SELECT pin_hash, pin_salt, pin_blocked"))
          await db.owner.query("UPDATE app.devices SET revoked_at = now() WHERE account_id = $1", [person.accountId]);
        return result;
      },
    } as unknown as typeof pool;
    expect(failure(await signInOnDevice(context({ pool: racing }), { device: person.device ?? "", pin: person.pin }))).toEqual({ code: "DEVICE_UNKNOWN" });
  });

  it("ends sessions whose device is revoked or whose PIN is blocked", async () => {
    const person = await account();
    expect(await sessionFor(context(), person.session)).not.toBeNull();
    await db.owner.query("UPDATE app.devices SET revoked_at = now() WHERE account_id = $1", [person.accountId]);
    expect(await sessionFor(context(), person.session)).toBeNull();
    const other = await account();
    await db.owner.query("UPDATE app.accounts SET pin_blocked = true WHERE id = $1", [other.accountId]);
    expect(await sessionFor(context(), other.session)).toBeNull();
  });

  it("makes the account once when two first sign-ins for a new number arrive together", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    const one = await prove(number);
    clock.now += 2 * MINUTE;
    const two = await prove(number);
    const both = await Promise.all([
      signInWithProof(context(), { proof: one.proof, pin: "583920" }),
      signInWithProof(context(), { proof: two.proof, pin: "583920" }),
    ]);
    expect(both.map((r) => r.ok)).toEqual([true, true]);
    const ids = both.map((r) => (r.ok ? r.value.accountId : ""));
    expect(ids[0]).toBe(ids[1]);
    expect(both.filter((r) => r.ok && r.value.created)).toHaveLength(1);
  });

  it("forgets codes after thirty days, and the application cannot change who an account, device or session is", async () => {
    clock.now += 2 * HOUR;
    const number = phone();
    value(await sendCode(context(), { phone: number }));
    clock.now += LIMITS.keepCodesDays * 24 * HOUR + 1;
    expect(await forgetOldCodes(context(), 10_000)).toBeGreaterThan(0);
    expect((await db.app.query("SELECT count(*)::int AS n FROM app.phone_codes WHERE phone = $1", [number])).rows[0].n).toBe(0);
    const person = await account();
    for (const sql of [
      "UPDATE app.accounts SET phone = '+251911000000' WHERE id = $1",
      "UPDATE app.sessions SET account_id = account_id WHERE account_id = $1",
      "UPDATE app.devices SET token_hash = token_hash WHERE account_id = $1",
    ])
      await expect(db.app.query(sql, [person.accountId]), sql).rejects.toThrow(/permission denied/);
  });

  it("takes a real session before the test header, and the test header never names a real account", async () => {
    const person = await account();
    const both = either(testAuthenticator(), sessionAuthenticator(context()));
    expect(await both.user({ "x-test-user": "user_1", authorization: `Bearer ${person.session}` })).toMatchObject({ userId: person.accountId });
    expect(await both.user({ "x-test-user": person.accountId })).toBeNull();
  });
});
