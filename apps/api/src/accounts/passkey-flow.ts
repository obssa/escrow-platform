import { err, ok, type Result, unwrap } from "@escrow/domain";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { transact, transactAsPerson } from "../platform/db.js";
import { type AccountContext, LIMITS, openSession, record, type SessionInfo, type SignedIn, settled, sha256, shortLocks, trustDevice } from "./account-flow.js";

/**
 * Passkeys (docs/adr/0005-sign-in.md; docs/04, section 3: the primary way to sign in). The private key stays on the
 * person's device; the API keeps the key's id and public key and checks each signature over a one-time challenge,
 * with user verification (the fingerprint, face or device PIN) required. A passkey is added from a signed-in session
 * after the PIN is given again; it then signs in alone, on any device that holds it.
 */

const CHALLENGE_MINUTES = 5;
const MINUTE = 60_000;

type Purpose = "register" | "sign_in";

async function newChallenge(ctx: AccountContext, purpose: Purpose, accountId: string | null, challenge: string): Promise<string> {
  const now = ctx.now();
  const made = await ctx.pool.query(
    `INSERT INTO app.passkey_challenges (mode, account_id, purpose, challenge, expires_at, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}, ${TS(6)}) RETURNING id`,
    [ctx.mode, accountId, purpose, challenge, now + CHALLENGE_MINUTES * MINUTE, now],
  );
  return (made.rows[0] as { id: string }).id;
}

/** How the account is named on the person's own device, partly hidden: Escrow 09•• ••• 567. */
function accountLabel(phone: string): string {
  const local = `0${phone.replace(/^\+251/, "")}`;
  return `Escrow ${local.slice(0, 2)}•• ••• ${local.slice(-3)}`;
}

/* ---- Adding a passkey ---- */

/** What the browser needs to make a passkey for this account. Asked only after the PIN was given again (step-up). */
export async function passkeyRegistrationOptions(
  ctx: AccountContext,
  session: SessionInfo,
): Promise<{ readonly challengeId: string; readonly options: PublicKeyCredentialCreationOptionsJSON }> {
  const { account, existing } = unwrap(
    await transactAsPerson(ctx.pool, session.accountId, async (tx) =>
      ok({
        account: await tx.query("SELECT phone FROM app.accounts WHERE id = $1", [session.accountId]),
        existing: await tx.query("SELECT credential_id, transports FROM app.passkeys WHERE account_id = $1 AND removed_at IS NULL", [session.accountId]),
      }),
    ),
  );
  const options = await generateRegistrationOptions({
    rpName: ctx.passkeys.rpName,
    rpID: ctx.passkeys.rpID,
    userName: accountLabel((account.rows[0] as { phone: string }).phone),
    // The account's own id: no personal data on the device beyond the hidden number above.
    userID: Buffer.from(session.accountId.replaceAll("-", ""), "hex"),
    attestationType: "none",
    // A key this account already has is not made again on the same device.
    excludeCredentials: (existing.rows as { credential_id: string; transports: string[] }[]).map((row) => ({
      id: row.credential_id,
      transports: row.transports,
    })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return { challengeId: await newChallenge(ctx, "register", session.accountId, options.challenge), options };
}

export type PasskeyError = { readonly code: "CHALLENGE_EXPIRED" } | { readonly code: "PASSKEY_REFUSED" } | { readonly code: "PIN_BLOCKED" };

type ChallengeRow = { id: string; account_id: string | null; challenge: string };

/** Takes a challenge for its one use, under a lock: unused, unexpired, of this mode and purpose (and account). */
async function takeChallenge(
  tx: { query: (text: string, values?: unknown[]) => Promise<{ readonly rows: readonly unknown[] }> },
  ctx: AccountContext,
  challengeId: string,
  purpose: Purpose,
  accountId: string | null,
): Promise<ChallengeRow | null> {
  if (!UUID.test(challengeId)) return null;
  const found = await tx.query(
    `SELECT id, account_id, challenge FROM app.passkey_challenges
      WHERE id = $1 AND mode = $2 AND purpose = $3 AND account_id IS NOT DISTINCT FROM $4 AND used_at IS NULL AND expires_at > ${TS(5)} FOR UPDATE`,
    [challengeId, ctx.mode, purpose, accountId, ctx.now()],
  );
  const row = found.rows[0] as ChallengeRow | undefined;
  if (row === undefined) return null;
  await tx.query(`UPDATE app.passkey_challenges SET used_at = ${TS(2)} WHERE id = $1`, [row.id, ctx.now()]);
  return row;
}

/** Checks the new passkey's signature over the challenge and keeps its public key. */
export async function addPasskey(
  ctx: AccountContext,
  session: SessionInfo,
  input: { readonly challengeId: string; readonly response: RegistrationResponseJSON },
): Promise<Result<{ readonly passkeyId: string }, PasskeyError>> {
  const outcome = await transactAsPerson(ctx.pool, session.accountId, async (tx): Promise<Result<{ readonly passkeyId: string } | PasskeyError, never>> => {
    await shortLocks(tx);
    const challenge = await takeChallenge(tx, ctx, input.challengeId, "register", session.accountId);
    if (challenge === null) return ok({ code: "CHALLENGE_EXPIRED" });
    const checked = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: ctx.passkeys.origin,
      expectedRPID: ctx.passkeys.rpID,
      requireUserVerification: true,
    }).catch(() => ({ verified: false as const }));
    if (!checked.verified) {
      await record(tx, ctx, session.accountId, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    const { credential, credentialBackedUp } = checked.registrationInfo;
    const now = ctx.now();
    // The account's lock: a payout being sent to this person waits, and then sees this passkey (review of #81).
    await tx.query("SELECT 1 FROM app.accounts WHERE id = $1 FOR UPDATE", [session.accountId]);
    const added = await tx.query(
      `INSERT INTO app.passkeys (account_id, credential_id, public_key, counter, transports, backed_up, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, ${TS(7)}) ON CONFLICT (credential_id) DO NOTHING RETURNING id`,
      [session.accountId, credential.id, Buffer.from(credential.publicKey), credential.counter, credential.transports ?? [], credentialBackedUp, now],
    );
    const id = (added.rows[0] as { id: string } | undefined)?.id;
    if (id === undefined) return ok({ code: "PASSKEY_REFUSED" });
    await record(tx, ctx, session.accountId, "passkey_added");
    return ok({ passkeyId: id });
  });
  return settled<{ readonly passkeyId: string }, PasskeyError>(outcome);
}

/* ---- Signing in with a passkey ---- */

/** A challenge for signing in. Any passkey of this site may answer it: the person picks theirs on the device. */
export async function passkeySignInOptions(
  ctx: AccountContext,
): Promise<{ readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON }> {
  const options = await generateAuthenticationOptions({ rpID: ctx.passkeys.rpID, userVerification: "required" });
  return { challengeId: await newChallenge(ctx, "sign_in", null, options.challenge), options };
}

type PasskeyRow = { id: string; account_id: string; public_key: Buffer; counter: string; transports: string[]; pin_blocked: boolean; phone: string };

/**
 * Signs in with a passkey: the signature over the challenge must check against a key we keep, with the person
 * verified on their device, and its counter must not go back. This device is trusted and a session starts, proven by
 * the passkey. An account whose PIN is blocked is not signed in.
 */
export async function signInWithPasskey(
  ctx: AccountContext,
  input: { readonly challengeId: string; readonly response: AuthenticationResponseJSON; readonly device?: string | undefined },
): Promise<Result<SignedIn, PasskeyError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<SignedIn | PasskeyError, never>> => {
    await shortLocks(tx);
    const challenge = await takeChallenge(tx, ctx, input.challengeId, "sign_in", null);
    if (challenge === null) return ok({ code: "CHALLENGE_EXPIRED" });
    const found = await tx.query(
      `SELECT p.id, p.account_id, p.public_key, p.counter::text AS counter, p.transports, a.pin_blocked, a.phone
         FROM app.passkeys p JOIN app.accounts a ON a.id = p.account_id
        WHERE p.credential_id = $1 AND p.removed_at IS NULL AND a.mode = $2 FOR UPDATE OF p`,
      [String(input.response.id ?? ""), ctx.mode],
    );
    const passkey = found.rows[0] as PasskeyRow | undefined;
    if (passkey === undefined) return ok({ code: "PASSKEY_REFUSED" });
    const checked = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: ctx.passkeys.origin,
      expectedRPID: ctx.passkeys.rpID,
      credential: {
        id: String(input.response.id),
        publicKey: new Uint8Array(passkey.public_key),
        counter: Number(passkey.counter),
        transports: passkey.transports,
      },
      requireUserVerification: true,
    }).catch(() => null);
    if (checked === null || !checked.verified) {
      await record(tx, ctx, passkey.account_id, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    if (passkey.pin_blocked) return ok({ code: "PIN_BLOCKED" });
    await tx.query(`UPDATE app.passkeys SET counter = $2, last_used_at = ${TS(3)} WHERE id = $1`, [
      passkey.id,
      checked.authenticationInfo.newCounter,
      ctx.now(),
    ]);
    // This browser's trusted device, if it is still trusted for the same account; otherwise a new one, made by this passkey.
    const known =
      input.device === undefined
        ? undefined
        : ((
            await tx.query(`SELECT id FROM app.devices WHERE token_hash = $1 AND account_id = $2 AND revoked_at IS NULL AND expires_at > ${TS(3)} FOR SHARE`, [
              sha256(input.device),
              passkey.account_id,
              ctx.now(),
            ])
          ).rows[0] as { id: string } | undefined);
    const device = known === undefined ? await trustDevice(tx, ctx, passkey.account_id, passkey.id) : { id: known.id, token: null };
    if (known !== undefined) await tx.query(`UPDATE app.devices SET last_used_at = ${TS(2)} WHERE id = $1`, [known.id, ctx.now()]);
    const session = await openSession(tx, ctx, passkey.account_id, device.id, "passkey", passkey.id);
    const local = `0${passkey.phone.replace(/^\+251/, "")}`;
    return ok({
      accountId: passkey.account_id,
      session: session.value,
      sessionExpiresAt: session.expiresAt,
      device: device.token,
      created: false,
      label: `${local.slice(0, 2)}•• ••• ${local.slice(-3)}`,
    });
  });
  return settled<SignedIn, PasskeyError>(outcome);
}

/* ---- The person's passkeys ---- */

export type PasskeyListing = { readonly id: string; readonly createdAt: number; readonly lastUsedAt: number; readonly backedUp: boolean };

export async function listPasskeys(ctx: AccountContext, session: SessionInfo): Promise<readonly PasskeyListing[]> {
  const found = unwrap(
    await transactAsPerson(ctx.pool, session.accountId, async (tx) =>
      ok(
        await tx.query(
          `SELECT id, ${MS("created_at")} AS created_at, ${MS("last_used_at")} AS last_used_at, backed_up FROM app.passkeys
            WHERE account_id = $1 AND removed_at IS NULL ORDER BY created_at`,
          [session.accountId],
        ),
      ),
    ),
  );
  return (found.rows as { id: string; created_at: string; last_used_at: string; backed_up: boolean }[]).map((row) => ({
    id: row.id,
    createdAt: Number(row.created_at),
    lastUsedAt: Number(row.last_used_at),
    backedUp: row.backed_up,
  }));
}

/** Removes one of the person's own passkeys (after the PIN is given again). Another person's is not found. */
export async function removePasskey(ctx: AccountContext, session: SessionInfo, passkeyId: string): Promise<Result<null, { readonly code: "NOT_FOUND" }>> {
  if (!UUID.test(passkeyId)) return err({ code: "NOT_FOUND" });
  return transactAsPerson(ctx.pool, session.accountId, async (tx): Promise<Result<null, { readonly code: "NOT_FOUND" }>> => {
    const removed = await tx.query(`UPDATE app.passkeys SET removed_at = ${TS(3)} WHERE id = $1 AND account_id = $2 AND removed_at IS NULL RETURNING 1`, [
      passkeyId,
      session.accountId,
      ctx.now(),
    ]);
    if (removed.rows.length === 0) return err({ code: "NOT_FOUND" });
    // Whatever this passkey started ends with it: its sessions, and the devices it trusted.
    await tx.query(`UPDATE app.sessions SET ended_at = ${TS(2)}, end_reason = 'passkey_removed' WHERE passkey_id = $1 AND ended_at IS NULL`, [
      passkeyId,
      ctx.now(),
    ]);
    await tx.query(`UPDATE app.devices SET revoked_at = ${TS(2)} WHERE passkey_id = $1 AND revoked_at IS NULL`, [passkeyId, ctx.now()]);
    await record(tx, ctx, session.accountId, "passkey_removed");
    return ok(null);
  });
}

/** Forgets passkey challenges an hour after they expire. Run by the worker with the codes. */
export async function forgetOldChallenges(ctx: Pick<AccountContext, "pool" | "now">, limit: number): Promise<number> {
  const forgotten = await ctx.pool.query(
    `DELETE FROM app.passkey_challenges WHERE id IN (SELECT id FROM app.passkey_challenges WHERE expires_at < ${TS(1)} LIMIT $2) RETURNING 1`,
    [ctx.now() - 60 * MINUTE, limit],
  );
  return forgotten.rows.length;
}

export { LIMITS };
