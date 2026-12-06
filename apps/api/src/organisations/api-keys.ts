import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { sha256, token } from "../accounts/account-flow.js";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { type Member, memberMay, type OrgContext, type OrgError } from "./org-flow.js";
import { LINKS_PAGE, PAGE_CURSOR } from "./payment-links.js";
import { type OrgPermission, type OrgRole, orgMay } from "./roles.js";

/**
 * An organisation's API keys (R4 step 2; docs/adr/0007-developer-platform.md, section 1). A key is the organisation's,
 * made by an owner, admin or developer, shown once and kept only as its SHA-256. It acts as its maker may, for its
 * organisation only, within its scopes: a scope a maker's role does not allow cannot be given, and a key whose maker
 * leaves, or loses the role, stops working with them.
 */

export const API_SCOPES = ["deals.read", "deals.write", "links.read", "links.write", "statements.read", "webhooks.manage"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** What a member's role must allow for each scope: a key never does more than its maker may. */
export const SCOPE_NEEDS: Readonly<Record<ApiScope, OrgPermission>> = {
  "deals.read": "org.read",
  "deals.write": "deals.act",
  "links.read": "org.read",
  "links.write": "deals.act",
  "statements.read": "statements.read",
  "webhooks.manage": "keys.manage",
};

export const KEY_LIMITS = { nameLength: 60, perMinute: 600 } as const;

/** A key's form: `esk_test_` (or, once live mode exists, `esk_live_`) and 32 random bytes in base64url. */
export const API_KEY = /^esk_(test|live)_[A-Za-z0-9_-]{43}$/;

export function isApiScope(value: unknown): value is ApiScope {
  return typeof value === "string" && (API_SCOPES as readonly string[]).includes(value);
}

/** Whether a member in `role` may give a key these scopes. */
export function mayGiveScopes(role: OrgRole, scopes: readonly ApiScope[]): boolean {
  return scopes.every((scope) => orgMay(role, SCOPE_NEEDS[scope]));
}

export type KeyView = {
  readonly id: string;
  readonly name: string;
  /** The key's last four characters, to tell keys apart: never more of it. */
  readonly lastFour: string;
  readonly scopes: readonly ApiScope[];
  readonly madeBy: string;
  readonly madeAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /** Why staff switched it off, when they did (review of #182); null when a member revoked it, or it is on. */
  readonly staffReason: KeysOffReason | null;
};

type KeyRow = {
  id: string;
  name: string;
  last_four: string;
  scopes: string[];
  made_by: string;
  made_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  staff_reason: KeysOffReason | null;
};

const KEY_COLUMNS = `id, name, last_four, scopes, made_by, ${MS("made_at")} AS made_at, ${MS("last_used_at")} AS last_used_at, ${MS("revoked_at")} AS revoked_at,
  (SELECT e.reason FROM app.organisation_events e WHERE e.key_id = api_keys.id AND e.event = 'key_revoked' AND e.reason IS NOT NULL LIMIT 1) AS staff_reason`;

const viewOf = (row: KeyRow): KeyView => ({
  id: row.id,
  name: row.name,
  lastFour: row.last_four,
  scopes: row.scopes.filter(isApiScope),
  madeBy: row.made_by,
  madeAt: Number(row.made_at),
  lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  staffReason: row.staff_reason,
});

async function keyEvent(tx: Queryable, ctx: OrgContext, organisationId: string, kind: "key_made" | "key_revoked", by: string, keyId: string) {
  await tx.query(`INSERT INTO app.organisation_events (organisation_id, event, by_id, key_id, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    organisationId,
    kind,
    by,
    keyId,
    ctx.now(),
  ]);
}

/**
 * Makes a key. The key itself is in the answer once: a repeat of the request gets `key: null`, as an invitation does,
 * since it is never stored, not even in the record of the request. If it was lost, revoke it and make another.
 */
export async function makeKey(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly name: string; readonly scopes: readonly string[] },
): Promise<Result<Answer<{ readonly key: string | null; readonly view: KeyView }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  const name = input.name.trim();
  const scopes = [...new Set(input.scopes)];
  if (name.length === 0 || name.length > KEY_LIMITS.nameLength || scopes.length === 0 || !scopes.every(isApiScope)) return err({ code: "INVALID_REQUEST" });
  // Live keys wait for live mode and its own review (ADR 0007, section 6), whatever else allows it.
  if (ctx.mode !== "test") return err({ code: "INVALID_REQUEST" });
  const made = token();
  const value = `esk_${ctx.mode}_${made.value}`;
  const done = await transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${member.userId} orgs.keys.make`, key: input.idempotencyKey, request: { organisationId: input.organisationId, name, scopes } },
      async (): Promise<Result<KeyView, OrgError>> => {
        const by = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!by.ok) return by;
        if (!mayGiveScopes(by.value, scopes)) return err({ code: "FORBIDDEN" });
        await holdKeys(tx, input.organisationId);
        const row = (
          await tx.query(
            `INSERT INTO app.api_keys (organisation_id, mode, name, key_hash, last_four, scopes, made_by, made_at)
             VALUES ($1, $2, $3, $4, $5, $6::text[], $7, ${TS(8)}) RETURNING ${KEY_COLUMNS}`,
            [input.organisationId, ctx.mode, name, sha256(value), value.slice(-4), scopes, member.userId, ctx.now()],
          )
        ).rows[0] as KeyRow;
        await keyEvent(tx, ctx, input.organisationId, "key_made", member.userId, row.id);
        return ok(viewOf(row));
      },
    ),
  );
  if (!done.ok) return done;
  return ok({ response: { key: done.value.replayed ? null : value, view: done.value.response }, replayed: done.value.replayed });
}

export type KeyPage = { readonly keys: readonly KeyView[]; readonly next: string | null };

/** The organisation's keys, newest first, revoked ones too, fifty at a time: for those who may manage them. */
export async function listKeys(
  ctx: OrgContext,
  member: Member,
  organisationId: string,
  input: { readonly after?: string | undefined } = {},
): Promise<Result<KeyPage, OrgError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  const cursor = input.after === undefined ? null : PAGE_CURSOR.exec(input.after);
  if (input.after !== undefined && cursor === null) return err({ code: "INVALID_REQUEST" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<KeyPage, OrgError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "keys.manage", "shared");
    if (!may.ok) return may;
    const found = await tx.query(
      `SELECT ${KEY_COLUMNS} FROM app.api_keys
        WHERE organisation_id = $1 AND mode = $2 AND ($3::bigint IS NULL OR (made_at, id) < (${TS(3)}, $4::uuid))
        ORDER BY made_at DESC, id DESC LIMIT ${LINKS_PAGE + 1}`,
      [organisationId, ctx.mode, cursor?.[1] ?? null, cursor?.[2] ?? null],
    );
    const keys = (found.rows as KeyRow[]).slice(0, LINKS_PAGE).map(viewOf);
    const last = keys.at(-1);
    return ok({ keys, next: found.rows.length > LINKS_PAGE && last !== undefined ? `${last.madeAt}.${last.id}` : null });
  });
}

/** Revokes a key at once. Revoking one already revoked changes nothing. */
export async function revokeKey(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly keyId: string },
): Promise<Result<Answer<KeyView>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId) || !UUID.test(input.keyId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${member.userId} orgs.keys.revoke`, key: input.idempotencyKey, request: { organisationId: input.organisationId, keyId: input.keyId } },
      async (): Promise<Result<KeyView, OrgError>> => {
        const may = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!may.ok) return may;
        const found = await tx.query(`SELECT revoked_at FROM app.api_keys WHERE id = $1 AND organisation_id = $2 AND mode = $3 FOR UPDATE`, [
          input.keyId,
          input.organisationId,
          ctx.mode,
        ]);
        if (found.rows.length === 0) return err({ code: "NOT_FOUND" });
        if ((found.rows[0] as { revoked_at: string | null }).revoked_at === null) {
          await tx.query(`UPDATE app.api_keys SET revoked_by = $2, revoked_at = ${TS(3)} WHERE id = $1`, [input.keyId, member.userId, ctx.now()]);
          await keyEvent(tx, ctx, input.organisationId, "key_revoked", member.userId, input.keyId);
        }
        const row = (await tx.query(`SELECT ${KEY_COLUMNS} FROM app.api_keys WHERE id = $1`, [input.keyId])).rows[0] as KeyRow;
        return ok(viewOf(row));
      },
    ),
  );
}

/** Why staff switched off an organisation's keys. */
export const KEYS_OFF_REASONS = ["key_leaked", "abuse", "organisation_asked", "other"] as const;
export type KeysOffReason = (typeof KEYS_OFF_REASONS)[number];

/**
 * Making a key and switching all of them off take this lock first, so no key made at the same moment outlives the
 * switching off.
 */
async function holdKeys(tx: Queryable, organisationId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('api_keys:' || $1, 0))", [organisationId]);
}

/**
 * Staff revoke every key of one organisation in this mode at once, in an incident (docs/04, section 9; docs/incidents.md:
 * a key leaked, abuse). Protective, so never delayed by a second check. Each key revoked is recorded in the
 * organisation's history as any revoking is, by `staff:` and the staff member's id, with the reason. The organisation's
 * members can make new keys afterwards. Doing it again revokes any made since.
 */
export type KeysOff = { readonly organisationId: string; readonly revoked: readonly string[]; readonly endpointsOff: readonly string[] };

export async function revokeAllKeys(
  ctx: OrgContext,
  staffId: string,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly reason: KeysOffReason },
): Promise<Result<Answer<KeysOff>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  const request = { organisationId: input.organisationId, reason: input.reason };
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(tx, { scope: `staff:${staffId} orgs.keys.revoke_all`, key: input.idempotencyKey, request }, async (): Promise<Result<KeysOff, OrgError>> => {
      const found = await tx.query("SELECT 1 FROM app.organisations WHERE id = $1 AND mode = $2", [input.organisationId, ctx.mode]);
      if (found.rows.length === 0) return err({ code: "NOT_FOUND" });
      await holdKeys(tx, input.organisationId);
      const by = `staff:${staffId}`;
      const revoked = await tx.query(
        `UPDATE app.api_keys SET revoked_by = $3, revoked_at = ${TS(4)} WHERE organisation_id = $1 AND mode = $2 AND revoked_at IS NULL RETURNING id`,
        [input.organisationId, ctx.mode, by, ctx.now()],
      );
      const ids = (revoked.rows as { id: string }[]).map((row) => row.id).sort();
      for (const keyId of ids)
        await tx.query(
          `INSERT INTO app.organisation_events (organisation_id, event, by_id, key_id, reason, at) VALUES ($1, 'key_revoked', $2, $3, $4, ${TS(5)})`,
          [input.organisationId, by, keyId, input.reason, ctx.now()],
        );
      // An endpoint made with one of them could be the attacker's address: switched off too (review of #182).
      const hooks = await tx.query(
        `UPDATE app.webhook_endpoints SET disabled_by = $3, disabled_at = ${TS(4)}, disabled_reason = 'by_staff'
            WHERE organisation_id = $1 AND api_key_id = ANY($2::uuid[]) AND disabled_at IS NULL RETURNING id`,
        [input.organisationId, ids, by, ctx.now()],
      );
      const endpointsOff = (hooks.rows as { id: string }[]).map((row) => row.id).sort();
      return ok({ organisationId: input.organisationId, revoked: ids, endpointsOff });
    }),
  );
}

/** Who a request's key is: the key, its organisation, its maker and its scopes. Null for anything else. */
export interface KeyCaller {
  readonly keyId: string;
  readonly organisationId: string;
  readonly madeBy: string;
  readonly scopes: readonly ApiScope[];
}

export async function keyCaller(ctx: OrgContext, presented: string): Promise<KeyCaller | null> {
  if (!API_KEY.test(presented) || !presented.startsWith(`esk_${ctx.mode}_`)) return null;
  const found = await ctx.pool.query("SELECT id, organisation_id, made_by, scopes FROM app.api_key_for($1, $2)", [sha256(presented), ctx.mode]);
  const row = found.rows[0] as { id: string; organisation_id: string; made_by: string; scopes: string[] } | undefined;
  if (row === undefined) return null;
  await ctx.pool.query(`SELECT app.api_key_used($1, ${TS(2)})`, [row.id, ctx.now()]);
  return { keyId: row.id, organisationId: row.organisation_id, madeBy: row.made_by, scopes: row.scopes.filter(isApiScope) };
}
