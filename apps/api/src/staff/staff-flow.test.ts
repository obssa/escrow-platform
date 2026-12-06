import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SoftAuthenticator } from "../../test/authenticator.js";
import { createKit, failure, HOUR, value } from "../../test/kit.js";
import { sessionAuthenticator } from "../accounts/authenticator.js";
import { buildServer } from "../http/server.js";
import { allMigrations } from "../platform/migrations.js";
import { inviteCommand } from "./invite-command.js";
import {
  enrol,
  enrolOptions,
  forgetOldStaffChallenges,
  inviteStaff,
  STAFF_LIMITS,
  staffSessionFor,
  staffSignIn,
  staffSignInOptions,
  staffSignOut,
  staffStepUp,
  staffStepUpOptions,
} from "./staff-flow.js";

/** Staff sign-in (R2 step 9, docs/adr/0005-sign-in.md, section 4): invitations and passkeys, with real signatures. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context } = kit;
const MINUTE = 60_000;
const OFFICE = "http://localhost:5174";
const WEB = "http://localhost:5173";

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** A staff member invited and enrolled, with their passkey and first session. */
async function enrolled(role: "administrator" | "finance" | "support" = "finance") {
  clock.now += HOUR;
  const { staffId, invite } = value(await inviteStaff(context(), { name: "Hana Tesfaye", role, by: "server" }));
  const device = new SoftAuthenticator(OFFICE, "localhost");
  const { challengeId, options } = value(await enrolOptions(context(), { invite }));
  const signedIn = value(await enrol(context(), { invite, challengeId, response: device.register(options) }));
  return { staffId, invite, device, signedIn };
}

async function signIn(device: SoftAuthenticator, change: Parameters<SoftAuthenticator["authenticate"]>[1] = {}) {
  const { challengeId, options } = await staffSignInOptions(context());
  return staffSignIn(context(), { challengeId, response: device.authenticate(options, change) });
}

const events = async (staffId: string): Promise<string[]> =>
  (await db.app.query("SELECT event FROM app.staff_events WHERE staff_id = $1 ORDER BY id", [staffId])).rows.map((row) => row.event as string);

describe("inviting staff and making their passkey", () => {
  it("makes the passkey on the invitation, with the person verified, and signs them in", async () => {
    const { staffId, invite } = value(await inviteStaff(context(), { name: "  Abebe Kebede ", role: "support", by: "server" }));
    const { challengeId, options, name, role } = value(await enrolOptions(context(), { invite }));
    expect({ name, role }).toEqual({ name: "Abebe Kebede", role: "support" });
    expect(options.rp).toEqual({ name: "Escrow back office", id: "localhost" });
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const device = new SoftAuthenticator(OFFICE, "localhost");
    const signedIn = value(await enrol(context(), { invite, challengeId, response: device.register(options) }));
    expect(signedIn).toMatchObject({ staffId, name: "Abebe Kebede", role: "support" });
    expect(await staffSessionFor(context(), signedIn.session)).toMatchObject({ staffId, name: "Abebe Kebede", role: "support" });
    expect(await events(staffId)).toEqual(["invited", "enrolled", "signed_in"]);
    // Only hashes are kept.
    const kept = await db.app.query("SELECT token_hash FROM app.staff_invites WHERE staff_id = $1", [staffId]);
    expect(kept.rows[0]?.token_hash).not.toBe(invite);
  });

  it("refuses an invitation used, expired, wrong, or for someone disabled", async () => {
    const { invite } = await enrolled();
    expect(failure(await enrolOptions(context(), { invite }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await enrolOptions(context(), { invite: "x".repeat(43) }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await enrolOptions(context(), { invite: "short" }))).toEqual({ code: "INVITE_INVALID" });

    const late = value(await inviteStaff(context(), { name: "Late", role: "support", by: "server" }));
    clock.now += STAFF_LIMITS.inviteHours * HOUR + MINUTE;
    expect(failure(await enrolOptions(context(), { invite: late.invite }))).toEqual({ code: "INVITE_INVALID" });

    const gone = value(await inviteStaff(context(), { name: "Gone", role: "support", by: "server" }));
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [gone.staffId]);
    expect(failure(await enrolOptions(context(), { invite: gone.invite }))).toEqual({ code: "INVITE_INVALID" });
  });

  it("refuses a bad name or role", async () => {
    expect(failure(await inviteStaff(context(), { name: "  ", role: "support", by: "server" }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await inviteStaff(context(), { name: "x".repeat(101), role: "support", by: "server" }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await inviteStaff(context(), { name: "Someone", role: "owner" as never, by: "server" }))).toEqual({ code: "INVALID_REQUEST" });
  });

  it("refuses a passkey made on the web app, without the person verified, or with another invitation's challenge", async () => {
    clock.now += HOUR;
    const { staffId, invite } = value(await inviteStaff(context(), { name: "Careful", role: "finance", by: "server" }));
    const other = value(await inviteStaff(context(), { name: "Other", role: "finance", by: "server" }));
    const device = new SoftAuthenticator(OFFICE, "localhost");

    const first = value(await enrolOptions(context(), { invite }));
    expect(failure(await enrol(context(), { invite, challengeId: first.challengeId, response: device.register(first.options, { origin: WEB }) }))).toEqual({
      code: "PASSKEY_REFUSED",
    });
    // The challenge is used up even when refused.
    expect(failure(await enrol(context(), { invite, challengeId: first.challengeId, response: device.register(first.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const second = value(await enrolOptions(context(), { invite }));
    expect(
      failure(await enrol(context(), { invite, challengeId: second.challengeId, response: device.register(second.options, { verified: false }) })),
    ).toEqual({ code: "PASSKEY_REFUSED" });
    const theirs = value(await enrolOptions(context(), { invite: other.invite }));
    expect(failure(await enrol(context(), { invite, challengeId: theirs.challengeId, response: device.register(theirs.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    expect(failure(await enrol(context(), { invite, challengeId: "not-a-uuid", response: device.register(theirs.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const third = value(await enrolOptions(context(), { invite }));
    clock.now += STAFF_LIMITS.challengeMinutes * MINUTE + 1;
    expect(failure(await enrol(context(), { invite, challengeId: third.challengeId, response: device.register(third.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    // The invitation still works after all that.
    const fourth = value(await enrolOptions(context(), { invite }));
    value(await enrol(context(), { invite, challengeId: fourth.challengeId, response: device.register(fourth.options) }));
    expect(await events(staffId)).toContain("passkey_refused");
  });

  it("does not keep the same passkey twice", async () => {
    const { device } = await enrolled();
    clock.now += HOUR;
    const { invite } = value(await inviteStaff(context(), { name: "Second", role: "support", by: "server" }));
    const { challengeId, options } = value(await enrolOptions(context(), { invite }));
    expect(failure(await enrol(context(), { invite, challengeId, response: device.register(options) }))).toEqual({ code: "PASSKEY_REFUSED" });
  });
});

describe("signing staff in", () => {
  it("signs in with the passkey, and the session names who and in what role", async () => {
    const { staffId, device } = await enrolled("administrator");
    const signedIn = value(await signIn(device));
    expect(signedIn).toMatchObject({ staffId, role: "administrator" });
    const auth = sessionAuthenticator(context());
    expect(await auth.staff({ authorization: `Bearer ${signedIn.session}` })).toMatchObject({ staffId, role: "administrator", name: "Hana Tesfaye" });
    // A staff session is not a customer's, and a customer route does not take it.
    expect(await auth.user({ authorization: `Bearer ${signedIn.session}` })).toBeNull();
  });

  it("refuses a passkey from another site, an unknown one, one without the person verified, or an old challenge", async () => {
    const { staffId, device } = await enrolled();
    expect(failure(await signIn(device, { origin: WEB }))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(failure(await signIn(device, { verified: false }))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(failure(await signIn(new SoftAuthenticator(OFFICE, "localhost")))).toEqual({ code: "PASSKEY_REFUSED" });
    // An impostor key under the staff member's passkey id.
    const impostor = new SoftAuthenticator(OFFICE, "localhost", device.credentialId);
    impostor.counter = 100;
    expect(failure(await signIn(impostor))).toEqual({ code: "PASSKEY_REFUSED" });
    const { challengeId, options } = await staffSignInOptions(context());
    clock.now += STAFF_LIMITS.challengeMinutes * MINUTE + 1;
    expect(failure(await staffSignIn(context(), { challengeId, response: device.authenticate(options) }))).toEqual({ code: "CHALLENGE_EXPIRED" });
    expect(failure(await staffSignIn(context(), { challengeId: "nope", response: device.authenticate(options) }))).toEqual({ code: "CHALLENGE_EXPIRED" });
    expect(await events(staffId)).toContain("passkey_refused");
  });

  it("does not sign in someone disabled, and ends their sessions at once", async () => {
    const { staffId, device, signedIn } = await enrolled();
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [staffId]);
    expect(await staffSessionFor(context(), signedIn.session)).toBeNull();
    expect(failure(await signIn(device))).toEqual({ code: "PASSKEY_REFUSED" });
  });

  it("ends a session 30 minutes unused or 8 hours after it began, and on signing out", async () => {
    const { device } = await enrolled();
    const idle = value(await signIn(device));
    clock.now += STAFF_LIMITS.sessionIdleMinutes * MINUTE + 1;
    expect(await staffSessionFor(context(), idle.session)).toBeNull();

    const busy = value(await signIn(device));
    for (let n = 0; n < 16; n += 1) {
      clock.now += 29 * MINUTE;
      expect(await staffSessionFor(context(), busy.session)).not.toBeNull();
    }
    clock.now += 29 * MINUTE;
    expect(await staffSessionFor(context(), busy.session)).toBeNull();

    const ended = value(await signIn(device));
    const found = await staffSessionFor(context(), ended.session);
    await staffSignOut(context(), { staffId: ended.staffId, sessionId: found?.sessionId ?? "" });
    expect(await staffSessionFor(context(), ended.session)).toBeNull();
    expect(await staffSessionFor(context(), "short")).toBeNull();
  });

  it("works only in its own mode", async () => {
    const { signedIn } = await enrolled();
    expect(await staffSessionFor(context({ mode: "live" }), signedIn.session)).toBeNull();
  });

  it("forgets a challenge an hour after it expires", async () => {
    clock.now += 3 * HOUR;
    // Those left by the tests above go first.
    await forgetOldStaffChallenges(context(), 10_000);
    await staffSignInOptions(context());
    clock.now += 30 * MINUTE;
    expect(await forgetOldStaffChallenges(context(), 10_000)).toBe(0);
    clock.now += 40 * MINUTE;
    expect(await forgetOldStaffChallenges(context(), 10_000)).toBe(1);
  });
});

describe("the invite command on the server", () => {
  const env = () => ({
    DATABASE_URL: db.appUri,
    HANDOVER_CODE_SECRET: "h".repeat(32),
    ACCOUNTS_SECRET: "a".repeat(32),
    PAYOUT_FINGERPRINT_SECRET: "f".repeat(32),
  });

  it("invites the first administrator and prints a one-time link to the back office", async () => {
    // As on a new server: no administrator yet (the earlier tests made some).
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE role = 'administrator' AND disabled_at IS NULL");
    const lines: string[] = [];
    expect(await inviteCommand(["--name", "Almaz Bekele", "--role", "administrator"], env(), (line) => lines.push(line))).toBe(0);
    expect(lines[0]).toBe("Invited Almaz Bekele as administrator. This link works once, for 24 hours:");
    const invite = new URLSearchParams(new URL(lines[1] ?? "").hash.slice(1)).get("invite") ?? "";
    expect(lines[1]).toMatch(/^http:\/\/localhost:5174\/enrol#invite=[A-Za-z0-9_-]{43}$/);
    clock.now = Date.now();
    expect(value(await enrolOptions(context(), { invite }))).toMatchObject({ name: "Almaz Bekele", role: "administrator" });
  });

  it("refuses once an administrator exists, unless told it is a recovery, which is recorded (review of #74)", async () => {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    expect(await inviteCommand(["--name", "Second Admin", "--role", "administrator"], env(), print)).toBe(3);
    expect(await inviteCommand(["--name", "Some Support", "--role", "support"], env(), print)).toBe(3);
    expect(lines[0]).toContain("Staff page");
    expect(await inviteCommand(["--name", "Recovered Admin", "--role", "administrator", "--recovery"], env(), print)).toBe(0);
    const made = await db.app.query("SELECT created_by FROM app.staff WHERE name = 'Recovered Admin'");
    expect(made.rows.map((row) => row.created_by)).toEqual(["server-recovery"]);
  });

  it("says how to use it when the name or role is missing or wrong, and what is wrong with the settings", async () => {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    expect(await inviteCommand(["--name", "X"], env(), print)).toBe(2);
    expect(await inviteCommand(["--name", "X", "--role", "owner"], env(), print)).toBe(2);
    expect(await inviteCommand(["--nope"], env(), print)).toBe(2);
    expect(await inviteCommand(["--name", " ", "--role", "support", "--recovery"], env(), print)).toBe(2);
    expect(lines.filter((line) => line.startsWith("Usage:"))).toHaveLength(3);
    expect(await inviteCommand(["--name", "X", "--role", "support"], {}, print)).toBe(1);
    expect(lines.some((line) => line.startsWith("DATABASE_URL"))).toBe(true);
  });
});

describe("review of #76: one staff session at a time", () => {
  it("ends the session before when they sign in again, here or on another browser", async () => {
    const { device, signedIn: first } = await enrolled("support");
    const again = value(await signIn(device));
    expect(await staffSessionFor(context(), first.session)).toBeNull();
    expect(await staffSessionFor(context(), again.session)).not.toBeNull();
  });
});

describe("staff confirm with their passkey before an action that moves money (security review, 1 Dec 2026)", () => {
  it("refuses such an action until they confirm, then allows it for five minutes, and never asks to pause payouts", async () => {
    const { staffId, device, signedIn } = await enrolled("administrator");
    const app = buildServer({ ctx: context(), auth: sessionAuthenticator(context()) });
    const as = (method: "POST" | "PUT", url: string, body?: unknown) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${signedIn.session}`, "idempotency-key": `k-${Math.random()}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    try {
      // Pausing is the emergency stop: never delayed. Switching payouts on again asks.
      expect((await as("PUT", "/v1/staff/switches/payouts-paused", { paused: true })).statusCode).toBe(200);
      const on = await as("PUT", "/v1/staff/switches/payouts-paused", { paused: false });
      expect([on.statusCode, JSON.parse(on.body).code]).toEqual([403, "STAFF_STEP_UP_NEEDED"]);
      // The same for new payments.
      expect((await as("PUT", "/v1/staff/switches/funding-paused", { paused: true })).statusCode).toBe(200);
      expect(JSON.parse((await as("PUT", "/v1/staff/switches/funding-paused", { paused: false })).body).code).toBe("STAFF_STEP_UP_NEEDED");
      expect(JSON.parse((await as("POST", "/v1/staff/payouts/00000000-0000-0000-0000-000000000000/approve")).body).code).toBe("STAFF_STEP_UP_NEEDED");

      // Confirmed with their own passkey: allowed, and the session remembers it for five minutes.
      const { challengeId, options } = await staffStepUpOptions(context(), staffId);
      expect(options.allowCredentials?.map((c) => c.id)).toEqual([Buffer.from(device.credentialId).toString("base64url")]);
      value(
        await staffStepUp(
          context(),
          { staffId, sessionId: (await staffSessionFor(context(), signedIn.session))?.sessionId ?? "" },
          {
            challengeId,
            response: device.authenticate(options),
          },
        ),
      );
      expect((await as("PUT", "/v1/staff/switches/payouts-paused", { paused: false })).statusCode).toBe(200);
      expect((await as("PUT", "/v1/staff/switches/funding-paused", { paused: false })).statusCode).toBe(200);
      expect(await events(staffId)).toContain("stepped_up");
      clock.now += STAFF_LIMITS.stepUpMinutes * MINUTE + 1;
      // The session is still open (used within the last half hour), but the confirmation has run out.
      expect(JSON.parse((await as("PUT", "/v1/staff/switches/payouts-paused", { paused: false })).body).code).toBe("STAFF_STEP_UP_NEEDED");
    } finally {
      await app.close();
    }
  });

  it("takes only their own passkey, in their own session, on a fresh challenge", async () => {
    // The other first: each enrolment moves the clock on, and theirs must not idle out this session.
    const other = await enrolled("finance");
    const { staffId, device, signedIn } = await enrolled("finance");
    const sessionId = (await staffSessionFor(context(), signedIn.session))?.sessionId ?? "";
    // Someone else's passkey is refused, and recorded.
    const first = await staffStepUpOptions(context(), staffId);
    expect(
      failure(await staffStepUp(context(), { staffId, sessionId }, { challengeId: first.challengeId, response: other.device.authenticate(first.options) })),
    ).toEqual({
      code: "PASSKEY_REFUSED",
    });
    // The challenge is used up; another staff member's challenge is not theirs.
    expect(
      failure(await staffStepUp(context(), { staffId, sessionId }, { challengeId: first.challengeId, response: device.authenticate(first.options) })),
    ).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const theirs = await staffStepUpOptions(context(), other.staffId);
    expect(
      failure(await staffStepUp(context(), { staffId, sessionId }, { challengeId: theirs.challengeId, response: device.authenticate(theirs.options) })),
    ).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    // Without the person verified on the device, refused.
    const unverified = await staffStepUpOptions(context(), staffId);
    expect(
      failure(
        await staffStepUp(
          context(),
          { staffId, sessionId },
          { challengeId: unverified.challengeId, response: device.authenticate(unverified.options, { verified: false }) },
        ),
      ),
    ).toEqual({ code: "PASSKEY_REFUSED" });
    // A session that has ended cannot be confirmed.
    await staffSignOut(context(), { staffId, sessionId });
    const late = await staffStepUpOptions(context(), staffId);
    expect(
      failure(await staffStepUp(context(), { staffId, sessionId }, { challengeId: late.challengeId, response: device.authenticate(late.options) })),
    ).toEqual({
      code: "NO_SESSION",
    });
  });
});
