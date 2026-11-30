import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { token } from "../accounts/account-flow.js";
import { closeWorkFor } from "../backoffice/work.js";
import { type Context, MS, TS, UUID } from "../deals/agreement-flow.js";
import { STAFF_ROLES, type Staff, type StaffRole } from "../http/auth.js";
import { transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { STAFF_LIMITS } from "./staff-flow.js";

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

type TeamContext = Pick<Context, "pool" | "mode" | "now">;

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
  /** The person's role changed, or they were disabled, after it was put forward. */
  | { readonly code: "CHANGE_STALE" };

type Event = "invited" | "change_proposed" | "change_approved" | "change_refused" | "change_cancelled" | "role_changed" | "disabled";

async function record(tx: Queryable, ctx: TeamContext, staffId: string | null, event: Event, by: string, changeId: string | null = null): Promise<void> {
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
export async function listTeam(ctx: TeamContext): Promise<{ readonly members: readonly TeamMember[] }> {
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
  readonly kind: "invite" | "role";
  /** The person it is about; null for an invitation not yet approved. */
  readonly staffId: string | null;
  /** Who it is about: the invited name, or the staff member's name. */
  readonly name: string;
  readonly fromRole: StaffRole | null;
  readonly role: StaffRole;
  readonly proposedBy: string;
  readonly proposedByName: string | null;
  readonly proposedAt: number;
  /** It waited more than 72 hours: it cannot be approved, only cleared and put forward again. */
  readonly lapsed: boolean;
};

/** Changes waiting for a second person, oldest first. */
export async function listChanges(ctx: TeamContext): Promise<{ readonly changes: readonly StaffChange[] }> {
  const found = await ctx.pool.query(
    `SELECT c.id, c.kind, c.staff_id, coalesce(c.name, s.name) AS name, c.from_role, c.role, c.proposed_by, p.name AS proposed_by_name,
            ${MS("c.proposed_at")} AS proposed_at
       FROM app.staff_changes c
       LEFT JOIN app.staff s ON s.id = c.staff_id
       LEFT JOIN app.staff p ON p.id::text = c.proposed_by AND p.mode = c.mode
      WHERE c.mode = $1 AND c.outcome IS NULL ORDER BY c.proposed_at, c.id LIMIT 200`,
    [ctx.mode],
  );
  type Row = {
    id: string;
    kind: "invite" | "role";
    staff_id: string | null;
    name: string;
    from_role: StaffRole | null;
    role: StaffRole;
    proposed_by: string;
    proposed_by_name: string | null;
    proposed_at: string;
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
      lapsed: now - Number(row.proposed_at) > CHANGE_HOURS * HOUR,
    })),
  };
}

/* ---- Putting a change forward ---- */

async function proposed(tx: Queryable, ctx: TeamContext, by: string, changeId: string, staffId: string | null): Promise<void> {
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

async function lockMember(tx: Queryable, ctx: TeamContext, staffId: string): Promise<Member | null> {
  if (!UUID.test(staffId)) return null;
  const found = await tx.query(`SELECT id, role, disabled_at::text FROM app.staff WHERE id = $1 AND mode = $2 FOR UPDATE`, [staffId, ctx.mode]);
  return (found.rows[0] as Member | undefined) ?? null;
}

/** Puts forward a new role for a staff member. One may wait per person; one that waited too long is set aside first. */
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
      const now = ctx.now();
      await tx.query(
        `UPDATE app.staff_changes SET outcome = 'lapsed', decided_at = ${TS(2)} WHERE staff_id = $1 AND kind = 'role' AND outcome IS NULL AND proposed_at <= ${TS(3)}`,
        [member.id, now, now - CHANGE_HOURS * HOUR],
      );
      const made = await tx.query(
        `INSERT INTO app.staff_changes (mode, kind, staff_id, from_role, role, proposed_by, proposed_at) VALUES ($1, 'role', $2, $3, $4, $5, ${TS(6)})
         ON CONFLICT (staff_id) WHERE outcome IS NULL AND kind = 'role' DO NOTHING RETURNING id`,
        [ctx.mode, member.id, member.role, role, staff.staffId, now],
      );
      const changeId = (made.rows[0] as { id: string } | undefined)?.id;
      if (changeId === undefined) return err({ code: "CHANGE_OPEN" });
      await proposed(tx, ctx, staff.staffId, changeId, member.id);
      return ok({ changeId });
    }),
  );
}

/* ---- Deciding a change ---- */

type ChangeRow = {
  id: string;
  kind: "invite" | "role";
  staff_id: string | null;
  name: string | null;
  invite_hash: string | null;
  from_role: StaffRole | null;
  role: StaffRole;
  proposed_by: string;
  proposed_at: string;
  outcome: string | null;
};

async function lockChange(tx: Queryable, ctx: TeamContext, changeId: string): Promise<ChangeRow | null> {
  if (!UUID.test(changeId)) return null;
  const found = await tx.query(
    `SELECT id, kind, staff_id, name, invite_hash, from_role, role, proposed_by, ${MS("proposed_at")} AS proposed_at, outcome
       FROM app.staff_changes WHERE id = $1 AND mode = $2 FOR UPDATE`,
    [changeId, ctx.mode],
  );
  return (found.rows[0] as ChangeRow | undefined) ?? null;
}

async function decide(tx: Queryable, ctx: TeamContext, change: ChangeRow, outcome: string, by: string, staffId: string | null): Promise<void> {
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
    lapsed: "Cleared a change that waited too long.",
  }[outcome] as string;
  await closeWorkFor(tx, ctx, { topic: "staff.change_proposed", key: "changeId", subject: change.id, staffId: by, note });
}

export type Approved = { readonly changeId: string; readonly staffId: string; readonly role: StaffRole };

/** A second person approves a change: the invitation's link starts to work, or the new role takes effect at once. */
export async function approveChange(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly changeId: string },
): Promise<Result<Answer<Approved>, TeamError>> {
  const id = { scope: `staff:${staff.staffId} staff.approve`, key: input.idempotencyKey, request: { changeId: input.changeId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Approved, TeamError>> => {
      const change = await lockChange(tx, ctx, input.changeId);
      if (change === null) return err({ code: "NOT_FOUND" });
      const now = ctx.now();
      if (change.outcome !== null || now - Number(change.proposed_at) > CHANGE_HOURS * HOUR) return err({ code: "CHANGE_CLOSED" });
      if (change.proposed_by === staff.staffId) return err({ code: "SAME_PERSON" });
      if (change.staff_id === staff.staffId) return err({ code: "OWN_CHANGE" });
      // Whoever put it forward must still be on the staff: a change from someone since disabled is not approved.
      const proposer = UUID.test(change.proposed_by)
        ? await tx.query("SELECT 1 FROM app.staff WHERE id = $1 AND mode = $2 AND disabled_at IS NOT NULL", [change.proposed_by, ctx.mode])
        : { rows: [] };
      if (proposer.rows.length > 0) return err({ code: "CHANGE_STALE" });
      let staffId: string;
      if (change.kind === "role") {
        const member = await lockMember(tx, ctx, change.staff_id as string);
        if (member === null || member.disabled_at !== null || member.role !== change.from_role) return err({ code: "CHANGE_STALE" });
        await tx.query("UPDATE app.staff SET role = $2 WHERE id = $1", [member.id, change.role]);
        staffId = member.id;
        await decide(tx, ctx, change, "approved", staff.staffId, staffId);
        await record(tx, ctx, staffId, "change_approved", staff.staffId, change.id);
        await record(tx, ctx, staffId, "role_changed", staff.staffId, change.id);
      } else {
        const made = await tx.query(`INSERT INTO app.staff (mode, name, role, created_by, created_at) VALUES ($1, $2, $3, $4, ${TS(5)}) RETURNING id`, [
          ctx.mode,
          change.name,
          change.role,
          change.proposed_by,
          now,
        ]);
        staffId = (made.rows[0] as { id: string }).id;
        await tx.query(`INSERT INTO app.staff_invites (staff_id, token_hash, expires_at, created_at) VALUES ($1, $2, ${TS(3)}, ${TS(4)})`, [
          staffId,
          change.invite_hash,
          now + STAFF_LIMITS.inviteHours * HOUR,
          now,
        ]);
        await decide(tx, ctx, change, "approved", staff.staffId, staffId);
        await record(tx, ctx, staffId, "change_approved", staff.staffId, change.id);
        await record(tx, ctx, staffId, "invited", change.proposed_by, change.id);
      }
      return ok({ changeId: change.id, staffId, role: change.role });
    }),
  );
}

/**
 * Turns a change down. Whoever put it forward may withdraw it; anyone else who may approve may refuse it; nobody
 * decides a change to their own access. A change that waited too long is cleared the same way.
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
      if (change.outcome !== null) return err({ code: "CHANGE_CLOSED" });
      if (change.staff_id === staff.staffId) return err({ code: "OWN_CHANGE" });
      const lapsed = ctx.now() - Number(change.proposed_at) > CHANGE_HOURS * HOUR;
      const outcome = lapsed ? "lapsed" : change.proposed_by === staff.staffId ? "cancelled" : "refused";
      await decide(tx, ctx, change, outcome, staff.staffId, change.staff_id);
      await record(tx, ctx, change.staff_id, outcome === "refused" ? "change_refused" : "change_cancelled", staff.staffId, change.id);
      return ok({ changeId: change.id, outcome });
    }),
  );
}

/* ---- Taking access away ---- */

/**
 * Disables a staff member at once: they cannot sign in, their open sessions end, their unused invitation stops
 * working, and every change waiting that they put forward or that is about them is cancelled. Not for oneself.
 * Allowing them back is a new invitation, approved by a second person.
 */
export async function disableStaff(
  ctx: TeamContext,
  staff: Staff,
  input: { readonly idempotencyKey: string; readonly staffId: string },
): Promise<Result<Answer<{ readonly staffId: string; readonly disabledAt: number }>, TeamError>> {
  if (input.staffId === staff.staffId) return err({ code: "OWN_CHANGE" });
  const id = { scope: `staff:${staff.staffId} staff.disable`, key: input.idempotencyKey, request: { staffId: input.staffId } };
  return transact(ctx.pool, (tx) =>
    idempotent(tx, id, async (): Promise<Result<{ readonly staffId: string; readonly disabledAt: number }, TeamError>> => {
      const member = await lockMember(tx, ctx, input.staffId);
      if (member === null) return err({ code: "NOT_FOUND" });
      if (member.disabled_at !== null) return err({ code: "CHANGE_CLOSED" });
      const now = ctx.now();
      await tx.query(`UPDATE app.staff SET disabled_at = ${TS(2)} WHERE id = $1`, [member.id, now]);
      await tx.query(`UPDATE app.staff_sessions SET ended_at = ${TS(2)} WHERE staff_id = $1 AND ended_at IS NULL`, [member.id, now]);
      await record(tx, ctx, member.id, "disabled", staff.staffId);
      const waiting = await tx.query(
        `SELECT id, kind, staff_id, name, invite_hash, from_role, role, proposed_by, ${MS("proposed_at")} AS proposed_at, outcome
           FROM app.staff_changes WHERE mode = $1 AND outcome IS NULL AND (staff_id = $2 OR proposed_by = $3) ORDER BY id FOR UPDATE`,
        [ctx.mode, member.id, member.id],
      );
      for (const change of waiting.rows as ChangeRow[]) {
        await decide(tx, ctx, change, "cancelled", staff.staffId, change.staff_id);
        await record(tx, ctx, change.staff_id, "change_cancelled", staff.staffId, change.id);
      }
      return ok({ staffId: member.id, disabledAt: now });
    }),
  );
}
