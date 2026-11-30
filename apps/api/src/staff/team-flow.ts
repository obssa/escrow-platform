import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { type AccountContext, keyFingerprint, token } from "../accounts/account-flow.js";
import { closeWorkFor } from "../backoffice/work.js";
import { type Context, MS, TS, UUID } from "../deals/agreement-flow.js";
import { STAFF_ROLES, type Staff, type StaffRole } from "../http/auth.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { codeHash, newConfirmationCode, STAFF_LIMITS } from "./staff-flow.js";

/**
 * Managing staff from the back office (docs/04, section 3: staff roles and the rules for every role; docs/adr/0005-sign-in.md,
 * section 4). Giving someone access is never one person's act: an administrator puts forward an invitation or a new
 * role, and it takes effect only when a second person with the right to approve (administrator, finance, compliance)
 * approves it. Nobody approves what they put forward, nor a change to their own access. Taking access away is
 * immediate: an administrator disables someone, their sessions end at once and what waits on them is cancelled.
 *
 * An invitation's link is made when it is put forward and shown once, to whoever put it forward; it works only once
 * approved, and then for 24 hours. Only its hash is kept, and it is never part of a stored answer to a repeated request.
 */

type BaseContext = Pick<Context, "pool" | "mode" | "now">;
type TeamContext = BaseContext & Pick<AccountContext, "secrets">;

const HOUR = 3_600_000;

/** How long a change waits for a second person before it lapses and must be put forward again. */
const CHANGE_HOURS = STAFF_LIMITS.changeHours;

export type TeamError =
  | IdempotencyError
  | { readonly code: "INVALID_REQUEST" }
  | { readonly code: "NOT_FOUND" }
  /** Nobody changes, approves or turns down a change to their own access. */
  | { readonly code: "OWN_CHANGE" }
  /** Nobody approves what they put forward. */
  | { readonly code: "SAME_PERSON" }
  /** A role change for this person is already waiting. */
  | { readonly code: "CHANGE_OPEN" }
  /** Decided, cancelled, or waited too long. */
  | { readonly code: "CHANGE_CLOSED" }
  /** The person's role changed, or they or whoever put it forward were disabled or stopped being an administrator. */
  | { readonly code: "CHANGE_STALE" }
  /** One of the two invited the other, directly or through people they invited. */
  | { readonly code: "INVITED_BY_THEM" }
  /** Whoever approves is disabled, or no longer in a role that approves. */
  | { readonly code: "FORBIDDEN" };

type Event =
  | "invited"
  | "change_proposed"
  | "change_approved"
  | "change_refused"
  | "change_cancelled"
  | "change_lapsed"
  | "role_changed"
  | "disabled"
  | "invite_revoked";

async function record(tx: Queryable, ctx: BaseContext, staffId: string | null, event: Event, by: string, changeId: string | null = null): Promise<void> {
  await tx.query(`INSERT INTO app.staff_events (mode, staff_id, event, by_staff, change_id, at) VALUES ($1, $2, $3, $4, $5, ${TS(6)})`, [
    ctx.mode,
    staffId,
    event,
    by,
    changeId,
    ctx.now(),
  ]);
}

const isRole = (role: string): role is StaffRole => (STAFF_ROLES as readonly string[]).includes(role);

/* ---- Reading ---- */

export type TeamMember = {
  readonly staffId: string;
  readonly name: string;
  readonly role: StaffRole;
  readonly createdAt: number;
  readonly disabledAt: number | null;
  /** They made their passkey on their invitation. */
  readonly enrolled: boolean;
  readonly lastSignedInAt: number | null;
};

/** Everyone on the staff of this mode: those still able to sign in first, then by name. */
export async function listTeam(ctx: BaseContext): Promise<{ readonly members: readonly TeamMember[] }> {
  const found = await ctx.pool.query(
    `SELECT s.id, s.name, s.role, ${MS("s.created_at")} AS created_at, ${MS("s.disabled_at")} AS disabled_at,
            EXISTS (SELECT 1 FROM app.staff_passkeys p WHERE p.staff_id = s.id AND p.removed_at IS NULL) AS enrolled,
            (SELECT ${MS("max(x.created_at)")} FROM app.staff_sessions x WHERE x.staff_id = s.id) AS last_signed_in
       FROM app.staff s WHERE s.mode = $1 ORDER BY s.disabled_at IS NOT NULL, s.name, s.id LIMIT 500`,
    [ctx.mode],
  );
  type Row = { id: string; name: string; role: StaffRole; created_at: string; disabled_at: string | null; enrolled: boolean; last_signed_in: string | null };
  return {
    members: (found.rows as Row[]).map((row) => ({
      staffId: row.id,
      name: row.name,
      role: row.role,
      createdAt: Number(row.created_at),
      disabledAt: row.disabled_at === null ? null : Number(row.disabled_at),
      enrolled: row.enrolled,
      lastSignedInAt: row.last_signed_in === null ? null : Number(row.last_signed_in),
    })),
  };
}

export type StaffChange = {
  readonly changeId: string;
  readonly kind: "invite" | "role" | "passkey";
  /** The person it is about; null for an invitation not yet approved. */
  readonly staffId: string | null;
  /** Who it is about: the invited name, or the staff member's name. */
  readonly name: string;
  readonly fromRole: StaffRole | null;
  readonly role: StaffRole;
  readonly proposedBy: string;
  readonly proposedByName: string | null;
  readonly proposedAt: number;
  /** Approved, and its link not yet used: it can still be withdrawn, which revokes the link. */
  readonly approved: boolean;
  /** It waited more than 72 hours: it cannot be approved, only cleared and put forward again. */
  readonly lapsed: boolean;
};

/** Changes waiting for a second person, oldest first. */
export async function listChanges(ctx: BaseContext): Promise<{ readonly changes: readonly StaffChange[] }> {
  const found = await ctx.pool.query(
    `SELECT c.id, c.kind, c.staff_id, coalesce(c.name, s.name) AS name, c.from_role, c.role, c.proposed_by, p.name AS proposed_by_name,
            ${MS("c.proposed_at")} AS proposed_at, c.outcome IS NOT NULL AS approved
       FROM app.staff_changes c
       LEFT JOIN app.staff s ON s.id = c.staff_id
       LEFT JOIN app.staff p ON p.id::text = c.proposed_by AND p.mode = c.mode
      WHERE c.mode = $1 AND (c.outcome IS NULL OR (c.outcome = 'approved' AND EXISTS (
              SELECT 1 FROM app.staff_invites i JOIN app.staff w ON w.id = i.staff_id
               WHERE i.change_id = c.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${TS(2)} AND w.disabled_at IS NULL)))
      ORDER BY c.proposed_at, c.id LIMIT 200`,
    [ctx.mode, ctx.now()],
  );
  type Row = {
    id: string;
    kind: "invite" | "role" | "passkey";
    staff_id: string | null;
    name: string;
    from_role: StaffRole | null;
    role: StaffRole;
    proposed_by: string;
    proposed_by_name: string | null;
    proposed_at: string;
    approved: boolean;
  };
  const now = ctx.now();
  return {
    changes: (found.rows as Row[]).map((row) => ({
      changeId: row.id,
      kind: row.kind,
      staffId: row.staff_id,
      name: row.name,
      fromRole: row.from_role,
      role: row.role,
      proposedBy: row.proposed_by,
      proposedByName: row.proposed_by_name,
      proposedAt: Number(row.proposed_at),
      approved: row.approved,
      lapsed: !row.approved && now - Number(row.proposed_at) > CHANGE_HOURS * HOUR,
    })),
  };
}

/* ---- Putting a change forward ---- */

async function proposed(tx: Queryable, ctx: BaseContext, by: string, changeId: string, staffId: string | null): Promise<void> {
  await record(tx, ctx, staffId, "change_proposed", by, changeId);
  await publish(tx, ctx.mode, "staff.change_proposed", { changeId });
}

/**
 * Puts forward an invitation. The link is returned only the first time: a repeat of the same request (the same
 * idempotency key) gets `invite: null`, because the link is never stored. If it was lost, turn the change down and
 * put it forward again.
 */
export async function proposeInvite(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly name: string; readonly role: string },
): Promise<Result<Answer<{ readonly changeId: string; readonly invite: string | null }>, TeamError>> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 100 || !isRole(input.role)) return err({ code: "INVALID_REQUEST" });
  const role = input.role;
  const invite = token();
  const id = { scope: `staff:${staff.staffId} staff.invite`, key: input.idempotencyKey, request: { name, role } };
  const done = await transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly changeId: string }, never>> => {
      const made = await tx.query(
        `INSERT INTO app.staff_changes (mode, kind, name, invite_hash, role, proposed_by, proposed_at) VALUES ($1, 'invite', $2, $3, $4, $5, ${TS(6)}) RETURNING id`,
        [ctx.mode, name, invite.hash, role, staff.staffId, ctx.now()],
      );
      const changeId = (made.rows[0] as { id: string }).id;
      await proposed(tx, ctx, staff.staffId, changeId, null);
      return ok({ changeId });
    }),
  );
  if (!done.ok) return done;
  return ok({ response: { changeId: done.value.response.changeId, invite: done.value.replayed ? null : invite.value }, replayed: done.value.replayed });
}

type Member = { id: string; role: StaffRole; disabled_at: string | null };

async function lockMember(tx: Queryable, ctx: BaseContext, staffId: string): Promise<Member | null> {
  if (!UUID.test(staffId)) return null;
  const found = await tx.query(`SELECT id, role, disabled_at::text FROM app.staff WHERE id = $1 AND mode = $2 FOR UPDATE`, [staffId, ctx.mode]);
  return (found.rows[0] as Member | undefined) ?? null;
}

/** Puts forward a new role for a staff member. One change may wait per person; one that waited too long lapses first. */
export async function proposeRole(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly staffId: string; readonly role: string },
): Promise<Result<Answer<{ readonly changeId: string }>, TeamError>> {
  if (!isRole(input.role)) return err({ code: "INVALID_REQUEST" });
  const role = input.role;
  if (input.staffId === staff.staffId) return err({ code: "OWN_CHANGE" });
  const id = { scope: `staff:${staff.staffId} staff.role`, key: input.idempotencyKey, request: { staffId: input.staffId, role } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly changeId: string }, TeamError>> => {
      const member = await lockMember(tx, ctx, input.staffId);
      if (member === null || member.disabled_at !== null) return err({ code: "NOT_FOUND" });
      if (member.role === role) return err({ code: "INVALID_REQUEST" });
      await lapseFor(tx, ctx, member.id);
      const made = await tx.query(
        `INSERT INTO app.staff_changes (mode, kind, staff_id, from_role, role, proposed_by, proposed_at) VALUES ($1, 'role', $2, $3, $4, $5, ${TS(6)})
         ON CONFLICT (staff_id) WHERE outcome IS NULL AND kind <> 'invite' DO NOTHING RETURNING id`,
        [ctx.mode, member.id, member.role, role, staff.staffId, ctx.now()],
      );
      const changeId = (made.rows[0] as { id: string } | undefined)?.id;
      if (changeId === undefined) return err({ code: "CHANGE_OPEN" });
      await proposed(tx, ctx, staff.staffId, changeId, member.id);
      return ok({ changeId });
    }),
  );
}

/**
 * Puts forward a new passkey for someone who lost theirs (review of #74). Approved by a second person like any change,
 * then made on a one-time link like an invitation; making it removes their old passkeys and ends their sessions. The
 * link is shown once, to whoever put it forward, for them to give to the person: whoever approves must first confirm
 * with the person themselves that they asked for it.
 */
export async function proposePasskey(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly staffId: string },
): Promise<Result<Answer<{ readonly changeId: string; readonly invite: string | null }>, TeamError>> {
  if (input.staffId === staff.staffId) return err({ code: "OWN_CHANGE" });
  const invite = token();
  const id = { scope: `staff:${staff.staffId} staff.passkey`, key: input.idempotencyKey, request: { staffId: input.staffId } };
  const done = await transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly changeId: string }, TeamError>> => {
      const member = await lockMember(tx, ctx, input.staffId);
      if (member === null || member.disabled_at !== null) return err({ code: "NOT_FOUND" });
      await lapseFor(tx, ctx, member.id);
      const made = await tx.query(
        `INSERT INTO app.staff_changes (mode, kind, staff_id, invite_hash, role, proposed_by, proposed_at) VALUES ($1, 'passkey', $2, $3, $4, $5, ${TS(6)})
         ON CONFLICT (staff_id) WHERE outcome IS NULL AND kind <> 'invite' DO NOTHING RETURNING id`,
        [ctx.mode, member.id, invite.hash, member.role, staff.staffId, ctx.now()],
      );
      const changeId = (made.rows[0] as { id: string } | undefined)?.id;
      if (changeId === undefined) return err({ code: "CHANGE_OPEN" });
      await proposed(tx, ctx, staff.staffId, changeId, member.id);
      return ok({ changeId });
    }),
  );
  if (!done.ok) return done;
  return ok({ response: { changeId: done.value.response.changeId, invite: done.value.replayed ? null : invite.value }, replayed: done.value.replayed });
}

/* ---- Deciding a change ---- */

type ChangeRow = {
  id: string;
  kind: "invite" | "role" | "passkey";
  staff_id: string | null;
  name: string | null;
  invite_hash: string | null;
  from_role: StaffRole | null;
  role: StaffRole;
  proposed_by: string;
  proposed_at: string;
  outcome: string | null;
};

const CHANGE_COLUMNS = `id, kind, staff_id, name, invite_hash, from_role, role, proposed_by, ${MS("proposed_at")} AS proposed_at, outcome`;

async function lockChange(tx: Queryable, ctx: BaseContext, changeId: string): Promise<ChangeRow | null> {
  if (!UUID.test(changeId)) return null;
  const found = await tx.query(`SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE id = $1 AND mode = $2 FOR UPDATE`, [changeId, ctx.mode]);
  return (found.rows[0] as ChangeRow | undefined) ?? null;
}

const EVENT_FOR: Readonly<Record<string, Event>> = {
  approved: "change_approved",
  refused: "change_refused",
  cancelled: "change_cancelled",
  lapsed: "change_lapsed",
};

/** Settles a change: its outcome, who and when, its work item closed, and the event recorded. */
async function decide(tx: Queryable, ctx: BaseContext, change: ChangeRow, outcome: string, by: string, staffId: string | null): Promise<void> {
  await tx.query(`UPDATE app.staff_changes SET outcome = $2, decided_by = $3, decided_at = ${TS(4)}, staff_id = $5 WHERE id = $1`, [
    change.id,
    outcome,
    by,
    ctx.now(),
    staffId,
  ]);
  const note = {
    approved: "Approved the change.",
    refused: "Turned the change down.",
    cancelled: "Withdrew the change.",
    lapsed: "The change waited too long.",
  }[outcome] as string;
  await closeWorkFor(tx, ctx, { topic: "staff.change_proposed", key: "changeId", subject: change.id, staffId: by, note });
  await record(tx, ctx, staffId, EVENT_FOR[outcome] as Event, by, change.id);
}

/** Changes about one person that waited too long lapse, so a new one can be put forward. */
async function lapseFor(tx: Queryable, ctx: BaseContext, staffId: string): Promise<void> {
  const old = await tx.query(
    `SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE staff_id = $1 AND kind <> 'invite' AND outcome IS NULL AND proposed_at <= ${TS(2)} FOR UPDATE`,
    [staffId, ctx.now() - CHANGE_HOURS * HOUR],
  );
  for (const change of old.rows as ChangeRow[]) await decide(tx, ctx, change, "lapsed", "system", change.staff_id);
}

/** Every change that waited too long lapses, and leaves the work queue. Run by the worker; returns how many. */
export async function lapseOldChanges(ctx: BaseContext, limit: number): Promise<number> {
  const done = await transact(ctx.pool, async (tx): Promise<Result<number, never>> => {
    const old = await tx.query(
      `SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE mode = $1 AND outcome IS NULL AND proposed_at <= ${TS(2)}
        ORDER BY proposed_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [ctx.mode, ctx.now() - CHANGE_HOURS * HOUR, limit],
    );
    for (const change of old.rows as ChangeRow[]) await decide(tx, ctx, change, "lapsed", "system", change.staff_id);
    return ok(old.rows.length);
  });
  return done.ok ? done.value : 0;
}

/**
 * True when one of the two invited the other, directly or through people they invited (review of #75): an
 * administrator who invites a second account of their own must never have it approve for them, nor approve for it.
 */
async function invitedEitherWay(tx: Queryable, ctx: BaseContext, a: string, b: string): Promise<boolean> {
  const chain = `WITH RECURSIVE up(id, by, depth) AS (
      SELECT id, created_by, 0 FROM app.staff WHERE id::text = $1 AND mode = $3
      UNION ALL SELECT s.id, s.created_by, up.depth + 1 FROM app.staff s JOIN up ON s.id::text = up.by WHERE up.depth < 100)
    SELECT 1 FROM up WHERE by = $2 LIMIT 1`;
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const)
    if ((await tx.query(chain, [from, to, ctx.mode])).rows.length > 0) return true;
  return false;
}

export type Approved = {
  readonly changeId: string;
  readonly staffId: string;
  readonly role: StaffRole;
  /**
   * For an invitation or a new passkey: the confirmation code the link needs, shown once, to whoever approved, to give
   * to the person themselves (review of #77). Null for a role change, and on a repeat of the same request.
   */
  readonly code: string | null;
};

const APPROVERS: readonly StaffRole[] = ["administrator", "finance", "compliance"];

/**
 * A second person approves a change: the invitation's or new passkey's link starts to work, or the new role takes
 * effect at once. Refused when they put it forward, when it is about them, when one of the two invited the other, and
 * when whoever put it forward is no longer an administrator on the staff.
 */
export async function approveChange(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly changeId: string },
): Promise<Result<Answer<Approved>, TeamError>> {
  const code = newConfirmationCode();
  const id = { scope: `staff:${staff.staffId} staff.approve`, key: input.idempotencyKey, request: { changeId: input.changeId } };
  type Done = Omit<Approved, "code"> & { readonly linked: boolean };
  const done = await transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Done, TeamError>> => {
      const change = await lockChange(tx, ctx, input.changeId);
      if (change === null) return err({ code: "NOT_FOUND" });
      const now = ctx.now();
      if (change.outcome !== null || now - Number(change.proposed_at) > CHANGE_HOURS * HOUR) return err({ code: "CHANGE_CLOSED" });
      if (change.proposed_by === staff.staffId) return err({ code: "SAME_PERSON" });
      if (change.staff_id === staff.staffId) return err({ code: "OWN_CHANGE" });
      // Whoever approves is read again here: disabled, or no longer in a role that approves, since signing in (review of #77).
      if (UUID.test(staff.staffId)) {
        const me = await tx.query("SELECT role, disabled_at FROM app.staff WHERE id = $1 AND mode = $2 FOR SHARE", [staff.staffId, ctx.mode]);
        const row = me.rows[0] as { role: StaffRole; disabled_at: Date | null } | undefined;
        if (row === undefined || row.disabled_at !== null || !APPROVERS.includes(row.role)) return err({ code: "FORBIDDEN" });
      }
      // Never for whoever invited them or anyone they invited, nor for the person it is about's own (review of #77).
      if (await invitedEitherWay(tx, ctx, staff.staffId, change.proposed_by)) return err({ code: "INVITED_BY_THEM" });
      if (change.staff_id !== null && (await invitedEitherWay(tx, ctx, staff.staffId, change.staff_id))) return err({ code: "INVITED_BY_THEM" });
      // Whoever put it forward must still be an administrator on the staff (review of #75).
      if (UUID.test(change.proposed_by)) {
        const proposer = await tx.query("SELECT role, disabled_at FROM app.staff WHERE id = $1 AND mode = $2", [change.proposed_by, ctx.mode]);
        const row = proposer.rows[0] as { role: StaffRole; disabled_at: Date | null } | undefined;
        if (row === undefined || row.disabled_at !== null || row.role !== "administrator") return err({ code: "CHANGE_STALE" });
      }
      if (change.kind === "invite") {
        const made = await tx.query(`INSERT INTO app.staff (mode, name, role, created_by, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}) RETURNING id`, [
          ctx.mode,
          change.name,
          change.role,
          change.proposed_by,
          now,
        ]);
        const staffId = (made.rows[0] as { id: string }).id;
        await decide(tx, ctx, change, "approved", staff.staffId, staffId);
        await openLink(tx, ctx, staffId, change, code);
        await record(tx, ctx, staffId, "invited", change.proposed_by, change.id);
        return ok({ changeId: change.id, staffId, role: change.role, linked: true });
      }
      const member = await lockMember(tx, ctx, change.staff_id as string);
      if (member === null || member.disabled_at !== null) return err({ code: "CHANGE_STALE" });
      if (change.kind === "passkey") {
        await decide(tx, ctx, change, "approved", staff.staffId, member.id);
        await openLink(tx, ctx, member.id, change, code);
        return ok({ changeId: change.id, staffId: member.id, role: member.role, linked: true });
      }
      if (member.role !== change.from_role) return err({ code: "CHANGE_STALE" });
      // The change is approved first: the database lets a role change only in the transaction that approves it.
      await decide(tx, ctx, change, "approved", staff.staffId, member.id);
      await tx.query("UPDATE app.staff SET role = $2 WHERE id = $1", [member.id, change.role]);
      await record(tx, ctx, member.id, "role_changed", staff.staffId, change.id);
      // No longer an administrator: what they put forward goes with the role (review of #75); no longer an approver: the
      // links they approved go too (review of #78).
      // Still an approver (an administrator moved to finance or compliance): the links they approved stand (review of #80).
      if (change.from_role === "administrator") await withdrawTheirs(tx, ctx, member.id, staff.staffId, APPROVERS.includes(change.role));
      else if (APPROVERS.includes(change.from_role as StaffRole) && !APPROVERS.includes(change.role)) await revokeApprovedBy(tx, ctx, member.id, staff.staffId);
      return ok({ changeId: change.id, staffId: member.id, role: change.role, linked: false });
    }),
  );
  if (!done.ok) return done;
  const { linked, ...approved } = done.value.response;
  // The code is never stored: a repeat of the request gets none. If it was lost, withdraw the link and start again.
  return ok({ response: { ...approved, code: linked && !done.value.replayed ? code : null }, replayed: done.value.replayed });
}

/**
 * The one-time link of an approved invitation or new passkey, from now for 24 hours, with its confirmation code. Any
 * other link for the same person still open is revoked: only the newest works (review of #77).
 */
async function openLink(tx: Queryable, ctx: TeamContext, staffId: string, change: ChangeRow, code: string): Promise<void> {
  const now = ctx.now();
  const older = await tx.query(
    `UPDATE app.staff_invites SET revoked_at = ${TS(2)} WHERE staff_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING change_id`,
    [staffId, now],
  );
  for (const row of older.rows as { change_id: string | null }[]) await record(tx, ctx, staffId, "invite_revoked", "system", row.change_id);
  await tx.query(
    `INSERT INTO app.staff_invites (staff_id, token_hash, change_id, code_hash, code_key, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, ${TS(6)}, ${TS(7)})`,
    [
      staffId,
      change.invite_hash,
      change.id,
      codeHash(ctx, change.invite_hash as string, code),
      keyFingerprint(ctx.secrets.accounts),
      now + STAFF_LIMITS.inviteHours * HOUR,
      now,
    ],
  );
}

/**
 * Takes back everything a person put forward that has not yet been used: changes still waiting are cancelled, and links
 * already approved but not yet used are revoked; someone invited who never made their passkey is disabled, since they
 * never had access. Returns the people they invited who did make one, for a person to look at (review of #75).
 */
async function withdrawTheirs(tx: Queryable, ctx: BaseContext, personId: string, by: string, stillApprover = false): Promise<string[]> {
  const waiting = await tx.query(
    `SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE mode = $1 AND outcome IS NULL AND proposed_by = $2 ORDER BY id FOR UPDATE`,
    [ctx.mode, personId],
  );
  for (const change of waiting.rows as ChangeRow[]) await decide(tx, ctx, change, "cancelled", by, change.staff_id);
  const now = ctx.now();
  const links = await tx.query(
    `UPDATE app.staff_invites i SET revoked_at = ${TS(3)} FROM app.staff_changes c
      WHERE i.change_id = c.id AND c.proposed_by = $1 AND c.mode = $2 AND i.used_at IS NULL AND i.revoked_at IS NULL RETURNING i.staff_id, c.id AS change_id`,
    [personId, ctx.mode, now],
  );
  for (const link of links.rows as { staff_id: string; change_id: string }[]) await record(tx, ctx, link.staff_id, "invite_revoked", by, link.change_id);
  const unused = await tx.query(
    `UPDATE app.staff s SET disabled_at = ${TS(3)} WHERE s.created_by = $1 AND s.mode = $2 AND s.disabled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.staff_passkeys p WHERE p.staff_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM app.staff_changes later JOIN app.staff_invites li ON li.change_id = later.id
                          WHERE later.staff_id = s.id AND later.kind = 'passkey' AND later.outcome = 'approved'
                            AND later.proposed_by <> $1 AND li.used_at IS NULL AND li.revoked_at IS NULL) RETURNING s.id`,
    [personId, ctx.mode, now],
  );
  for (const row of unused.rows as { id: string }[]) await disabledAlong(tx, ctx, row.id, by);
  if (!stillApprover) await revokeApprovedBy(tx, ctx, personId, by);
  const enrolled = await tx.query(
    "SELECT s.id FROM app.staff s WHERE s.created_by = $1 AND s.mode = $2 AND s.disabled_at IS NULL ORDER BY s.created_at, s.id",
    [personId, ctx.mode],
  );
  return (enrolled.rows as { id: string }[]).map((row) => row.id);
}

/**
 * Revokes the links a person approved that are not yet used: they held the confirmation codes, so a link must not
 * outlive them as an approver either (review of #78).
 */
async function revokeApprovedBy(tx: Queryable, ctx: BaseContext, personId: string, by: string): Promise<void> {
  const links = await tx.query(
    `UPDATE app.staff_invites i SET revoked_at = ${TS(3)} FROM app.staff_changes c
      WHERE i.change_id = c.id AND c.decided_by = $1 AND c.mode = $2 AND i.used_at IS NULL AND i.revoked_at IS NULL RETURNING i.staff_id, c.id AS change_id`,
    [personId, ctx.mode, ctx.now()],
  );
  for (const link of links.rows as { staff_id: string; change_id: string }[]) await record(tx, ctx, link.staff_id, "invite_revoked", by, link.change_id);
  // Someone they let in who never made a passkey is disabled too: nobody else vetted them (review of #79). Not when a
  // later approval by someone else vouches for them now (review of #80).
  const unvetted = await tx.query(
    `UPDATE app.staff s SET disabled_at = ${TS(3)} FROM app.staff_changes c
      WHERE c.staff_id = s.id AND c.kind = 'invite' AND c.decided_by = $1 AND c.mode = $2 AND s.disabled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.staff_passkeys p WHERE p.staff_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM app.staff_changes later JOIN app.staff_invites li ON li.change_id = later.id
                          WHERE later.staff_id = s.id AND later.kind = 'passkey' AND later.outcome = 'approved'
                            AND later.decided_by <> $1 AND later.id <> c.id AND later.decided_at >= c.decided_at
                            AND li.used_at IS NULL AND li.revoked_at IS NULL) RETURNING s.id`,
    [personId, ctx.mode, ctx.now()],
  );
  for (const row of unvetted.rows as { id: string }[]) await disabledAlong(tx, ctx, row.id, by);
}

/**
 * Someone disabled along with whoever let them in: recorded, and every change waiting about them cancelled, as a
 * disable from the Staff page does (review of #80).
 */
async function disabledAlong(tx: Queryable, ctx: BaseContext, staffId: string, by: string): Promise<void> {
  await record(tx, ctx, staffId, "disabled", by);
  const about = await tx.query(`SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE mode = $1 AND outcome IS NULL AND staff_id = $2 FOR UPDATE`, [
    ctx.mode,
    staffId,
  ]);
  for (const change of about.rows as ChangeRow[]) await decide(tx, ctx, change, "cancelled", by, change.staff_id);
}

/**
 * Turns a change down. Whoever put it forward may withdraw it; anyone else who may approve may refuse it; nobody
 * decides a change to their own access. A change that waited too long lapses the same way. An approved invitation or
 * new passkey whose link is not yet used is withdrawn the same way too: its link is revoked.
 */
export async function refuseChange(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly changeId: string },
): Promise<Result<Answer<{ readonly changeId: string; readonly outcome: string }>, TeamError>> {
  const id = { scope: `staff:${staff.staffId} staff.refuse`, key: input.idempotencyKey, request: { changeId: input.changeId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly changeId: string; readonly outcome: string }, TeamError>> => {
      const change = await lockChange(tx, ctx, input.changeId);
      if (change === null) return err({ code: "NOT_FOUND" });
      if (change.staff_id === staff.staffId) return err({ code: "OWN_CHANGE" });
      if (change.outcome === "approved") {
        // Approved, but its link not yet used: withdrawing it revokes the link (review of #77).
        const revoked = await tx.query(
          `UPDATE app.staff_invites SET revoked_at = ${TS(2)} WHERE change_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING staff_id`,
          [change.id, ctx.now()],
        );
        const whose = (revoked.rows[0] as { staff_id: string } | undefined)?.staff_id;
        if (whose === undefined) return err({ code: "CHANGE_CLOSED" });
        await record(tx, ctx, whose, "invite_revoked", staff.staffId, change.id);
        return ok({ changeId: change.id, outcome: "revoked" });
      }
      if (change.outcome !== null) return err({ code: "CHANGE_CLOSED" });
      const lapsed = ctx.now() - Number(change.proposed_at) > CHANGE_HOURS * HOUR;
      const outcome = lapsed ? "lapsed" : change.proposed_by === staff.staffId ? "cancelled" : "refused";
      await decide(tx, ctx, change, outcome, staff.staffId, change.staff_id);
      return ok({ changeId: change.id, outcome });
    }),
  );
}

/* ---- Taking access away ---- */

/**
 * Disables a staff member at once: they cannot sign in, their open sessions end, their unused invitation stops
 * working, every change waiting that is about them is cancelled, and everything they put forward is taken back,
 * including links already approved but not yet used. Not for oneself. Allowing them back is a new invitation, approved
 * by a second person. The answer names the people they invited who made a passkey, for a person to look at.
 */
export async function disableStaff(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly staffId: string },
): Promise<Result<Answer<{ readonly staffId: string; readonly disabledAt: number; readonly invitedByThem: readonly string[] }>, TeamError>> {
  if (input.staffId === staff.staffId) return err({ code: "OWN_CHANGE" });
  const id = { scope: `staff:${staff.staffId} staff.disable`, key: input.idempotencyKey, request: { staffId: input.staffId } };
  return transact(ctx.pool, (tx) =>
    idempotent(
      tx,
      id,
      async (): Promise<Result<{ readonly staffId: string; readonly disabledAt: number; readonly invitedByThem: readonly string[] }, TeamError>> => {
        const member = await lockMember(tx, ctx, input.staffId);
        if (member === null) return err({ code: "NOT_FOUND" });
        if (member.disabled_at !== null) return err({ code: "CHANGE_CLOSED" });
        const now = ctx.now();
        await tx.query(`UPDATE app.staff SET disabled_at = ${TS(2)} WHERE id = $1`, [member.id, now]);
        await tx.query(`UPDATE app.staff_sessions SET ended_at = ${TS(2)} WHERE staff_id = $1 AND ended_at IS NULL`, [member.id, now]);
        await record(tx, ctx, member.id, "disabled", staff.staffId);
        const about = await tx.query(
          `SELECT ${CHANGE_COLUMNS} FROM app.staff_changes WHERE mode = $1 AND outcome IS NULL AND staff_id = $2 ORDER BY id FOR UPDATE`,
          [ctx.mode, member.id],
        );
        for (const change of about.rows as ChangeRow[]) await decide(tx, ctx, change, "cancelled", staff.staffId, change.staff_id);
        const invitedByThem = await withdrawTheirs(tx, ctx, member.id, staff.staffId);
        return ok({ staffId: member.id, disabledAt: now, invitedByThem });
      },
    ),
  );
}
