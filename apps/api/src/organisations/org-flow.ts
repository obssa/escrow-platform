import { randomUUID } from "node:crypto";
import { err, type Mode, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { sha256, token } from "../accounts/account-flow.js";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { actingKey } from "../platform/acting-key.js";
import { type Pool, transactFor } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { isOrgRole, mayGiveRole, type OrgPermission, type OrgRole, orgMay } from "./roles.js";

/**
 * Organisations, their members and invitations (R3 step 2; docs/adr/0006-organisations-and-payment-links.md).
 *
 * Every read and write acts for one organisation through `transactFor`, so row-level security shows only its rows. A
 * person's own list of organisations, and the organisation an invitation is for, are read through the two functions
 * made for that before a tenant is known.
 */

export interface OrgContext {
  readonly pool: Pool;
  readonly mode: Mode;
  readonly now: () => number;
}

/** Who acts: a person, by their party id (an account's id, or a name in test mode). */
export interface Member {
  readonly userId: string;
  /** The organisation's API key the request came with: then `userId` is its maker (ADR 0007, section 1). */
  readonly apiKey?: { readonly id: string; readonly organisationId: string };
}

/** Whose idempotency keys these are: a member's own, and each of the organisation's keys its own (review of #142). */
export const memberScope = (member: Member): string => `user:${member.userId}${member.apiKey === undefined ? "" : `#${member.apiKey.id}`}`;

export const ORG_LIMITS = { inviteDays: 7, nameLength: 100 } as const;
const DAY = 24 * 3_600_000;

export type OrgError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "FORBIDDEN" }
  | { readonly code: "INVALID_REQUEST" }
  | { readonly code: "INVITE_INVALID" }
  | { readonly code: "ALREADY_MEMBER" }
  /** An organisation always keeps at least one owner. */
  | { readonly code: "LAST_OWNER" }
  /** Live organisations wait for business verification (ADR 0006, section 1). */
  | { readonly code: "ORGANISATIONS_TEST_ONLY" };

export interface OrgView {
  readonly id: string;
  readonly name: string;
  /** The reader's own role. */
  readonly role: OrgRole;
  /**
   * Its members. `label` is how the others recognise each one: an account's phone number with most of it hidden
   * (09•• ••• 567, as the person sees their own), or a test-mode name. Never the whole number.
   */
  readonly members: readonly { readonly memberId: string; readonly label: string; readonly role: OrgRole; readonly addedAt: number }[];
  /** Open invitations: only for someone who may manage members. */
  readonly invites: readonly { readonly id: string; readonly role: OrgRole; readonly expiresAt: number }[];
}

/** A phone number as its owner recognises it, mostly hidden: +251911234567 is 09•• ••• 567. */
export function phoneHint(phone: string): string {
  const local = `0${phone.replace(/^\+251/, "")}`;
  return `${local.slice(0, 2)}•• ••• ${local.slice(-3)}`;
}

/** The reader's role in the organisation, read in its own transaction; null when they are not a member. */
export async function roleIn(tx: Queryable, organisationId: string, memberId: string): Promise<OrgRole | null> {
  const found = await tx.query("SELECT role FROM app.organisation_members WHERE organisation_id = $1 AND member_id = $2 AND removed_at IS NULL", [
    organisationId,
    memberId,
  ]);
  const role = (found.rows[0] as { role: string } | undefined)?.role;
  return isOrgRole(role) ? role : null;
}

/**
 * Member changes to one organisation go one at a time, so the owner count is always right. An advisory lock, as for
 * phone numbers and limits: the service may not update an organisation's row, so it may not lock it FOR UPDATE either.
 */
async function lockOrganisation(tx: Queryable, ctx: OrgContext, organisationId: string, mode: "exclusive" | "shared" = "exclusive"): Promise<boolean> {
  const lock = mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await tx.query(`SELECT ${lock}(hashtextextended($1, 0))`, [`org:${organisationId}`]);
  const found = await tx.query("SELECT 1 FROM app.organisations WHERE id = $1 AND mode = $2", [organisationId, ctx.mode]);
  return found.rows.length > 0;
}

async function event(
  tx: Queryable,
  ctx: OrgContext,
  organisationId: string,
  kind: "created" | "invited" | "invite_revoked" | "joined" | "role_changed" | "removed",
  by: string,
  member: string | null,
  role: OrgRole | null,
): Promise<void> {
  await tx.query(`INSERT INTO app.organisation_events (organisation_id, event, by_id, member_id, role, at) VALUES ($1, $2, $3, $4, $5, ${TS(6)})`, [
    organisationId,
    kind,
    by,
    member,
    role,
    ctx.now(),
  ]);
}

/** A member's role, after checking they are one and may do `permission`. */
export async function memberMay(
  tx: Queryable,
  ctx: OrgContext,
  organisationId: string,
  member: Member,
  permission: OrgPermission,
  /**
   * Exclusive for a change of members, which go one at a time. Shared for anything else (links, reads): it still waits for
   * a change of members, so the role read is current, without holding up the organisation's payouts (review of #118).
   */
  lock: "exclusive" | "shared" = "exclusive",
): Promise<Result<OrgRole, OrgError>> {
  if (!(await lockOrganisation(tx, ctx, organisationId, lock))) return err({ code: "NOT_FOUND" });
  const role = await roleIn(tx, organisationId, member.userId);
  // Someone not in it learns nothing about it.
  if (role === null) return err({ code: "NOT_FOUND" });
  if (!orgMay(role, permission)) return err({ code: "FORBIDDEN" });
  // A key revoked since the request came in does nothing (review of #141).
  return (await actingKey(tx, member.apiKey)) ? ok(role) : err({ code: "FORBIDDEN" });
}

/** Makes an organisation, with the person who made it as its first owner. In the service's own mode. */
export async function createOrganisation(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly name: string },
): Promise<Result<Answer<{ readonly id: string; readonly name: string }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (ctx.mode !== "test") return err({ code: "ORGANISATIONS_TEST_ONLY" });
  const name = input.name.trim();
  if (name.length < 1 || name.length > ORG_LIMITS.nameLength) return err({ code: "INVALID_REQUEST" });
  const id = randomUUID();
  return transactFor(ctx.pool, id, (tx) =>
    idempotent(tx, { scope: `user:${member.userId} orgs.create`, key: input.idempotencyKey, request: { name } }, async () => {
      await tx.query(`INSERT INTO app.organisations (id, mode, name, created_by, created_at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
        id,
        ctx.mode,
        name,
        member.userId,
        ctx.now(),
      ]);
      await tx.query(`INSERT INTO app.organisation_members (organisation_id, member_id, role, added_by, added_at) VALUES ($1, $2, 'owner', $2, ${TS(3)})`, [
        id,
        member.userId,
        ctx.now(),
      ]);
      await event(tx, ctx, id, "created", member.userId, member.userId, "owner");
      return ok({ id, name });
    }),
  );
}

/** The organisations a person belongs to, with their role in each. */
export async function organisationsOf(
  ctx: OrgContext,
  member: Member,
): Promise<readonly { readonly id: string; readonly name: string; readonly role: OrgRole }[]> {
  const found = await ctx.pool.query("SELECT id, name, role FROM app.organisations_of($1, $2)", [member.userId, ctx.mode]);
  return (found.rows as { id: string; name: string; role: string }[]).flatMap((row) => (isOrgRole(row.role) ? [{ ...row, role: row.role }] : []));
}

/** One organisation as a member sees it. */
export async function organisationFor(ctx: OrgContext, member: Member, organisationId: string): Promise<Result<OrgView, OrgError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<OrgView, OrgError>> => {
    const found = await tx.query("SELECT name FROM app.organisations WHERE id = $1 AND mode = $2", [organisationId, ctx.mode]);
    const row = found.rows[0] as { name: string } | undefined;
    const role = row === undefined ? null : await roleIn(tx, organisationId, member.userId);
    if (row === undefined || role === null) return err({ code: "NOT_FOUND" });
    const members = await tx.query(
      `SELECT m.member_id, m.role, ${MS("m.added_at")} AS added_at, a.phone FROM app.organisation_members m
         LEFT JOIN app.accounts a ON a.id::text = m.member_id AND a.mode = $2
        WHERE m.organisation_id = $1 AND m.removed_at IS NULL ORDER BY m.added_at, m.id`,
      [organisationId, ctx.mode],
    );
    const invites = orgMay(role, "members.manage")
      ? await tx.query(
          `SELECT id, role, ${MS("expires_at")} AS expires_at FROM app.organisation_invites
            WHERE organisation_id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${TS(2)} ORDER BY made_at, id`,
          [organisationId, ctx.now()],
        )
      : { rows: [] };
    return ok({
      id: organisationId,
      name: row.name,
      role,
      members: (members.rows as { member_id: string; role: OrgRole; added_at: string; phone: string | null }[]).map((m) => ({
        memberId: m.member_id,
        label: m.phone === null ? m.member_id : phoneHint(m.phone),
        role: m.role,
        addedAt: Number(m.added_at),
      })),
      invites: (invites.rows as { id: string; role: OrgRole; expires_at: string }[]).map((i) => ({ id: i.id, role: i.role, expiresAt: Number(i.expires_at) })),
    });
  });
}

/** An owner or admin invites someone with a role. The invitation is shown once; only its hash is kept. */
export async function inviteMember(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly role: string },
): Promise<Result<Answer<{ readonly invite: string | null; readonly expiresAt: number }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  const role = input.role;
  if (!isOrgRole(role)) return err({ code: "INVALID_REQUEST" });
  const made = token();
  // The invitation is shown once and never stored, not even in the record of this request: a repeat of it gets
  // `invite: null` (as staff invitations do). If it was lost, withdraw it and make another (review of #115).
  const done = await transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${member.userId} orgs.invite`, key: input.idempotencyKey, request: { organisationId: input.organisationId, role } },
      async (): Promise<Result<{ readonly expiresAt: number }, OrgError>> => {
        const by = await memberMay(tx, ctx, input.organisationId, member, "members.manage");
        if (!by.ok) return by;
        if (!mayGiveRole(by.value, null, role)) return err({ code: "FORBIDDEN" });
        const expiresAt = ctx.now() + ORG_LIMITS.inviteDays * DAY;
        await tx.query(
          `INSERT INTO app.organisation_invites (organisation_id, role, token_hash, made_by, made_at, expires_at) VALUES ($1, $2, $3, $4, ${TS(5)}, ${TS(6)})`,
          [input.organisationId, role, made.hash, member.userId, ctx.now(), expiresAt],
        );
        await event(tx, ctx, input.organisationId, "invited", member.userId, null, role);
        return ok({ expiresAt });
      },
    ),
  );
  if (!done.ok) return done;
  return ok({ response: { invite: done.value.replayed ? null : made.value, expiresAt: done.value.response.expiresAt }, replayed: done.value.replayed });
}

/** An owner or admin withdraws an invitation not yet used. */
export async function revokeInvite(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly inviteId: string },
): Promise<Result<Answer<{ readonly revoked: true }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId) || !UUID.test(input.inviteId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      {
        scope: `user:${member.userId} orgs.revoke_invite`,
        key: input.idempotencyKey,
        request: { organisationId: input.organisationId, inviteId: input.inviteId },
      },
      async () => {
        const by = await memberMay(tx, ctx, input.organisationId, member, "members.manage");
        if (!by.ok) return by;
        const found = await tx.query(
          "SELECT role FROM app.organisation_invites WHERE id = $1 AND organisation_id = $2 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE",
          [input.inviteId, input.organisationId],
        );
        const invited = (found.rows[0] as { role: OrgRole } | undefined)?.role;
        if (invited === undefined) return err({ code: "NOT_FOUND" });
        if (!mayGiveRole(by.value, null, invited)) return err({ code: "FORBIDDEN" });
        await tx.query(`UPDATE app.organisation_invites SET revoked_at = ${TS(2)} WHERE id = $1`, [input.inviteId, ctx.now()]);
        await event(tx, ctx, input.organisationId, "invite_revoked", member.userId, null, invited);
        return ok({ revoked: true as const });
      },
    ),
  );
}

/** A signed-in person joins with an invitation. */
export async function acceptInvite(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly invite: string },
): Promise<Result<Answer<{ readonly organisationId: string; readonly role: OrgRole }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(input.invite)) return err({ code: "INVITE_INVALID" });
  const hash = sha256(input.invite);
  const found = await ctx.pool.query("SELECT app.organisation_of_invite($1, $2) AS id", [hash, ctx.mode]);
  const organisationId = (found.rows[0] as { id: string | null }).id;
  if (organisationId === null) return err({ code: "INVITE_INVALID" });
  return transactFor(ctx.pool, organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${member.userId} orgs.join`, key: input.idempotencyKey, request: { hash } },
      async (): Promise<Result<{ readonly organisationId: string; readonly role: OrgRole }, OrgError>> => {
        if (!(await lockOrganisation(tx, ctx, organisationId))) return err({ code: "INVITE_INVALID" });
        const invite = await tx.query(
          `SELECT id, role FROM app.organisation_invites
          WHERE token_hash = $1 AND organisation_id = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${TS(3)} FOR UPDATE`,
          [hash, organisationId, ctx.now()],
        );
        const row = invite.rows[0] as { id: string; role: OrgRole } | undefined;
        if (row === undefined) return err({ code: "INVITE_INVALID" });
        if ((await roleIn(tx, organisationId, member.userId)) !== null) return err({ code: "ALREADY_MEMBER" });
        await tx.query(`UPDATE app.organisation_invites SET used_by = $2, used_at = ${TS(3)} WHERE id = $1`, [row.id, member.userId, ctx.now()]);
        await tx.query(
          `INSERT INTO app.organisation_members (organisation_id, member_id, role, added_by, added_at)
         SELECT $1, $2, $3, made_by, ${TS(4)} FROM app.organisation_invites WHERE id = $5`,
          [organisationId, member.userId, row.role, ctx.now(), row.id],
        );
        await event(tx, ctx, organisationId, "joined", member.userId, member.userId, row.role);
        return ok({ organisationId, role: row.role });
      },
    ),
  );
}

async function owners(tx: Queryable, organisationId: string): Promise<number> {
  const found = await tx.query("SELECT count(*)::int AS n FROM app.organisation_members WHERE organisation_id = $1 AND role = 'owner' AND removed_at IS NULL", [
    organisationId,
  ]);
  return (found.rows[0] as { n: number }).n;
}

/** An owner or admin changes a member's role. An organisation always keeps an owner. */
export async function changeRole(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly memberId: string; readonly role: string },
): Promise<Result<Answer<{ readonly memberId: string; readonly role: OrgRole }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  const role = input.role;
  if (!isOrgRole(role)) return err({ code: "INVALID_REQUEST" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      {
        scope: `user:${member.userId} orgs.role`,
        key: input.idempotencyKey,
        request: { organisationId: input.organisationId, memberId: input.memberId, role },
      },
      async () => {
        const by = await memberMay(tx, ctx, input.organisationId, member, "members.manage");
        if (!by.ok) return by;
        const from = await roleIn(tx, input.organisationId, input.memberId);
        if (from === null) return err({ code: "NOT_FOUND" });
        if (!mayGiveRole(by.value, from, role)) return err({ code: "FORBIDDEN" });
        if (from === "owner" && role !== "owner" && (await owners(tx, input.organisationId)) <= 1) return err({ code: "LAST_OWNER" });
        await tx.query("UPDATE app.organisation_members SET role = $3 WHERE organisation_id = $1 AND member_id = $2 AND removed_at IS NULL", [
          input.organisationId,
          input.memberId,
          role,
        ]);
        await event(tx, ctx, input.organisationId, "role_changed", member.userId, input.memberId, role);
        return ok({ memberId: input.memberId, role });
      },
    ),
  );
}

/** An owner or admin removes a member, or a member leaves. An organisation always keeps an owner. */
export async function removeMember(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly memberId: string },
): Promise<Result<Answer<{ readonly removed: true }>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${member.userId} orgs.remove`, key: input.idempotencyKey, request: { organisationId: input.organisationId, memberId: input.memberId } },
      async () => {
        const leaving = input.memberId === member.userId;
        const by = await memberMay(tx, ctx, input.organisationId, member, leaving ? "org.read" : "members.manage");
        if (!by.ok) return by;
        const role = await roleIn(tx, input.organisationId, input.memberId);
        if (role === null) return err({ code: "NOT_FOUND" });
        if (!leaving && role === "owner" && by.value !== "owner") return err({ code: "FORBIDDEN" });
        if (role === "owner" && (await owners(tx, input.organisationId)) <= 1) return err({ code: "LAST_OWNER" });
        await tx.query(`UPDATE app.organisation_members SET removed_at = ${TS(3)} WHERE organisation_id = $1 AND member_id = $2 AND removed_at IS NULL`, [
          input.organisationId,
          input.memberId,
          ctx.now(),
        ]);
        await event(tx, ctx, input.organisationId, "removed", member.userId, input.memberId, role);
        // The keys they made go with them: they still hold the keys, and joining again must not bring them back.
        const revoked = await tx.query(
          `UPDATE app.api_keys SET revoked_by = $3, revoked_at = ${TS(4)} WHERE organisation_id = $1 AND made_by = $2 AND revoked_at IS NULL RETURNING id`,
          [input.organisationId, input.memberId, member.userId, ctx.now()],
        );
        for (const row of revoked.rows as { id: string }[])
          await tx.query(`INSERT INTO app.organisation_events (organisation_id, event, by_id, key_id, at) VALUES ($1, 'key_revoked', $2, $3, ${TS(4)})`, [
            input.organisationId,
            member.userId,
            row.id,
            ctx.now(),
          ]);
        return ok({ removed: true as const });
      },
    ),
  );
}
