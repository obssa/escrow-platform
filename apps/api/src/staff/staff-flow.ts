import { randomBytes } from "node:crypto";
import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { type AccountContext, keyFingerprint, matchesSecretHash, secretHash, settled, sha256, shortLocks, token } from "../accounts/account-flow.js";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { STAFF_ROLES, type StaffRole } from "../http/auth.js";
import { transact } from "../platform/db.js";

/**
 * Staff sign-in (docs/adr/0005-sign-in.md, section 4; docs/04: operators). Passkeys only, with the person verified on
 * their device: no PIN, no SMS, no fallback. A staff member is invited with a one-time link (by the command on the
 * server, or later by an administrator) and makes their passkey on it. Sessions are short: 30 minutes unused, 8 hours
 * in all. The site for staff passkeys is the back office's own host.
 */

export const STAFF_LIMITS = { inviteHours: 24, changeHours: 72, challengeMinutes: 5, sessionIdleMinutes: 30, sessionMaxHours: 8, stepUpMinutes: 5 } as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type StaffEvent = "invited" | "enrolled" | "signed_in" | "signed_out" | "passkey_refused" | "passkey_replaced" | "code_wrong" | "invite_revoked" | "stepped_up";

/** Wrong confirmation codes a link takes before it is revoked. */
export const CODE_TRIES = 5;

/**
 * How a confirmation code is kept: hashed with the accounts' key, which is not in the database, so a copy of the
 * database is no way to try all the codes offline (review of #78).
 */
export function codeHash(ctx: Pick<AccountContext, "secrets">, inviteHash: string, code: string): string {
  return secretHash(ctx, "staff-code", codeValue(inviteHash, code));
}

/** What is hashed: the code bound to its own link, so a stored hash means nothing for any other link (review of #79). */
function codeValue(inviteHash: string, code: string): string {
  return `${inviteHash}:${plainCode(code)}`;
}

/** How many open links still need the previous accounts key for their code: it may be dropped only at zero. */
export async function linksOnOtherKeys(ctx: Pick<AccountContext, "pool" | "mode" | "secrets">): Promise<number> {
  // Only links of this mode, for people still on the staff, that a key can open (review of #80).
  const found = await ctx.pool.query(
    `SELECT count(*)::int AS n FROM app.staff_invites i JOIN app.staff s ON s.id = i.staff_id
      WHERE s.mode = $2 AND s.disabled_at IS NULL AND i.code_hash IS NOT NULL AND i.code_key IS NOT NULL
        AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND i.code_key <> $1`,
    [keyFingerprint(ctx.secrets.accounts), ctx.mode],
  );
  return (found.rows[0] as { n: number }).n;
}

/** A confirmation code as people type it: case, spaces and dashes do not matter. */
export function plainCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * A confirmation code: ten letters and digits from 32 that cannot be mistaken for one another (50 bits), written in
 * two groups of five. With five tries per link, guessing it is hopeless.
 */
export function newConfirmationCode(): string {
  const bytes = randomBytes(10);
  const letters = [...bytes].map((byte) => CODE_LETTERS[byte % 32] as string).join("");
  return `${letters.slice(0, 5)}-${letters.slice(5)}`;
}

/** The same, with the change a link came from. */
async function recordFor(tx: Queryable, ctx: Pick<AccountContext, "mode" | "now">, staffId: string, event: StaffEvent, changeId: string | null): Promise<void> {
  await tx.query(`INSERT INTO app.staff_events (mode, staff_id, event, by_staff, change_id, at) VALUES ($1, $2, $3, 'system', $4, ${TS(5)})`, [
    ctx.mode,
    staffId,
    event,
    changeId,
    ctx.now(),
  ]);
}

async function record(
  tx: Queryable,
  ctx: Pick<AccountContext, "mode" | "now">,
  staffId: string | null,
  event: StaffEvent,
  by: string | null = null,
): Promise<void> {
  await tx.query(`INSERT INTO app.staff_events (mode, staff_id, event, by_staff, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    ctx.mode,
    staffId,
    event,
    by,
    ctx.now(),
  ]);
}

/* ---- Inviting ---- */

/**
 * Makes a staff member and a one-time invitation, valid 24 hours, to make their passkey. `by` is who invited them:
 * a staff id, or "server" for the command run on the server (how the first administrator is made).
 */
export async function inviteStaff(
  ctx: Pick<AccountContext, "pool" | "mode" | "now">,
  input: { readonly name: string; readonly role: StaffRole; readonly by: string },
): Promise<Result<{ readonly staffId: string; readonly invite: string }, { readonly code: "INVALID_REQUEST" }>> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 100 || !(STAFF_ROLES as readonly string[]).includes(input.role)) return err({ code: "INVALID_REQUEST" });
  const invite = token();
  return transact(ctx.pool, async (tx): Promise<Result<{ readonly staffId: string; readonly invite: string }, never>> => {
    const now = ctx.now();
    const made = await tx.query(`INSERT INTO app.staff (mode, name, role, created_by, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}) RETURNING id`, [
      ctx.mode,
      name,
      input.role,
      input.by,
      now,
    ]);
    const staffId = (made.rows[0] as { id: string }).id;
    await tx.query(`INSERT INTO app.staff_invites (staff_id, token_hash, expires_at, created_at) VALUES ($1, $2, ${TS(3)}, ${TS(4)})`, [
      staffId,
      invite.hash,
      now + STAFF_LIMITS.inviteHours * HOUR,
      now,
    ]);
    await record(tx, ctx, staffId, "invited", input.by);
    return ok({ staffId, invite: invite.value });
  });
}

type InviteRow = {
  id: string;
  staff_id: string;
  name: string;
  role: StaffRole;
  token_hash: string;
  change_id: string | null;
  code_hash: string | null;
  code_key: string | null;
  wrong_codes: number;
};

/** The invitation a token names, if it is unused, unexpired, of this mode, for someone not disabled. */
async function openInvite(db: Queryable, ctx: AccountContext, inviteToken: string, lock: boolean): Promise<InviteRow | null> {
  if (inviteToken.length < 20 || inviteToken.length > 100) return null;
  const found = await db.query(
    `SELECT i.id, i.staff_id, s.name, s.role, i.token_hash, i.change_id, i.code_hash, i.code_key, i.wrong_codes FROM app.staff_invites i JOIN app.staff s ON s.id = i.staff_id
      WHERE i.token_hash = $1 AND s.mode = $2 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${TS(3)} AND s.disabled_at IS NULL${lock ? " FOR UPDATE OF i" : ""}`,
    [sha256(inviteToken), ctx.mode, ctx.now()],
  );
  return (found.rows[0] as InviteRow | undefined) ?? null;
}

/**
 * Whether a link names an invitation put forward from the back office that still waits for its second person
 * (team-flow.ts), so the person opening it is told to wait rather than to ask again.
 */
async function invitePending(ctx: AccountContext, inviteToken: string): Promise<boolean> {
  const found = await ctx.pool.query(`SELECT 1 FROM app.staff_changes WHERE invite_hash = $1 AND mode = $2 AND outcome IS NULL AND proposed_at > ${TS(3)}`, [
    sha256(inviteToken),
    ctx.mode,
    ctx.now() - STAFF_LIMITS.changeHours * HOUR,
  ]);
  return found.rows.length > 0;
}

async function newChallenge(ctx: AccountContext, purpose: "enrol" | "sign_in" | "step_up", staffId: string | null, challenge: string): Promise<string> {
  const now = ctx.now();
  const made = await ctx.pool.query(
    `INSERT INTO app.staff_challenges (mode, purpose, staff_id, challenge, expires_at, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}, ${TS(6)}) RETURNING id`,
    [ctx.mode, purpose, staffId, challenge, now + STAFF_LIMITS.challengeMinutes * MINUTE, now],
  );
  return (made.rows[0] as { id: string }).id;
}

async function takeChallenge(
  tx: Queryable,
  ctx: AccountContext,
  challengeId: string,
  purpose: "enrol" | "sign_in" | "step_up",
  staffId: string | null,
): Promise<string | null> {
  if (!UUID.test(challengeId)) return null;
  const found = await tx.query(
    `SELECT id, challenge FROM app.staff_challenges
      WHERE id = $1 AND mode = $2 AND purpose = $3 AND staff_id IS NOT DISTINCT FROM $4 AND used_at IS NULL AND expires_at > ${TS(5)} FOR UPDATE`,
    [challengeId, ctx.mode, purpose, staffId, ctx.now()],
  );
  const row = found.rows[0] as { id: string; challenge: string } | undefined;
  if (row === undefined) return null;
  await tx.query(`UPDATE app.staff_challenges SET used_at = ${TS(2)} WHERE id = $1`, [row.id, ctx.now()]);
  return row.challenge;
}

export type StaffSignedIn = { readonly staffId: string; readonly name: string; readonly role: StaffRole; readonly session: string };

export type StaffSignInError = { readonly code: "INVITE_INVALID" } | { readonly code: "CHALLENGE_EXPIRED" } | { readonly code: "PASSKEY_REFUSED" };

/**
 * Starts a staff session, and ends any other this staff member had: one at a time, on the device they work from (review
 * of #76). A session left in another browser, or one a failed sign-out could not end, ends here.
 */
async function openStaffSession(tx: Queryable, ctx: AccountContext, staffId: string, passkeyId: string): Promise<string> {
  await tx.query(`UPDATE app.staff_sessions SET ended_at = ${TS(2)} WHERE staff_id = $1 AND ended_at IS NULL`, [staffId, ctx.now()]);
  const session = token();
  await tx.query(`INSERT INTO app.staff_sessions (staff_id, passkey_id, token_hash, created_at, last_used_at) VALUES ($1, $2, $3, ${TS(4)}, ${TS(4)})`, [
    staffId,
    passkeyId,
    session.hash,
    ctx.now(),
  ]);
  await record(tx, ctx, staffId, "signed_in");
  return session.value;
}

/* ---- Making the passkey on an invitation ---- */

/** What the browser needs to make the staff member's passkey, for an open invitation. */
export type CodeError = { readonly code: "CODE_NEEDED" } | { readonly code: "CODE_WRONG" } | { readonly code: "INVITE_INVALID" };

/**
 * Checks a link's confirmation code, if it has one, under the link's lock. A wrong code is counted and recorded; the
 * fifth revokes the link. The answer is committed either way, so the count holds.
 */
async function checkCode(tx: Queryable, ctx: AccountContext, invite: InviteRow, code: string | undefined): Promise<CodeError | null> {
  if (invite.code_hash === null) return null;
  // A code made with a key no longer configured can be checked by none: the link is no longer valid, and nothing is
  // counted as a wrong try (review of #79).
  const configured = [ctx.secrets.accounts, ...(ctx.secrets.accountsPrevious === undefined ? [] : [ctx.secrets.accountsPrevious])].map((key) =>
    keyFingerprint(key),
  );
  // A code with no key recorded was made before codes were bound to their link: no key can check it (review of #80).
  if (invite.code_key === null || !configured.includes(invite.code_key)) return { code: "INVITE_INVALID" };
  if (code === undefined || plainCode(code) === "") return { code: "CODE_NEEDED" };
  if (matchesSecretHash(ctx, "staff-code", codeValue(invite.token_hash, code), invite.code_hash)) return null;
  const wrong = invite.wrong_codes + 1;
  await tx.query("UPDATE app.staff_invites SET wrong_codes = $2 WHERE id = $1", [invite.id, wrong]);
  await recordFor(tx, ctx, invite.staff_id, "code_wrong", invite.change_id);
  if (wrong < CODE_TRIES) return { code: "CODE_WRONG" };
  await tx.query(`UPDATE app.staff_invites SET revoked_at = ${TS(2)} WHERE id = $1`, [invite.id, ctx.now()]);
  await recordFor(tx, ctx, invite.staff_id, "invite_revoked", invite.change_id);
  return { code: "INVITE_INVALID" };
}

export async function enrolOptions(
  ctx: AccountContext,
  input: { readonly invite: string; readonly code?: string | undefined },
): Promise<
  Result<
    { readonly challengeId: string; readonly name: string; readonly role: StaffRole; readonly options: PublicKeyCredentialCreationOptionsJSON },
    { readonly code: "INVITE_INVALID" } | { readonly code: "INVITE_PENDING" } | CodeError
  >
> {
  const opened = await transact(ctx.pool, async (tx): Promise<Result<InviteRow | CodeError | { readonly code: "INVITE_PENDING" }, never>> => {
    const invite = await openInvite(tx, ctx, input.invite, true);
    if (invite === null) return ok({ code: (await invitePending(ctx, input.invite)) ? "INVITE_PENDING" : "INVITE_INVALID" });
    return ok((await checkCode(tx, ctx, invite, input.code)) ?? invite);
  });
  const found = settled<InviteRow, CodeError | { readonly code: "INVITE_PENDING" }>(opened);
  if (!found.ok) return found;
  const invite = found.value;
  const options = await generateRegistrationOptions({
    rpName: `${ctx.staffPasskeys.rpName} back office`,
    rpID: ctx.staffPasskeys.rpID,
    userName: invite.name,
    userID: Buffer.from(invite.staff_id.replaceAll("-", ""), "hex"),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return ok({ challengeId: await newChallenge(ctx, "enrol", invite.staff_id, options.challenge), name: invite.name, role: invite.role, options });
}

/** Keeps the passkey made on the invitation, uses the invitation up, and signs the staff member in. */
export async function enrol(
  ctx: AccountContext,
  input: { readonly invite: string; readonly code?: string | undefined; readonly challengeId: string; readonly response: RegistrationResponseJSON },
): Promise<Result<StaffSignedIn, StaffSignInError | CodeError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<StaffSignedIn | StaffSignInError | CodeError, never>> => {
    await shortLocks(tx);
    const invite = await openInvite(tx, ctx, input.invite, true);
    if (invite === null) return ok({ code: "INVITE_INVALID" });
    const wrong = await checkCode(tx, ctx, invite, input.code);
    if (wrong !== null) return ok(wrong);
    // One person's passkeys change one at a time: two links opened at once never leave two passkeys (review of #77).
    if (!(await lockStaff(tx, invite.staff_id))) return ok({ code: "INVITE_INVALID" });
    const challenge = await takeChallenge(tx, ctx, input.challengeId, "enrol", invite.staff_id);
    if (challenge === null) return ok({ code: "CHALLENGE_EXPIRED" });
    const checked = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: ctx.staffPasskeys.origin,
      expectedRPID: ctx.staffPasskeys.rpID,
      requireUserVerification: true,
    }).catch(() => ({ verified: false as const }));
    if (!checked.verified) {
      await record(tx, ctx, invite.staff_id, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    const { credential, credentialBackedUp } = checked.registrationInfo;
    const now = ctx.now();
    const added = await tx.query(
      `INSERT INTO app.staff_passkeys (staff_id, credential_id, public_key, counter, transports, backed_up, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)}, ${TS(7)}) ON CONFLICT (credential_id) DO NOTHING RETURNING id`,
      [invite.staff_id, credential.id, Buffer.from(credential.publicKey), credential.counter, credential.transports ?? [], credentialBackedUp, now],
    );
    const passkeyId = (added.rows[0] as { id: string } | undefined)?.id;
    if (passkeyId === undefined) {
      // The same passkey twice: refused, and recorded like any refusal (review of #74).
      await record(tx, ctx, invite.staff_id, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    await tx.query(`UPDATE app.staff_invites SET used_at = ${TS(2)} WHERE id = $1`, [invite.id, now]);
    await record(tx, ctx, invite.staff_id, "enrolled");
    // A new passkey for someone who lost theirs replaces every passkey they had, and ends what those started.
    const old = await tx.query(`UPDATE app.staff_passkeys SET removed_at = ${TS(3)} WHERE staff_id = $1 AND id <> $2 AND removed_at IS NULL RETURNING id`, [
      invite.staff_id,
      passkeyId,
      now,
    ]);
    if (old.rows.length > 0) {
      await tx.query(`UPDATE app.staff_sessions SET ended_at = ${TS(2)} WHERE staff_id = $1 AND ended_at IS NULL`, [invite.staff_id, now]);
      await record(tx, ctx, invite.staff_id, "passkey_replaced");
    }
    // Any other link for them still open is worth nothing now (review of #77), and each is recorded (review of #78).
    const others = await tx.query(
      `UPDATE app.staff_invites SET revoked_at = ${TS(2)} WHERE staff_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING change_id`,
      [invite.staff_id, now],
    );
    for (const row of others.rows as { change_id: string | null }[]) await recordFor(tx, ctx, invite.staff_id, "invite_revoked", row.change_id);
    const session = await openStaffSession(tx, ctx, invite.staff_id, passkeyId);
    return ok({ staffId: invite.staff_id, name: invite.name, role: invite.role, session });
  });
  return settled<StaffSignedIn, StaffSignInError | CodeError>(outcome);
}

/**
 * Takes a staff member's own row lock: their passkeys and sessions change one transaction at a time. Returns whether
 * they may still sign in, read after the lock: a disable that committed while waiting counts (review of #78).
 */
async function lockStaff(tx: Queryable, staffId: string): Promise<boolean> {
  const found = await tx.query("SELECT disabled_at FROM app.staff WHERE id = $1 FOR UPDATE", [staffId]);
  const row = found.rows[0] as { disabled_at: Date | null } | undefined;
  return row !== undefined && row.disabled_at === null;
}

/* ---- Signing in ---- */

export async function staffSignInOptions(
  ctx: AccountContext,
): Promise<{ readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON }> {
  const options = await generateAuthenticationOptions({ rpID: ctx.staffPasskeys.rpID, userVerification: "required" });
  return { challengeId: await newChallenge(ctx, "sign_in", null, options.challenge), options };
}

type PasskeyRow = { id: string; staff_id: string; public_key: Buffer; counter: string; transports: string[]; name: string; role: StaffRole };

/** Signs a staff member in with their passkey. Someone disabled is not signed in. */
export async function staffSignIn(
  ctx: AccountContext,
  input: { readonly challengeId: string; readonly response: AuthenticationResponseJSON },
): Promise<Result<StaffSignedIn, StaffSignInError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<StaffSignedIn | StaffSignInError, never>> => {
    await shortLocks(tx);
    const challenge = await takeChallenge(tx, ctx, input.challengeId, "sign_in", null);
    if (challenge === null) return ok({ code: "CHALLENGE_EXPIRED" });
    // The person first, then their passkey, the same order as making one: two sign-ins at once leave one session.
    const owner = await tx.query("SELECT staff_id FROM app.staff_passkeys WHERE credential_id = $1", [String(input.response.id ?? "")]);
    const ownerId = (owner.rows[0] as { staff_id: string } | undefined)?.staff_id;
    if (ownerId !== undefined) await lockStaff(tx, ownerId);
    // Whether they are still allowed is read by the query below, which runs after the lock.
    const found = await tx.query(
      `SELECT p.id, p.staff_id, p.public_key, p.counter::text AS counter, p.transports, s.name, s.role
         FROM app.staff_passkeys p JOIN app.staff s ON s.id = p.staff_id
        WHERE p.credential_id = $1 AND p.removed_at IS NULL AND s.mode = $2 AND s.disabled_at IS NULL FOR UPDATE OF p`,
      [String(input.response.id ?? ""), ctx.mode],
    );
    const passkey = found.rows[0] as PasskeyRow | undefined;
    if (passkey === undefined) {
      // Unknown, removed, or someone disabled: recorded, with whose it was when it is anyone's (review of #74).
      const whose = await tx.query(
        "SELECT p.staff_id FROM app.staff_passkeys p JOIN app.staff s ON s.id = p.staff_id WHERE p.credential_id = $1 AND s.mode = $2",
        [String(input.response.id ?? ""), ctx.mode],
      );
      await record(tx, ctx, (whose.rows[0] as { staff_id: string } | undefined)?.staff_id ?? null, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    const checked = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: ctx.staffPasskeys.origin,
      expectedRPID: ctx.staffPasskeys.rpID,
      credential: {
        id: String(input.response.id),
        publicKey: new Uint8Array(passkey.public_key),
        counter: Number(passkey.counter),
        transports: passkey.transports,
      },
      requireUserVerification: true,
    }).catch(() => null);
    if (checked === null || !checked.verified) {
      await record(tx, ctx, passkey.staff_id, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    await tx.query(`UPDATE app.staff_passkeys SET counter = $2, last_used_at = ${TS(3)} WHERE id = $1`, [
      passkey.id,
      checked.authenticationInfo.newCounter,
      ctx.now(),
    ]);
    const session = await openStaffSession(tx, ctx, passkey.staff_id, passkey.id);
    return ok({ staffId: passkey.staff_id, name: passkey.name, role: passkey.role, session });
  });
  return settled<StaffSignedIn, StaffSignInError>(outcome);
}

/* ---- Using a staff session ---- */

/** The staff member a bearer token names, if its session is open (30 minutes unused, 8 hours in all) and they are not disabled. */
export async function staffSessionFor(
  ctx: AccountContext,
  bearer: string,
): Promise<{
  readonly staffId: string;
  readonly name: string;
  readonly role: StaffRole;
  readonly sessionId: string;
  /** When they last confirmed with their passkey in this session, or null. */
  readonly steppedUpAt: number | null;
} | null> {
  if (bearer.length < 20 || bearer.length > 100) return null;
  const now = ctx.now();
  const found = await ctx.pool.query(
    `SELECT x.id, x.staff_id, s.name, s.role, ${MS("x.last_used_at")} AS last_used_at, ${MS("x.stepped_up_at")} AS stepped_up_at
       FROM app.staff_sessions x JOIN app.staff s ON s.id = x.staff_id JOIN app.staff_passkeys p ON p.id = x.passkey_id
      WHERE x.token_hash = $1 AND s.mode = $2 AND x.ended_at IS NULL AND s.disabled_at IS NULL AND p.removed_at IS NULL
        AND x.last_used_at > ${TS(3)} AND x.created_at > ${TS(4)}`,
    [sha256(bearer), ctx.mode, now - STAFF_LIMITS.sessionIdleMinutes * MINUTE, now - STAFF_LIMITS.sessionMaxHours * HOUR],
  );
  const row = found.rows[0] as { id: string; staff_id: string; name: string; role: StaffRole; last_used_at: string; stepped_up_at: string | null } | undefined;
  if (row === undefined) return null;
  if (now - Number(row.last_used_at) > MINUTE) await ctx.pool.query(`UPDATE app.staff_sessions SET last_used_at = ${TS(2)} WHERE id = $1`, [row.id, now]);
  return {
    staffId: row.staff_id,
    name: row.name,
    role: row.role,
    sessionId: row.id,
    steppedUpAt: row.stepped_up_at === null ? null : Number(row.stepped_up_at),
  };
}

/* ---- Confirming with the passkey again (step-up) ---- */

/** Whether a staff session confirmed with its passkey recently enough for an action that asks for it. */
export function staffSteppedUp(ctx: Pick<AccountContext, "now">, steppedUpAt: number | null): boolean {
  return steppedUpAt !== null && ctx.now() - steppedUpAt <= STAFF_LIMITS.stepUpMinutes * MINUTE;
}

/** A challenge for a signed-in staff member to confirm with one of their own passkeys. */
export async function staffStepUpOptions(
  ctx: AccountContext,
  staffId: string,
): Promise<{ readonly challengeId: string; readonly options: PublicKeyCredentialRequestOptionsJSON }> {
  const theirs = await ctx.pool.query("SELECT credential_id, transports FROM app.staff_passkeys WHERE staff_id = $1 AND removed_at IS NULL", [staffId]);
  const options = await generateAuthenticationOptions({
    rpID: ctx.staffPasskeys.rpID,
    userVerification: "required",
    allowCredentials: (theirs.rows as { credential_id: string; transports: string[] }[]).map((row) => ({
      id: row.credential_id,
      transports: row.transports as AuthenticatorTransport[],
    })),
  });
  return { challengeId: await newChallenge(ctx, "step_up", staffId, options.challenge), options };
}

export type StaffStepUpError = { readonly code: "CHALLENGE_EXPIRED" } | { readonly code: "PASSKEY_REFUSED" } | { readonly code: "NO_SESSION" };

/**
 * A staff member confirms with one of their own passkeys, in the session they are signed in with: actions that move
 * money or change the team are allowed for the next five minutes (security review, 1 Dec 2026).
 */
export async function staffStepUp(
  ctx: AccountContext,
  staff: { readonly staffId: string; readonly sessionId: string },
  input: { readonly challengeId: string; readonly response: AuthenticationResponseJSON },
): Promise<Result<{ readonly steppedUpUntil: number }, StaffStepUpError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<{ readonly steppedUpUntil: number } | StaffStepUpError, never>> => {
    await shortLocks(tx);
    const challenge = await takeChallenge(tx, ctx, input.challengeId, "step_up", staff.staffId);
    if (challenge === null) return ok({ code: "CHALLENGE_EXPIRED" });
    if (!(await lockStaff(tx, staff.staffId))) return ok({ code: "NO_SESSION" });
    // Only their own passkey, not removed.
    const found = await tx.query(
      `SELECT id, public_key, counter::text AS counter, transports FROM app.staff_passkeys
        WHERE credential_id = $1 AND staff_id = $2 AND removed_at IS NULL FOR UPDATE`,
      [String(input.response.id ?? ""), staff.staffId],
    );
    const passkey = found.rows[0] as { id: string; public_key: Buffer; counter: string; transports: string[] } | undefined;
    const checked =
      passkey === undefined
        ? null
        : await verifyAuthenticationResponse({
            response: input.response,
            expectedChallenge: challenge,
            expectedOrigin: ctx.staffPasskeys.origin,
            expectedRPID: ctx.staffPasskeys.rpID,
            credential: {
              id: String(input.response.id),
              publicKey: new Uint8Array(passkey.public_key),
              counter: Number(passkey.counter),
              transports: passkey.transports as AuthenticatorTransport[],
            },
            requireUserVerification: true,
          }).catch(() => null);
    if (passkey === undefined || checked === null || !checked.verified) {
      await record(tx, ctx, staff.staffId, "passkey_refused");
      return ok({ code: "PASSKEY_REFUSED" });
    }
    await tx.query(`UPDATE app.staff_passkeys SET counter = $2, last_used_at = ${TS(3)} WHERE id = $1`, [
      passkey.id,
      checked.authenticationInfo.newCounter,
      ctx.now(),
    ]);
    const marked = await tx.query(`UPDATE app.staff_sessions SET stepped_up_at = ${TS(3)} WHERE id = $1 AND staff_id = $2 AND ended_at IS NULL RETURNING 1`, [
      staff.sessionId,
      staff.staffId,
      ctx.now(),
    ]);
    if (marked.rows.length === 0) return ok({ code: "NO_SESSION" });
    await record(tx, ctx, staff.staffId, "stepped_up");
    return ok({ steppedUpUntil: ctx.now() + STAFF_LIMITS.stepUpMinutes * MINUTE });
  });
  return settled<{ readonly steppedUpUntil: number }, StaffStepUpError>(outcome);
}

export async function staffSignOut(ctx: AccountContext, staff: { readonly staffId: string; readonly sessionId: string }): Promise<void> {
  await transact(ctx.pool, async (tx): Promise<Result<null, never>> => {
    await tx.query(`UPDATE app.staff_sessions SET ended_at = ${TS(2)} WHERE id = $1 AND ended_at IS NULL`, [staff.sessionId, ctx.now()]);
    await record(tx, ctx, staff.staffId, "signed_out");
    return ok(null);
  });
}

/** Forgets staff challenges an hour after they expire. Run by the worker. */
export async function forgetOldStaffChallenges(ctx: Pick<AccountContext, "pool" | "now">, limit: number): Promise<number> {
  const forgotten = await ctx.pool.query(
    `DELETE FROM app.staff_challenges WHERE id IN (SELECT id FROM app.staff_challenges WHERE expires_at < ${TS(1)} LIMIT $2) RETURNING 1`,
    [ctx.now() - HOUR, limit],
  );
  return forgotten.rows.length;
}
