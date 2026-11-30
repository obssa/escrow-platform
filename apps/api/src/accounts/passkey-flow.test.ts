import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SoftAuthenticator } from "../../test/authenticator.js";
import { createKit, failure, HOUR, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { type SessionInfo, sendCode, sessionFor, signInWithProof, steppedUp, verifyCode } from "./account-flow.js";
import {
  addPasskey,
  forgetOldChallenges,
  listPasskeys,
  passkeyRegistrationOptions,
  passkeySignInOptions,
  removePasskey,
  signInWithPasskey,
} from "./passkey-flow.js";

/** Passkeys (R2 step 9, docs/adr/0005-sign-in.md), checked with real signatures from a software authenticator. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, sms } = kit;
const MINUTE = 60_000;
const ORIGIN = "http://localhost:5173";
let serial = 0;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** A new account signed in by its PIN, with its session. */
async function person(): Promise<{ accountId: string; session: SessionInfo }> {
  clock.now += 2 * HOUR;
  const phone = `+2519${String(40_000_000 + ++serial * 7_919).slice(-8)}`;
  const { challengeId } = value(await sendCode(context(), { phone }));
  const { proof } = value(await verifyCode(context(), { challengeId, code: sms.lastCodeTo(phone) ?? "" }));
  const signedIn = value(await signInWithProof(context(), { proof, pin: "583920" }));
  return { accountId: signedIn.accountId, session: (await sessionFor(context(), signedIn.session)) as SessionInfo };
}

/** A person with a passkey added. */
async function withPasskey() {
  const someone = await person();
  const device = new SoftAuthenticator(ORIGIN, "localhost");
  const { challengeId, options } = await passkeyRegistrationOptions(context(), someone.session);
  value(await addPasskey(context(), someone.session, { challengeId, response: device.register(options) }));
  return { ...someone, device };
}

const events = async (accountId: string): Promise<string[]> =>
  (await db.app.query("SELECT event FROM app.auth_events WHERE account_id = $1 ORDER BY id", [accountId])).rows.map((row) => row.event as string);

describe("adding a passkey", () => {
  it("keeps the public key of a passkey made with the person verified, named on the device by the hidden number", async () => {
    const someone = await person();
    const { challengeId, options } = await passkeyRegistrationOptions(context(), someone.session);
    expect(options.rp).toEqual({ name: "Escrow", id: "localhost" });
    expect(options.user.name).toMatch(/^Escrow 09•• ••• \d{3}$/);
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const device = new SoftAuthenticator(ORIGIN, "localhost");
    const added = value(await addPasskey(context(), someone.session, { challengeId, response: device.register(options) }));
    expect((await listPasskeys(context(), someone.session)).map((p) => p.id)).toEqual([added.passkeyId]);
    expect(await events(someone.accountId)).toContain("passkey_added");
    // The same passkey is not offered to be made again.
    const again = await passkeyRegistrationOptions(context(), someone.session);
    expect(again.options.excludeCredentials?.map((c) => c.id)).toEqual([device.id]);
  });

  it("refuses a challenge used twice, too old, or made for someone else, and a key made elsewhere or without the person verified", async () => {
    const someone = await person();
    const other = await person();
    const device = () => new SoftAuthenticator(ORIGIN, "localhost");
    const fresh = () => passkeyRegistrationOptions(context(), someone.session);

    const first = await fresh();
    const made = device();
    value(await addPasskey(context(), someone.session, { challengeId: first.challengeId, response: made.register(first.options) }));
    expect(failure(await addPasskey(context(), someone.session, { challengeId: first.challengeId, response: device().register(first.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const theirs = await passkeyRegistrationOptions(context(), other.session);
    expect(failure(await addPasskey(context(), someone.session, { challengeId: theirs.challengeId, response: device().register(theirs.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const late = await fresh();
    clock.now += 5 * MINUTE + 1;
    expect(failure(await addPasskey(context(), someone.session, { challengeId: late.challengeId, response: device().register(late.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    expect(failure(await addPasskey(context(), someone.session, { challengeId: "not-an-id", response: device().register(late.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    const elsewhere = await fresh();
    expect(
      failure(
        await addPasskey(context(), someone.session, {
          challengeId: elsewhere.challengeId,
          response: device().register(elsewhere.options, { origin: "https://evil.example" }),
        }),
      ),
    ).toEqual({ code: "PASSKEY_REFUSED" });
    const unverified = await fresh();
    expect(
      failure(
        await addPasskey(context(), someone.session, {
          challengeId: unverified.challengeId,
          response: device().register(unverified.options, { verified: false }),
        }),
      ),
    ).toEqual({ code: "PASSKEY_REFUSED" });
    // The same key added twice is kept once.
    const twice = await fresh();
    expect(failure(await addPasskey(context(), someone.session, { challengeId: twice.challengeId, response: made.register(twice.options) }))).toEqual({
      code: "PASSKEY_REFUSED",
    });
    expect(await events(someone.accountId)).toContain("passkey_refused");
  });
});

describe("signing in with a passkey", () => {
  it("signs in with the person verified, trusts the device, and the session is proven by the passkey", async () => {
    const someone = await withPasskey();
    const { challengeId, options } = await passkeySignInOptions(context());
    expect(options).toMatchObject({ rpId: "localhost", userVerification: "required" });
    const signedIn = value(await signInWithPasskey(context(), { challengeId, response: someone.device.authenticate(options) }));
    expect([signedIn.accountId, typeof signedIn.device, signedIn.created]).toEqual([someone.accountId, "string", false]);
    expect(signedIn.label).toMatch(/^09•• ••• \d{3}$/);
    expect(await sessionFor(context(), signedIn.session)).toMatchObject({ accountId: someone.accountId });
    const proven = await db.app.query("SELECT proven_by FROM app.sessions WHERE account_id = $1 ORDER BY id DESC LIMIT 1", [someone.accountId]);
    expect(proven.rows[0].proven_by).toBe("passkey");
    // The counter it sent is kept, so a copy of the key that goes back is caught.
    const kept = await db.app.query("SELECT counter FROM app.passkeys WHERE account_id = $1", [someone.accountId]);
    expect(Number(kept.rows[0].counter)).toBe(someone.device.counter);
  });

  it("refuses a challenge used twice, a key it does not know, another site, the person not verified, and a counter that goes back", async () => {
    const someone = await withPasskey();
    const sign = async (change: Parameters<SoftAuthenticator["authenticate"]>[1] = {}, device = someone.device) => {
      const { challengeId, options } = await passkeySignInOptions(context());
      return signInWithPasskey(context(), { challengeId, response: device.authenticate(options, change) });
    };
    const once = await passkeySignInOptions(context());
    value(await signInWithPasskey(context(), { challengeId: once.challengeId, response: someone.device.authenticate(once.options) }));
    expect(failure(await signInWithPasskey(context(), { challengeId: once.challengeId, response: someone.device.authenticate(once.options) }))).toEqual({
      code: "CHALLENGE_EXPIRED",
    });
    expect(failure(await sign({}, new SoftAuthenticator(ORIGIN, "localhost")))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(failure(await sign({ origin: "https://evil.example" }))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(failure(await sign({ rpID: "evil.example" }))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(failure(await sign({ verified: false }))).toEqual({ code: "PASSKEY_REFUSED" });
    // A counter that does not go up past the one kept: a copied key.
    const kept = Number((await db.app.query("SELECT counter FROM app.passkeys WHERE account_id = $1", [someone.accountId])).rows[0].counter);
    someone.device.counter = kept - 1;
    expect(failure(await sign({ counterStep: 1 }))).toEqual({ code: "PASSKEY_REFUSED" });
    expect(await events(someone.accountId)).toContain("passkey_refused");
    // The real key, moving on, still works afterwards.
    someone.device.counter = kept + 5;
    value(await sign());
  });

  it("does not sign in an account whose PIN is blocked, nor with a removed passkey", async () => {
    const blocked = await withPasskey();
    await db.owner.query("UPDATE app.accounts SET pin_blocked = true WHERE id = $1", [blocked.accountId]);
    const first = await passkeySignInOptions(context());
    expect(failure(await signInWithPasskey(context(), { challengeId: first.challengeId, response: blocked.device.authenticate(first.options) }))).toEqual({
      code: "PIN_BLOCKED",
    });

    const someone = await withPasskey();
    const [passkey] = await listPasskeys(context(), someone.session);
    expect(failure(await removePasskey(context(), blocked.session, passkey?.id ?? ""))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await removePasskey(context(), someone.session, "nope"))).toEqual({ code: "NOT_FOUND" });
    value(await removePasskey(context(), someone.session, passkey?.id ?? ""));
    expect(await listPasskeys(context(), someone.session)).toEqual([]);
    const after = await passkeySignInOptions(context());
    expect(failure(await signInWithPasskey(context(), { challengeId: after.challengeId, response: someone.device.authenticate(after.options) }))).toEqual({
      code: "PASSKEY_REFUSED",
    });
    expect(await events(someone.accountId)).toContain("passkey_removed");
  });
});

describe("review of #71 and #72: what a passkey can and cannot do", () => {
  it("does not count signing in with a passkey as giving the PIN: money actions still ask for it", async () => {
    const someone = await withPasskey();
    const { challengeId, options } = await passkeySignInOptions(context());
    const signedIn = value(await signInWithPasskey(context(), { challengeId, response: someone.device.authenticate(options) }));
    const session = (await sessionFor(context(), signedIn.session)) as SessionInfo;
    expect(steppedUp(context(), session)).toBe(false);
  });

  it("refuses a signature made by another key under someone's passkey id", async () => {
    const someone = await withPasskey();
    const impostor = new SoftAuthenticator(ORIGIN, "localhost", someone.device.credentialId);
    impostor.counter = 100;
    const { challengeId, options } = await passkeySignInOptions(context());
    expect(failure(await signInWithPasskey(context(), { challengeId, response: impostor.authenticate(options) }))).toEqual({ code: "PASSKEY_REFUSED" });
  });

  it("accepts a synced passkey that always sends a counter of 0, again and again", async () => {
    const someone = await withPasskey();
    for (let n = 0; n < 3; n += 1) {
      const { challengeId, options } = await passkeySignInOptions(context());
      value(await signInWithPasskey(context(), { challengeId, response: someone.device.authenticate(options, { counterStep: 0 }) }));
    }
  });

  it("reuses this browser's trusted device of the same account, and trusts a new one otherwise", async () => {
    const someone = await withPasskey();
    const first = await passkeySignInOptions(context());
    const made = value(await signInWithPasskey(context(), { challengeId: first.challengeId, response: someone.device.authenticate(first.options) }));
    expect(typeof made.device).toBe("string");
    const again = await passkeySignInOptions(context());
    const reused = value(
      await signInWithPasskey(context(), { challengeId: again.challengeId, response: someone.device.authenticate(again.options), device: made.device ?? "" }),
    );
    expect(reused.device).toBeNull();
    // Another account's device is not reused.
    const other = await withPasskey();
    const third = await passkeySignInOptions(context());
    const theirs = value(
      await signInWithPasskey(context(), { challengeId: third.challengeId, response: other.device.authenticate(third.options), device: made.device ?? "" }),
    );
    expect(typeof theirs.device).toBe("string");
  });

  it("ends the sessions and revokes the devices a passkey started when it is removed", async () => {
    const someone = await withPasskey();
    const { challengeId, options } = await passkeySignInOptions(context());
    const signedIn = value(await signInWithPasskey(context(), { challengeId, response: someone.device.authenticate(options) }));
    const [passkey] = await listPasskeys(context(), someone.session);
    value(await removePasskey(context(), someone.session, passkey?.id ?? ""));
    expect(await sessionFor(context(), signedIn.session)).toBeNull();
    const device = await db.app.query("SELECT revoked_at FROM app.devices WHERE passkey_id = $1", [passkey?.id]);
    expect(device.rows.every((row) => row.revoked_at !== null)).toBe(true);
  });

  it("forgets a challenge an hour after it expires", async () => {
    clock.now += 3 * HOUR;
    // Those of the tests before are long expired: forgotten first.
    await forgetOldChallenges(context(), 10_000);
    await passkeySignInOptions(context());
    clock.now += 30 * MINUTE;
    expect(await forgetOldChallenges(context(), 10_000)).toBe(0);
    clock.now += 40 * MINUTE;
    expect(await forgetOldChallenges(context(), 10_000)).toBeGreaterThan(0);
  });
});
