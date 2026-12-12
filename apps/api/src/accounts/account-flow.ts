import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { err, type Mode, ok, type Result, unwrap } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { type Pool, transact, transactAsPerson } from "../platform/db.js";
import { keyFingerprint } from "../platform/key-fingerprint.js";
import { normalizePhone } from "./phone.js";
import { hashPin, newSalt, pinProblem } from "./pin.js";
import { codeMessage, type SmsSender } from "./sms.js";

export { keyFingerprint };

/**
 * People's accounts and sessions (docs/adr/0005-sign-in.md; docs/04, section 3).
 *
 * A phone number is proven by an SMS code; the code proves the number only. A PIN, with a device trusted that way,
 * signs the person in. Codes, device tokens and session tokens are random and kept only as hashes; the PIN as
 * Argon2id. Every event is recorded in `auth_events`, by account id, never with the number or a secret.
 *
 * The slow work (Argon2) is done before any row is locked, so a burst of requests for one account cannot hold the
 * database's connections; each transaction also gives up waiting for a lock after a few seconds.
 */

export interface AccountContext {
  readonly pool: Pool;
  readonly mode: Mode;
  readonly now: () => number;
  readonly sms: SmsSender;
  readonly secrets: {
    /** The accounts' own key: codes' keyed hashes and the PIN's Argon2 secret. Kept outside the database. */
    readonly accounts: string;
    /** The key before the last rotation, while PINs made with it are being re-made with the new one. */
    readonly accountsPrevious?: string | undefined;
  };
  /** Passkeys: the web app's own address, and the site name (its host) they belong to. */
  readonly passkeys: { readonly origin: string; readonly rpID: string; readonly rpName: string };
  /** Staff passkeys: the back office's own address and its host. Never the web app's, so neither passkey works on the other. */
  readonly staffPasskeys: { readonly origin: string; readonly rpID: string; readonly rpName: string };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const LIMITS = {
  codeMinutes: 10,
  codeTries: 5,
  /** Codes for one number asked from one network (its sender): in a minute, an hour and a day. */
  codesPerMinute: 1,
  codesPerHour: 3,
  codesPerDay: 5,
  /** Wrong codes for one number from one network, across its codes, in a day: then no more from there that day. */
  wrongCodesPerDay: 5,
  /**
   * Codes for one number from anyone in a day, and wrong codes for it from anyone: against flooding one person and
   * against guessing. Eight times one network's allowance and ten times its wrong codes, so shutting a number off
   * takes many networks (review of #198). A person who has signed in before needs no code: a trusted device and the
   * PIN, or a passkey, still sign them in.
   */
  codesPerDayAnyone: 40,
  wrongCodesPerDayAnyone: 50,
  /**
   * Codes for all numbers together in an hour: a ceiling on what an attacker can make us send to numbers without an
   * account. Once reached, those are withheld; numbers with an account still get theirs, sent without waiting for the
   * provider, so the answer is the same at once for both.
   */
  codesPerHourAll: 500,
  proofMinutes: 10,
  pinLockAfter: 5,
  pinLockMinutes: 15,
  pinBlockAfter: 10,
  deviceDays: 180,
  sessionIdleHours: 2,
  sessionMaxHours: 12,
  stepUpMinutes: 5,
  /** Codes, and the numbers in them, are forgotten after this. */
  keepCodesDays: 30,
} as const;

/** A fresh secret token for the person, and the hash we keep. */
export function token(): { readonly value: string; readonly hash: string } {
  const value = randomBytes(32).toString("base64url");
  return { value, hash: sha256(value) };
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The keys to try, newest first. */
function keys(ctx: AccountContext): readonly string[] {
  return ctx.secrets.accountsPrevious === undefined ? [ctx.secrets.accounts] : [ctx.secrets.accounts, ctx.secrets.accountsPrevious];
}

/** How many PINs were not made with the current key: while any are, the previous key must stay configured. */
export async function pinsOnOtherKeys(ctx: Pick<AccountContext, "pool" | "mode" | "secrets">): Promise<number> {
  const found = await ctx.pool.query("SELECT count(*)::int AS n FROM app.accounts WHERE mode = $1 AND pin_hash IS NOT NULL AND pin_key IS DISTINCT FROM $2", [
    ctx.mode,
    keyFingerprint(ctx.secrets.accounts),
  ]);
  return (found.rows[0] as { n: number }).n;
}

function keyed(key: string, purpose: string, value: string): string {
  return createHmac("sha256", key).update(`${purpose}:${value}`).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** A value's keyed hash for one purpose, with the accounts' key, which is kept outside the database. */
export function secretHash(ctx: Pick<AccountContext, "secrets">, purpose: string, value: string): string {
  return keyed(ctx.secrets.accounts, purpose, value);
}

/** Whether a stored keyed hash is of this value, with the current key or the one before it. */
export function matchesSecretHash(ctx: Pick<AccountContext, "secrets">, purpose: string, value: string, stored: string): boolean {
  return keys(ctx as AccountContext).some((key) => sameHex(keyed(key, purpose, value), stored));
}

/** Gives up waiting for a row lock after a few seconds rather than holding a connection. */
export async function shortLocks(tx: Queryable): Promise<void> {
  await tx.query("SET LOCAL lock_timeout = '3s'");
}

type AuthEvent =
  | "code_sent"
  | "code_withheld"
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
  | "session_ended"
  | "passkey_added"
  | "passkey_removed"
  | "passkey_refused";

export async function record(tx: Queryable, ctx: AccountContext, accountId: string | null, event: AuthEvent): Promise<void> {
  await tx.query(`INSERT INTO app.auth_events (mode, account_id, event, at) VALUES ($1, $2, $3, ${TS(4)})`, [ctx.mode, accountId, event, ctx.now()]);
}

/* ---- Proving a phone number ---- */

export type CodeError = { readonly code: "INVALID_PHONE" } | { readonly code: "TOO_MANY_CODES" } | { readonly code: "SMS_UNAVAILABLE" };

/**
 * Sends a six-digit code to a number. The answer is the same whether or not the number has an account.
 *
 * Counted per number and sender, the network the request came from (an IPv4 address, an IPv6 /48; null when unknown),
 * so someone who knows only a number uses up their own allowance for it, not its owner's (security audit, Dec 2026,
 * S4): one code a minute, three an hour, five a day, and none once five wrong codes came from there that day. Per
 * number from anyone: forty codes and fifty wrong codes a day. For all numbers together, a ceiling an hour, past
 * which codes to numbers without an account are withheld (stored and answered as if sent, never sent), and codes to
 * numbers with one are sent without waiting for the provider: neither the time nor the answer tells them apart.
 */
export async function sendCode(
  ctx: AccountContext,
  input: { readonly phone: string; readonly sender?: string | null },
): Promise<Result<{ readonly challengeId: string }, CodeError>> {
  const phone = normalizePhone(input.phone);
  if (phone === null) return err({ code: "INVALID_PHONE" });
  const sender = input.sender === undefined || input.sender === null || input.sender === "" ? null : input.sender.slice(0, 64);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const now = ctx.now();
  const made = await transact(
    ctx.pool,
    async (tx): Promise<Result<{ readonly id: string; readonly withheld: boolean; readonly ceiling: boolean }, CodeError>> => {
      await shortLocks(tx);
      // One request per number at a time, so two at once cannot both slip under the limit.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`phone:${ctx.mode}:${phone}`]);
      const recent = await tx.query(
        `SELECT count(*) FILTER (WHERE mine AND created_at > ${TS(4)})::int AS minute, count(*) FILTER (WHERE mine AND created_at > ${TS(5)})::int AS hour,
              count(*) FILTER (WHERE mine)::int AS day, coalesce(sum(tries) FILTER (WHERE mine), 0)::int AS wrong,
              count(*)::int AS day_anyone, coalesce(sum(tries), 0)::int AS wrong_anyone
         FROM (SELECT created_at, tries, sender IS NOT DISTINCT FROM $3 AS mine
                 FROM app.phone_codes WHERE mode = $1 AND phone = $2 AND created_at > ${TS(6)}) AS today`,
        [ctx.mode, phone, sender, now - MINUTE, now - HOUR, now - DAY],
      );
      const counts = recent.rows[0] as { minute: number; hour: number; day: number; wrong: number; day_anyone: number; wrong_anyone: number };
      if (
        counts.minute >= LIMITS.codesPerMinute ||
        counts.hour >= LIMITS.codesPerHour ||
        counts.day >= LIMITS.codesPerDay ||
        counts.wrong >= LIMITS.wrongCodesPerDay ||
        counts.day_anyone >= LIMITS.codesPerDayAnyone ||
        counts.wrong_anyone >= LIMITS.wrongCodesPerDayAnyone
      )
        return err({ code: "TOO_MANY_CODES" });
      const account = await tx.query("SELECT id FROM app.accounts WHERE mode = $1 AND phone = $2", [ctx.mode, phone]);
      const accountId = (account.rows[0] as { id: string } | undefined)?.id ?? null;
      // Counted only up to the ceiling, so a flood makes this no slower (index phone_codes_by_time).
      const all = await tx.query(
        `SELECT count(*)::int AS hour FROM (SELECT 1 FROM app.phone_codes WHERE mode = $1 AND created_at > ${TS(2)} LIMIT $3) AS recent`,
        [ctx.mode, now - HOUR, LIMITS.codesPerHourAll],
      );
      const ceiling = (all.rows[0] as { hour: number }).hour >= LIMITS.codesPerHourAll;
      // The ceiling holds back only numbers without an account, and says nothing: refusing them alone would tell who has one.
      const withheld = ceiling && accountId === null;
      const created = await tx.query(
        `INSERT INTO app.phone_codes (mode, phone, code_hash, expires_at, created_at, sender, withheld) VALUES ($1, $2, $3, ${TS(4)}, ${TS(5)}, $6, $7) RETURNING id`,
        [ctx.mode, phone, keyed(ctx.secrets.accounts, "code", code), now + LIMITS.codeMinutes * MINUTE, now, sender, withheld],
      );
      await record(tx, ctx, accountId, withheld ? "code_withheld" : "code_sent");
      return ok({ id: (created.rows[0] as { id: string }).id, withheld, ceiling });
    },
  );
  if (!made.ok) return made;
  if (made.value.withheld) return ok({ challengeId: made.value.id });
  // Sent after the code is stored, so no lock is held while the provider answers. A failed send still counts.
  const sending = ctx.sms.send(phone, codeMessage(code));
  if (made.value.ceiling) {
    // Past the ceiling a code withheld is answered at once, so a code sent is too, whatever the provider says
    // (review of #198): neither the wait nor SMS_UNAVAILABLE may tell a number with an account from one without.
    void sending.catch(() => undefined);
    return ok({ challengeId: made.value.id });
  }
  const sent = await sending;
  return sent.ok ? ok({ challengeId: made.value.id }) : sent;
}

export type VerifyError =
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "CODE_EXPIRED" }
  | { readonly code: "TOO_MANY_CODES" }
  | { readonly code: "CODE_WRONG"; readonly triesLeft: number };

type CodeRow = {
  id: string;
  code_hash: string;
  tries: number;
  expires_at: string;
  proven_at: string | null;
  phone: string;
  sender: string | null;
  withheld: boolean;
};

/**
 * Checks the code. The right code gives a one-time proof of the number, valid ten minutes, to set or enter the PIN,
 * and says whether the number already has an account. Five wrong tries use a code up; five wrong in a day from one
 * network, or fifty from anyone, across all the number's codes, stop it for the day. A withheld code, never sent, is
 * never right, though it is answered and counted the same.
 */
export async function verifyCode(
  ctx: AccountContext,
  input: { readonly challengeId: string; readonly code: string },
): Promise<Result<{ readonly proof: string; readonly hasAccount: boolean }, VerifyError>> {
  if (!UUID.test(input.challengeId)) return err({ code: "NOT_FOUND" });
  const proof = token();
  const outcome = await transact(ctx.pool, async (tx): Promise<Result<{ readonly proof: string; readonly hasAccount: boolean } | VerifyError, never>> => {
    await shortLocks(tx);
    const found = await tx.query(
      `SELECT id, code_hash, tries, ${MS("expires_at")} AS expires_at, proven_at, phone, sender, withheld FROM app.phone_codes WHERE id = $1 AND mode = $2 FOR UPDATE`,
      [input.challengeId, ctx.mode],
    );
    const row = found.rows[0] as CodeRow | undefined;
    if (row === undefined) return ok({ code: "NOT_FOUND" });
    if (row.proven_at !== null || Number(row.expires_at) <= ctx.now() || row.tries >= LIMITS.codeTries) return ok({ code: "CODE_EXPIRED" });
    // Every code of the number in the last day, under the same lock sendCode takes, so tries cannot race past the cap:
    // those asked from the same network as this one, and those from anyone.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`phone:${ctx.mode}:${row.phone}`]);
    const wrongToday = await tx.query(
      `SELECT coalesce(sum(tries) FILTER (WHERE sender IS NOT DISTINCT FROM $4), 0)::int AS wrong, coalesce(sum(tries), 0)::int AS wrong_anyone
         FROM app.phone_codes WHERE mode = $1 AND phone = $2 AND created_at > ${TS(3)}`,
      [ctx.mode, row.phone, ctx.now() - DAY, row.sender],
    );
    const wrong = wrongToday.rows[0] as { wrong: number; wrong_anyone: number };
    if (wrong.wrong >= LIMITS.wrongCodesPerDay || wrong.wrong_anyone >= LIMITS.wrongCodesPerDayAnyone) return ok({ code: "TOO_MANY_CODES" });
    const account = await tx.query("SELECT id, pin_hash IS NOT NULL AS has_pin FROM app.accounts WHERE mode = $1 AND phone = $2", [ctx.mode, row.phone]);
    const accountRow = account.rows[0] as { id: string; has_pin: boolean } | undefined;
    // A code never sent proves nothing, so guessing it is never right (review of #198).
    const right = !row.withheld && /^\d{6}$/.test(input.code) && keys(ctx).some((key) => sameHex(keyed(key, "code", input.code), row.code_hash));
    if (!right) {
      // A wrong code is kept as a try even though the answer is a refusal.
      await tx.query("UPDATE app.phone_codes SET tries = tries + 1 WHERE id = $1", [row.id]);
      await record(tx, ctx, accountRow?.id ?? null, "code_wrong");
      return ok({ code: "CODE_WRONG", triesLeft: LIMITS.codeTries - row.tries - 1 });
    }
    await tx.query(`UPDATE app.phone_codes SET proof_hash = $2, proven_at = ${TS(3)} WHERE id = $1`, [row.id, proof.hash, ctx.now()]);
    await record(tx, ctx, accountRow?.id ?? null, "phone_proven");
    return ok({ proof: proof.value, hasAccount: accountRow?.has_pin === true });
  });
  return settled<{ readonly proof: string; readonly hasAccount: boolean }, VerifyError>(outcome);
}

/** Forgets codes, and the numbers in them, after 30 days. Run by the worker. */
export async function forgetOldCodes(ctx: Pick<AccountContext, "pool" | "mode" | "now">, limit: number): Promise<number> {
  const forgotten = await ctx.pool.query(
    `DELETE FROM app.phone_codes WHERE id IN (SELECT id FROM app.phone_codes WHERE mode = $1 AND created_at < ${TS(2)} LIMIT $3) RETURNING 1`,
    [ctx.mode, ctx.now() - LIMITS.keepCodesDays * DAY, limit],
  );
  return forgotten.rows.length;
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
  /** The number, partly hidden (09•• ••• 567), when the client did not give it: signing in with a passkey. */
  readonly label?: string;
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

/** Which key, if any, the PIN matches the stored hash with: the current one, or the one before a rotation. */
type Verdict = "current" | "previous" | "wrong";

async function judgePin(ctx: AccountContext, pin: string, salt: Buffer | null, stored: Buffer | null): Promise<Verdict> {
  if (salt === null || stored === null || !/^\d{6}$/.test(pin)) return "wrong";
  const [current, previous] = keys(ctx);
  const matches = async (key: string): Promise<boolean> => {
    const candidate = await hashPin(pin, salt, key);
    return candidate.length === stored.length && timingSafeEqual(candidate, stored);
  };
  if (await matches(current as string)) return "current";
  return previous !== undefined && (await matches(previous)) ? "previous" : "wrong";
}

/** A PIN judged before the row was locked, with what it was judged against, to check nothing changed meanwhile. */
type Judged = { readonly verdict: Verdict; readonly against: Buffer | null };

async function judgeAccount(ctx: AccountContext, accountId: string, pin: string): Promise<Judged> {
  const found = await ctx.pool.query(`SELECT pin_hash, pin_salt, pin_blocked, ${MS("pin_locked_until")} AS pin_locked_until FROM app.accounts WHERE id = $1`, [
    accountId,
  ]);
  const row = found.rows[0] as { pin_hash: Buffer | null; pin_salt: Buffer | null; pin_blocked: boolean; pin_locked_until: string | null } | undefined;
  // A PIN that is blocked or locked is refused without being judged: no Argon2 for a request that cannot succeed (security
  // audit, S6). Judged against nothing, so checkPin judges it under the row's lock if that changed meanwhile.
  if (row === undefined || row.pin_blocked || (row.pin_locked_until !== null && Number(row.pin_locked_until) > ctx.now()))
    return { verdict: "wrong", against: null };
  return { verdict: await judgePin(ctx, pin, row.pin_salt, row.pin_hash), against: row.pin_hash };
}

/**
 * Applies a PIN's verdict to the locked account row, counting wrong tries: five in a row lock the PIN for 15 minutes,
 * ten block it until recovery. A right PIN clears the count, and one made with the old key is made again with the
 * new. If the PIN changed between judging and locking (rare), it is judged again under the lock.
 */
async function checkPin(tx: Queryable, ctx: AccountContext, account: AccountRow, pin: string, judged: Judged): Promise<PinError | null> {
  if (account.pin_blocked) return { code: "PIN_BLOCKED" };
  const lockedUntil = account.pin_locked_until === null ? 0 : Number(account.pin_locked_until);
  if (lockedUntil > ctx.now()) return { code: "PIN_LOCKED", until: lockedUntil };
  const unchanged = judged.against !== null && account.pin_hash !== null && judged.against.equals(account.pin_hash);
  const verdict = unchanged ? judged.verdict : await judgePin(ctx, pin, account.pin_salt, account.pin_hash);
  if (verdict !== "wrong") {
    if (account.pin_failures > 0) await tx.query("UPDATE app.accounts SET pin_failures = 0, pin_locked_until = NULL WHERE id = $1", [account.id]);
    // A PIN made before keys were recorded, but already on the current key, is recorded now.
    if (verdict === "current")
      await tx.query("UPDATE app.accounts SET pin_key = $2 WHERE id = $1 AND pin_key IS DISTINCT FROM $2", [account.id, keyFingerprint(ctx.secrets.accounts)]);
    if (verdict === "previous")
      await tx.query("UPDATE app.accounts SET pin_hash = $2, pin_key = $3 WHERE id = $1", [
        account.id,
        await hashPin(pin, account.pin_salt as Buffer, ctx.secrets.accounts),
        keyFingerprint(ctx.secrets.accounts),
      ]);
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

export async function openSession(
  tx: Queryable,
  ctx: AccountContext,
  accountId: string,
  deviceId: string,
  provenBy: "pin" | "passkey" = "pin",
  passkeyId: string | null = null,
): Promise<{ value: string; expiresAt: number }> {
  const session = token();
  const now = ctx.now();
  // Signing in with a passkey is not giving the PIN: money actions still ask for it (ADR 0005), so the session starts
  // with its PIN already too old for step-up.
  const provenAt = provenBy === "pin" ? now : now - (LIMITS.stepUpMinutes + 1) * MINUTE;
  await tx.query(
    `INSERT INTO app.sessions (account_id, device_id, token_hash, proven_by, created_at, last_used_at, proven_at, passkey_id)
     VALUES ($1, $2, $3, $5, ${TS(4)}, ${TS(4)}, ${TS(6)}, $7)`,
    [accountId, deviceId, session.hash, now, provenBy, provenAt, passkeyId],
  );
  await record(tx, ctx, accountId, "signed_in");
  return { value: session.value, expiresAt: now + LIMITS.sessionIdleHours * HOUR };
}

/** Trusts a new device for the account: its token, kept only as a hash, lets the PIN alone sign in for 180 days. */
export async function trustDevice(
  tx: Queryable,
  ctx: AccountContext,
  accountId: string,
  passkeyId: string | null = null,
): Promise<{ readonly id: string; readonly token: string }> {
  const device = token();
  const now = ctx.now();
  // The account's lock: a payout being sent to this person waits, and then sees this device (review of #81).
  await tx.query("SELECT 1 FROM app.accounts WHERE id = $1 FOR UPDATE", [accountId]);
  const trusted = await tx.query(
    `INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at, passkey_id) VALUES ($1, $2, ${TS(3)}, ${TS(4)}, ${TS(3)}, $5) RETURNING id`,
    [accountId, device.hash, now, now + LIMITS.deviceDays * DAY, passkeyId],
  );
  await record(tx, ctx, accountId, "device_trusted");
  return { id: (trusted.rows[0] as { id: string }).id, token: device.value };
}

/**
 * After the number is proven: makes the account and sets the PIN if there is none, or checks the PIN if there is.
 * Either way this device is trusted from now on, and a session starts. A wrong PIN leaves the proof usable, so the
 * person can try again within its ten minutes; the PIN's own limits apply.
 */
export async function signInWithProof(ctx: AccountContext, input: { readonly proof: string; readonly pin: string }): Promise<Result<SignedIn, SignInError>> {
  const proofHash = sha256(input.proof);
  // The cheap checks first: a proof that is not good now is refused before any Argon2 (security audit, S6).
  const before = await ctx.pool.query(
    `SELECT a.id, a.pin_hash IS NOT NULL AS has_pin FROM app.phone_codes c LEFT JOIN app.accounts a ON a.mode = c.mode AND a.phone = c.phone
      WHERE c.proof_hash = $1 AND c.mode = $2 AND c.used_at IS NULL AND c.proven_at > ${TS(3)}`,
    [proofHash, ctx.mode, ctx.now() - LIMITS.proofMinutes * MINUTE],
  );
  const proven = before.rows[0] as { id: string | null; has_pin: boolean | null } | undefined;
  if (proven === undefined) return err({ code: "PROOF_INVALID" });
  // Then the slow part, with nothing locked: the PIN judged against the account the proof is for, or hashed anew when
  // the account has none yet. Never both.
  const knownId = proven.id ?? undefined;
  const judged: Judged = knownId === undefined ? { verdict: "wrong", against: null } : await judgeAccount(ctx, knownId, input.pin);
  const salt = newSalt();
  const fresh = proven.has_pin !== true && pinProblem(input.pin) === null ? await hashPin(input.pin, salt, ctx.secrets.accounts) : null;

  const outcome = await transact(ctx.pool, async (tx): Promise<Result<SignedIn | SignInError, never>> => {
    await shortLocks(tx);
    const now = ctx.now();
    const found = await tx.query(
      `SELECT id, phone FROM app.phone_codes WHERE proof_hash = $1 AND mode = $2 AND used_at IS NULL AND proven_at > ${TS(3)} FOR UPDATE`,
      [proofHash, ctx.mode, now - LIMITS.proofMinutes * MINUTE],
    );
    const challenge = found.rows[0] as { id: string; phone: string } | undefined;
    if (challenge === undefined) return ok({ code: "PROOF_INVALID" });
    // A first sign-in for a new number: the row is made once, even when two arrive together; the second then
    // finds it and checks its PIN like any other.
    if (fresh !== null)
      await tx.query(`INSERT INTO app.accounts (mode, phone, created_at) VALUES ($1, $2, ${TS(3)}) ON CONFLICT (mode, phone) DO NOTHING`, [
        ctx.mode,
        challenge.phone,
        now,
      ]);
    const existing = await tx.query(
      `SELECT ${ACCOUNT_COLUMNS}, ${MS("created_at")} AS created_at FROM app.accounts WHERE mode = $1 AND phone = $2 FOR UPDATE`,
      [ctx.mode, challenge.phone],
    );
    const account = existing.rows[0] as (AccountRow & { created_at: string }) | undefined;
    let created = false;
    if (account === undefined || account.pin_hash === null) {
      const problem = pinProblem(input.pin);
      if (problem !== null) return ok({ code: "WEAK_PIN", reason: problem });
      // No PIN made beforehand: the account had one when looked at without the lock and has none now. Nothing does that
      // today; a PIN reset would. The proof stays usable, so the person simply tries again (review of #199).
      if (fresh === null || account === undefined) return ok({ code: "PROOF_INVALID" });
      await tx.query("UPDATE app.accounts SET pin_hash = $2, pin_salt = $3, pin_key = $4 WHERE id = $1", [
        account.id,
        fresh,
        salt,
        keyFingerprint(ctx.secrets.accounts),
      ]);
      created = Number(account.created_at) === now;
      if (created) await record(tx, ctx, account.id, "account_created");
      await record(tx, ctx, account.id, "pin_set");
    } else {
      const refused = await checkPin(tx, ctx, account, input.pin, account.id === knownId ? judged : { verdict: "wrong", against: null });
      if (refused !== null) return ok(refused);
    }
    await tx.query(`UPDATE app.phone_codes SET used_at = ${TS(2)} WHERE id = $1`, [challenge.id, now]);
    const device = await trustDevice(tx, ctx, account.id);
    const session = await openSession(tx, ctx, account.id, device.id);
    return ok({ accountId: account.id, session: session.value, sessionExpiresAt: session.expiresAt, device: device.token, created });
  });
  return settled<SignedIn, SignInError>(outcome);
}

/** On a device trusted before: the PIN alone starts a session. An unknown, expired or revoked device is refused. */
export async function signInOnDevice(ctx: AccountContext, input: { readonly device: string; readonly pin: string }): Promise<Result<SignedIn, SignInError>> {
  const deviceHash = sha256(input.device);
  const now = ctx.now();
  const found = await ctx.pool.query(
    `SELECT d.id, d.account_id FROM app.devices d JOIN app.accounts a ON a.id = d.account_id
      WHERE d.token_hash = $1 AND a.mode = $2 AND d.revoked_at IS NULL AND d.expires_at > ${TS(3)}`,
    [deviceHash, ctx.mode, now],
  );
  const device = found.rows[0] as { id: string; account_id: string } | undefined;
  if (device === undefined) return err({ code: "DEVICE_UNKNOWN" });
  const judged = await judgeAccount(ctx, device.account_id, input.pin);

  const outcome = await transact(ctx.pool, async (tx): Promise<Result<SignedIn | SignInError, never>> => {
    await shortLocks(tx);
    const locked = await tx.query(`SELECT ${ACCOUNT_COLUMNS} FROM app.accounts WHERE id = $1 FOR UPDATE`, [device.account_id]);
    const account = locked.rows[0] as AccountRow;
    // The device may have been revoked while the PIN was judged.
    // Locked for share, so a revoke cannot commit between this check and the new session.
    const still = await tx.query(`SELECT 1 FROM app.devices WHERE id = $1 AND revoked_at IS NULL AND expires_at > ${TS(2)} FOR SHARE`, [device.id, ctx.now()]);
    if (still.rows.length === 0) return ok({ code: "DEVICE_UNKNOWN" });
    const refused = await checkPin(tx, ctx, account, input.pin, judged);
    if (refused !== null) return ok(refused);
    await tx.query(`UPDATE app.devices SET last_used_at = ${TS(2)} WHERE id = $1`, [device.id, ctx.now()]);
    const session = await openSession(tx, ctx, account.id, device.id);
    return ok({ accountId: account.id, session: session.value, sessionExpiresAt: session.expiresAt, device: null, created: false });
  });
  return settled<SignedIn, SignInError>(outcome);
}

/** Inside the transaction a refusal is a value, so the counts it changed are committed; outside it is an error again. */
export function settled<T extends object, E extends { readonly code: string }>(outcome: Result<T | E, never>): Result<T, E> {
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
 * The session a bearer token names, if it is open: not signed out, used within the last two hours, at most twelve
 * hours old, on a device that is still trusted, for an account whose PIN is not blocked. Using it moves its idle time
 * on (written at most once a minute).
 */
export async function sessionFor(ctx: AccountContext, bearer: string, use: { readonly touch: boolean } = { touch: true }): Promise<SessionInfo | null> {
  if (bearer.length < 20 || bearer.length > 100) return null;
  const now = ctx.now();
  const found = await ctx.pool.query(
    `SELECT s.id, s.account_id, ${MS("s.proven_at")} AS proven_at, ${MS("s.last_used_at")} AS last_used_at
       FROM app.sessions s JOIN app.accounts a ON a.id = s.account_id JOIN app.devices d ON d.id = s.device_id
      WHERE s.token_hash = $1 AND a.mode = $2 AND s.ended_at IS NULL AND s.last_used_at > ${TS(3)} AND s.created_at > ${TS(4)}
        AND NOT a.pin_blocked AND d.revoked_at IS NULL AND d.expires_at > ${TS(5)}`,
    [sha256(bearer), ctx.mode, now - LIMITS.sessionIdleHours * HOUR, now - LIMITS.sessionMaxHours * HOUR, now],
  );
  const row = found.rows[0] as { id: string; account_id: string; proven_at: string; last_used_at: string } | undefined;
  if (row === undefined) return null;
  // A page only waiting to be told of a change is not someone using the service: it never keeps a session alive.
  if (use.touch && now - Number(row.last_used_at) > MINUTE)
    await ctx.pool.query(`UPDATE app.sessions SET last_used_at = ${TS(2)} WHERE id = $1`, [row.id, now]);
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
  const judged = await judgeAccount(ctx, session.accountId, input.pin);
  const outcome = await transactAsPerson(ctx.pool, session.accountId, async (tx): Promise<Result<{ readonly provenAt: number } | PinError, never>> => {
    await shortLocks(tx);
    const locked = await tx.query(`SELECT ${ACCOUNT_COLUMNS} FROM app.accounts WHERE id = $1 FOR UPDATE`, [session.accountId]);
    const refused = await checkPin(tx, ctx, locked.rows[0] as AccountRow, input.pin, judged);
    if (refused !== null) return ok(refused);
    const now = ctx.now();
    await tx.query(`UPDATE app.sessions SET proven_at = ${TS(2)} WHERE id = $1`, [session.sessionId, now]);
    await record(tx, ctx, session.accountId, "stepped_up");
    return ok({ provenAt: now });
  });
  return settled<{ readonly provenAt: number }, PinError>(outcome);
}

export async function signOut(ctx: AccountContext, session: SessionInfo): Promise<void> {
  await transactAsPerson(ctx.pool, session.accountId, async (tx): Promise<Result<null, never>> => {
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
  const found = unwrap(
    await transactAsPerson(ctx.pool, session.accountId, async (tx) =>
      ok(
        await tx.query(
          `SELECT id, ${MS("created_at")} AS created_at, ${MS("last_used_at")} AS last_used_at FROM app.sessions
            WHERE account_id = $1 AND ended_at IS NULL AND last_used_at > ${TS(2)} AND created_at > ${TS(3)} ORDER BY created_at DESC`,
          [session.accountId, now - LIMITS.sessionIdleHours * HOUR, now - LIMITS.sessionMaxHours * HOUR],
        ),
      ),
    ),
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
  return transactAsPerson(ctx.pool, session.accountId, async (tx): Promise<Result<null, { readonly code: "NOT_FOUND" }>> => {
    const ended = await tx.query(
      `UPDATE app.sessions SET ended_at = ${TS(3)}, end_reason = 'ended_by_person' WHERE id = $1 AND account_id = $2 AND ended_at IS NULL RETURNING 1`,
      [sessionId, session.accountId, ctx.now()],
    );
    if (ended.rows.length === 0) return err({ code: "NOT_FOUND" });
    await record(tx, ctx, session.accountId, "session_ended");
    return ok(null);
  });
}
