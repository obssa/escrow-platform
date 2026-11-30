import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { err, type Mode, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { type Pool, transact } from "../platform/db.js";
import { normalizePhone } from "./phone.js";
import { hashPin, newSalt, pinMatches, pinProblem } from "./pin.js";
import { codeMessage, type SmsSender } from "./sms.js";

/**
 * People's accounts and sessions (docs/adr/0005-sign-in.md; docs/04, section 3).
 *
 * A phone number is proven by an SMS code; the code proves the number only. A PIN, with a device trusted that way,
 * signs the person in. Codes, device tokens and session tokens are random and kept only as hashes; the PIN as
 * Argon2id. Every event is recorded in `auth_events`, by account id, never with the number or a secret.
 */

export interface AccountContext {
  readonly pool: Pool;
  readonly mode: Mode;
  readonly now: () => number;
  readonly sms: SmsSender;
  readonly secrets: {
    /** The key for codes' keyed hashes and the PIN's Argon2 secret. Kept outside the database. */
    readonly accounts: string;
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const LIMITS = {
  codeMinutes: 10,
  codeTries: 5,
  codesPerMinute: 1,
  codesPerHour: 5,
  proofMinutes: 10,
  pinLockAfter: 5,
  pinLockMinutes: 15,
  pinBlockAfter: 10,
  deviceDays: 180,
  sessionIdleHours: 2,
  sessionMaxHours: 12,
  stepUpMinutes: 5,
} as const;

/** A fresh secret token for the person, and the hash we keep. */
function token(): { readonly value: string; readonly hash: string } {
  const value = randomBytes(32).toString("base64url");
  return { value, hash: sha256(value) };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function keyed(ctx: AccountContext, purpose: string, value: string): string {
  return createHmac("sha256", ctx.secrets.accounts).update(`${purpose}:${value}`).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

type AuthEvent =
  | "code_sent"
  | "code_wrong"
  | "phone_proven"
  | "account_created"
  | "pin_set"
  | "pin_wrong"
  | "pin_locked"
  | "pin_blocked"
  | "device_trusted"
  | "signed_in"
  | "stepped_up"
  | "signed_out"
  | "session_ended";

async function record(tx: Queryable, ctx: AccountContext, accountId: string | null, event: AuthEvent): Promise<void> {
  await tx.query(`INSERT INTO app.auth_events (mode, account_id, event, at) VALUES ($1, $2, $3, ${TS(4)})`, [ctx.mode, accountId, event, ctx.now()]);
}

/* ---- Proving a phone number ---- */

export type CodeError = { readonly code: "INVALID_PHONE" } | { readonly code: "TOO_MANY_CODES" } | { readonly code: "SMS_UNAVAILABLE" };

/**
 * Sends a six-digit code to a number. The answer is the same whether or not the number has an account. At most one
 * code a minute and five an hour per number, so the number cannot be flooded and the code cannot be fished for.
 */
export async function sendCode(ctx: AccountContext, input: { readonly phone: string }): Promise<Result<{ readonly challengeId: string }, CodeError>> {
  const phone = normalizePhone(input.phone);
  if (phone === null) return err({ code: "INVALID_PHONE" });
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const now = ctx.now();
  const made = await transact(ctx.pool, async (tx): Promise<Result<string, CodeError>> => {
    // One request per number at a time, so two at once cannot both slip under the limit.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`phone:${ctx.mode}:${phone}`]);
    const recent = await tx.query(
      `SELECT count(*) FILTER (WHERE created_at > ${TS(3)})::int AS minute, count(*)::int AS hour
         FROM app.phone_codes WHERE mode = $1 AND phone = $2 AND created_at > ${TS(4)}`,
      [ctx.mode, phone, now - MINUTE, now - HOUR],
    );
    const counts = recent.rows[0] as { minute: number; hour: number };
    if (counts.minute >= LIMITS.codesPerMinute || counts.hour >= LIMITS.codesPerHour) return err({ code: "TOO_MANY_CODES" });
    const created = await tx.query(
      `INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at) VALUES ($1, $2, $3, ${TS(4)}, ${TS(5)}) RETURNING id`,
      [ctx.mode, phone, keyed(ctx, "code", code), now + LIMITS.codeMinutes * MINUTE, now],
    );
    const account = await tx.query("SELECT id FROM app.accounts WHERE mode = $1 AND phone = $2", [ctx.mode, phone]);
    await record(tx, ctx, (account.rows[0] as { id: string } | undefined)?.id ?? null, "code_sent");
    return ok((created.rows[0] as { id: string }).id);
  });
  if (!made.ok) return made;
  // Sent after the code is stored, so no lock is held while the provider answers. A failed send still counts.
  const sent = await ctx.sms.send(phone, codeMessage(code));
  return sent.ok ? ok({ challengeId: made.value }) : sent;
}

export type VerifyError = { readonly code: "NOT_FOUND" } | { readonly code: "CODE_EXPIRED" } | { readonly code: "CODE_WRONG"; readonly triesLeft: number };

type CodeRow = { id: string; code_hash: string; tries: number; expires_at: string; proven_at: string | null; phone: string };

/**
 * Checks the code. The right code gives a one-time proof of the number, valid ten minutes, to set or enter the PIN,
 * and says whether the number already has an account. Five wrong codes use the code up.
 */
export async function verifyCode(
  ctx: AccountContext,
  input: { readonly challengeId: string; readonly code: string },
): Promise<Result<{ readonly proof: string; readonly hasAccount: boolean }, VerifyError>> {
  if (!UUID.test(input.challengeId)) return err({ code: "NOT_FOUND" });
  const proof = token();
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<{ readonly proof: string; readonly hasAccount: boolean } | VerifyError, never>> => {
    const found = await tx.query(
      `SELECT id, code_hash, tries, ${MS("expires_at")} AS expires_at, proven_at, phone FROM app.phone_codes WHERE id = $1 AND mode = $2 FOR UPDATE`,
      [input.challengeId, ctx.mode],
    );
    const row = found.rows[0] as CodeRow | undefined;
    if (row === undefined) return ok({ code: "NOT_FOUND" });
    if (row.proven_at !== null || Number(row.expires_at) <= ctx.now() || row.tries >= LIMITS.codeTries) return ok({ code: "CODE_EXPIRED" });
    const account = await tx.query("SELECT id, pin_hash IS NOT NULL AS has_pin FROM app.accounts WHERE mode = $1 AND phone = $2", [ctx.mode, row.phone]);
    const accountRow = account.rows[0] as { id: string; has_pin: boolean } | undefined;
    if (!/^\d{6}$/.test(input.code) || !sameHex(keyed(ctx, "code", input.code), row.code_hash)) {
      // A wrong code is kept as a try even though the answer is a refusal.
      await tx.query("UPDATE app.phone_codes SET tries = tries + 1 WHERE id = $1", [row.id]);
      await record(tx, ctx, accountRow?.id ?? null, "code_wrong");
      return ok({ code: "CODE_WRONG", triesLeft: LIMITS.codeTries - row.tries - 1 });
    }
    await tx.query(`UPDATE app.phone_codes SET proof_hash = $2, proven_at = ${TS(3)} WHERE id = $1`, [row.id, proof.hash, ctx.now()]);
    await record(tx, ctx, accountRow?.id ?? null, "phone_proven");
    return ok({ proof: proof.value, hasAccount: accountRow?.has_pin === true });
  });
  const value = (outcome as { readonly ok: true; readonly value: { readonly proof: string; readonly hasAccount: boolean } | VerifyError }).value;
  return "code" in value ? err(value) : ok(value);
}

/* ---- The PIN, devices and sessions ---- */

export type PinError =
  | { readonly code: "PIN_WRONG"; readonly triesLeft: number }
  | { readonly code: "PIN_LOCKED"; readonly until: number }
  | { readonly code: "PIN_BLOCKED" };

export type SignInError =
  | PinError
  | { readonly code: "PROOF_INVALID" }
  | { readonly code: "WEAK_PIN"; readonly reason: "NOT_SIX_DIGITS" | "TOO_EASY" }
  | { readonly code: "DEVICE_UNKNOWN" };

export type SignedIn = {
  readonly accountId: string;
  /** Kept by the client in its own HttpOnly cookie and sent back as a bearer token. */
  readonly session: string;
  readonly sessionExpiresAt: number;
  /** A new trusted device's token, when this sign-in trusted one. */
  readonly device: string | null;
  /** True when this sign-in made the account. */
  readonly created: boolean;
};

type AccountRow = {
  id: string;
  pin_hash: Buffer | null;
  pin_salt: Buffer | null;
  pin_failures: number;
  pin_locked_until: string | null;
  pin_blocked: boolean;
};

const ACCOUNT_COLUMNS = `id, pin_hash, pin_salt, pin_failures, ${MS("pin_locked_until")} AS pin_locked_until, pin_blocked`;

/**
 * Checks a PIN against a locked account row, counting wrong tries: five in a row lock the PIN for 15 minutes, ten
 * block it until recovery. A right PIN clears the count. The caller commits either way, so the count is kept.
 */
async function checkPin(tx: Queryable, ctx: AccountContext, account: AccountRow, pin: string): Promise<PinError | null> {
  if (account.pin_blocked) return { code: "PIN_BLOCKED" };
  const lockedUntil = account.pin_locked_until === null ? 0 : Number(account.pin_locked_until);
  if (lockedUntil > ctx.now()) return { code: "PIN_LOCKED", until: lockedUntil };
  const right =
    account.pin_hash !== null &&
    account.pin_salt !== null &&
    /^\d{6}$/.test(pin) &&
    (await pinMatches(pin, account.pin_salt, account.pin_hash, ctx.secrets.accounts));
  if (right) {
    if (account.pin_failures > 0) await tx.query("UPDATE app.accounts SET pin_failures = 0, pin_locked_until = NULL WHERE id = $1", [account.id]);
    return null;
  }
  const failures = account.pin_failures + 1;
  const blocked = failures >= LIMITS.pinBlockAfter;
  const locked = !blocked && failures % LIMITS.pinLockAfter === 0;
  const until = ctx.now() + LIMITS.pinLockMinutes * MINUTE;
  await tx.query(
    `UPDATE app.accounts SET pin_failures = $2, pin_blocked = $3, pin_locked_until = CASE WHEN $4 THEN ${TS(5)} ELSE pin_locked_until END WHERE id = $1`,
    [account.id, failures, blocked, locked, until],
  );
  await record(tx, ctx, account.id, blocked ? "pin_blocked" : locked ? "pin_locked" : "pin_wrong");
  if (blocked) return { code: "PIN_BLOCKED" };
  if (locked) return { code: "PIN_LOCKED", until };
  return { code: "PIN_WRONG", triesLeft: LIMITS.pinLockAfter - (failures % LIMITS.pinLockAfter) };
}

async function openSession(tx: Queryable, ctx: AccountContext, accountId: string, deviceId: string): Promise<{ value: string; expiresAt: number }> {
  const session = token();
  const now = ctx.now();
  await tx.query(
    `INSERT INTO app.sessions (account_id, device_id, token_hash, proven_by, created_at, last_used_at, proven_at) VALUES ($1, $2, $3, 'pin', ${TS(4)}, ${TS(4)}, ${TS(4)})`,
    [accountId, deviceId, session.hash, now],
  );
  await record(tx, ctx, accountId, "signed_in");
  return { value: session.value, expiresAt: now + LIMITS.sessionIdleHours * HOUR };
}

/**
 * After the number is proven: makes the account and sets the PIN if there is none, or checks the PIN if there is.
 * Either way this device is trusted from now on, and a session starts. A wrong PIN leaves the proof usable, so the
 * person can try again within its ten minutes; the PIN's own limits apply.
 */
export async function signInWithProof(ctx: AccountContext, input: { readonly proof: string; readonly pin: string }): Promise<Result<SignedIn, SignInError>> {
  const salt = newSalt();
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<SignedIn | SignInError, never>> => {
    const now = ctx.now();
    const found = await tx.query(
      `SELECT id, phone FROM app.phone_codes WHERE proof_hash = $1 AND mode = $2 AND used_at IS NULL AND proven_at > ${TS(3)} FOR UPDATE`,
      [sha256(input.proof), ctx.mode, now - LIMITS.proofMinutes * MINUTE],
    );
    const challenge = found.rows[0] as { id: string; phone: string } | undefined;
    if (challenge === undefined) return ok({ code: "PROOF_INVALID" });
    const existing = await tx.query(`SELECT ${ACCOUNT_COLUMNS} FROM app.accounts WHERE mode = $1 AND phone = $2 FOR UPDATE`, [ctx.mode, challenge.phone]);
    let account = existing.rows[0] as AccountRow | undefined;
    let created = false;
    if (account === undefined || account.pin_hash === null) {
      const problem = pinProblem(input.pin);
      if (problem !== null) return ok({ code: "WEAK_PIN", reason: problem });
      const pinHash = await hashPin(input.pin, salt, ctx.secrets.accounts);
      if (account === undefined) {
        const made = await tx.query(
          `INSERT INTO app.accounts (mode, phone, pin_hash, pin_salt, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}) RETURNING ${ACCOUNT_COLUMNS}`,
          [ctx.mode, challenge.phone, pinHash, salt, now],
        );
        account = made.rows[0] as AccountRow;
        created = true;
        await record(tx, ctx, account.id, "account_created");
      } else {
        await tx.query("UPDATE app.accounts SET pin_hash = $2, pin_salt = $3 WHERE id = $1", [account.id, pinHash, salt]);
      }
      await record(tx, ctx, account.id, "pin_set");
    } else {
      const refused = await checkPin(tx, ctx, account, input.pin);
      if (refused !== null) return ok(refused);
    }
    await tx.query(`UPDATE app.phone_codes SET used_at = ${TS(2)} WHERE id = $1`, [challenge.id, now]);
    const device = token();
    const trusted = await tx.query(
      `INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, $2, ${TS(3)}, ${TS(4)}, ${TS(3)}) RETURNING id`,
      [account.id, device.hash, now, now + LIMITS.deviceDays * 24 * HOUR],
    );
    await record(tx, ctx, account.id, "device_trusted");
    const session = await openSession(tx, ctx, account.id, (trusted.rows[0] as { id: string }).id);
    return ok({ accountId: account.id, session: session.value, sessionExpiresAt: session.expiresAt, device: device.value, created });
  });
  return settled<SignedIn, SignInError>(outcome);
}

/** On a device trusted before: the PIN alone starts a session. An unknown, expired or revoked device is refused. */
export async function signInOnDevice(ctx: AccountContext, input: { readonly device: string; readonly pin: string }): Promise<Result<SignedIn, SignInError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<SignedIn | SignInError, never>> => {
    const now = ctx.now();
    const found = await tx.query(`SELECT id, account_id FROM app.devices WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > ${TS(2)}`, [
      sha256(input.device),
      now,
    ]);
    const device = found.rows[0] as { id: string; account_id: string } | undefined;
    if (device === undefined) return ok({ code: "DEVICE_UNKNOWN" });
    const locked = await tx.query(`SELECT ${ACCOUNT_COLUMNS} FROM app.accounts WHERE id = $1 AND mode = $2 FOR UPDATE`, [device.account_id, ctx.mode]);
    const account = locked.rows[0] as AccountRow | undefined;
    if (account === undefined) return ok({ code: "DEVICE_UNKNOWN" });
    const refused = await checkPin(tx, ctx, account, input.pin);
    if (refused !== null) return ok(refused);
    await tx.query(`UPDATE app.devices SET last_used_at = ${TS(2)} WHERE id = $1`, [device.id, now]);
    const session = await openSession(tx, ctx, account.id, device.id);
    return ok({ accountId: account.id, session: session.value, sessionExpiresAt: session.expiresAt, device: null, created: false });
  });
  return settled<SignedIn, SignInError>(outcome);
}

/** Inside the transaction a refusal is a value, so the counts it changed are committed; outside it is an error again. */
function settled<T extends object, E extends { readonly code: string }>(outcome: Result<T | E, never>): Result<T, E> {
  const value = (outcome as { readonly ok: true; readonly value: T | E }).value;
  return "code" in value ? err(value as E) : ok(value as T);
}

/* ---- Using a session ---- */

export type SessionInfo = {
  readonly accountId: string;
  readonly sessionId: string;
  /** When the PIN or passkey was last given in this session. */
  readonly provenAt: number;
};

/**
 * The session a bearer token names, if it is open: not signed out, used within the last two hours, and at most twelve
 * hours old. Using it moves its idle time on (written at most once a minute).
 */
export async function sessionFor(ctx: AccountContext, bearer: string): Promise<SessionInfo | null> {
  if (bearer.length < 20 || bearer.length > 100) return null;
  const now = ctx.now();
  const found = await ctx.pool.query(
    `SELECT s.id, s.account_id, ${MS("s.proven_at")} AS proven_at, ${MS("s.last_used_at")} AS last_used_at
       FROM app.sessions s JOIN app.accounts a ON a.id = s.account_id
      WHERE s.token_hash = $1 AND a.mode = $2 AND s.ended_at IS NULL AND s.last_used_at > ${TS(3)} AND s.created_at > ${TS(4)}`,
    [sha256(bearer), ctx.mode, now - LIMITS.sessionIdleHours * HOUR, now - LIMITS.sessionMaxHours * HOUR],
  );
  const row = found.rows[0] as { id: string; account_id: string; proven_at: string; last_used_at: string } | undefined;
  if (row === undefined) return null;
  if (now - Number(row.last_used_at) > MINUTE) await ctx.pool.query(`UPDATE app.sessions SET last_used_at = ${TS(2)} WHERE id = $1`, [row.id, now]);
  return { accountId: row.account_id, sessionId: row.id, provenAt: Number(row.proven_at) };
}

/** Whether the session's PIN or passkey was given recently enough for a money action (docs/04: step-up). */
export function steppedUp(ctx: AccountContext, session: SessionInfo): boolean {
  return ctx.now() - session.provenAt <= LIMITS.stepUpMinutes * MINUTE;
}

/** Giving the PIN again in a session, before a money action. The PIN's limits apply. */
export async function stepUp(
  ctx: AccountContext,
  session: SessionInfo,
  input: { readonly pin: string },
): Promise<Result<{ readonly provenAt: number }, PinError>> {
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<{ readonly provenAt: number } | PinError, never>> => {
    const locked = await tx.query(`SELECT ${ACCOUNT_COLUMNS} FROM app.accounts WHERE id = $1 FOR UPDATE`, [session.accountId]);
    const refused = await checkPin(tx, ctx, locked.rows[0] as AccountRow, input.pin);
    if (refused !== null) return ok(refused);
    const now = ctx.now();
    await tx.query(`UPDATE app.sessions SET proven_at = ${TS(2)} WHERE id = $1`, [session.sessionId, now]);
    await record(tx, ctx, session.accountId, "stepped_up");
    return ok({ provenAt: now });
  });
  return settled<{ readonly provenAt: number }, PinError>(outcome);
}

export async function signOut(ctx: AccountContext, session: SessionInfo): Promise<void> {
  await transact(ctx.pool, async (tx): Promise<Result<null, never>> => {
    await tx.query(`UPDATE app.sessions SET ended_at = ${TS(2)}, end_reason = 'signed_out' WHERE id = $1 AND ended_at IS NULL`, [session.sessionId, ctx.now()]);
    await record(tx, ctx, session.accountId, "signed_out");
    return ok(null);
  });
}

export type SessionListing = {
  readonly id: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly current: boolean;
};

/** The person's open sessions, newest first, so they can see where they are signed in and end any of them. */
export async function listSessions(ctx: AccountContext, session: SessionInfo): Promise<readonly SessionListing[]> {
  const now = ctx.now();
  const found = await ctx.pool.query(
    `SELECT id, ${MS("created_at")} AS created_at, ${MS("last_used_at")} AS last_used_at FROM app.sessions
      WHERE account_id = $1 AND ended_at IS NULL AND last_used_at > ${TS(2)} AND created_at > ${TS(3)} ORDER BY created_at DESC`,
    [session.accountId, now - LIMITS.sessionIdleHours * HOUR, now - LIMITS.sessionMaxHours * HOUR],
  );
  return (found.rows as { id: string; created_at: string; last_used_at: string }[]).map((row) => ({
    id: row.id,
    createdAt: Number(row.created_at),
    lastUsedAt: Number(row.last_used_at),
    current: row.id === session.sessionId,
  }));
}

/** Ends one of the person's own sessions, on any device. Another person's session is not found. */
export async function endSession(ctx: AccountContext, session: SessionInfo, sessionId: string): Promise<Result<null, { readonly code: "NOT_FOUND" }>> {
  if (!UUID.test(sessionId)) return err({ code: "NOT_FOUND" });
  return transact(ctx.pool, async (tx): Promise<Result<null, { readonly code: "NOT_FOUND" }>> => {
    const ended = await tx.query(
      `UPDATE app.sessions SET ended_at = ${TS(3)}, end_reason = 'ended_by_person' WHERE id = $1 AND account_id = $2 AND ended_at IS NULL RETURNING 1`,
      [sessionId, session.accountId, ctx.now()],
    );
    if (ended.rows.length === 0) return err({ code: "NOT_FOUND" });
    await record(tx, ctx, session.accountId, "session_ended");
    return ok(null);
  });
}
