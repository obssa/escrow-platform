import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SoftAuthenticator } from "../../test/authenticator.js";
import { createKit, failure, HOUR, value } from "../../test/kit.js";
import { handleWork, listWork } from "../backoffice/work.js";
import type { Staff, StaffRole } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import { enrol, enrolOptions, inviteStaff, STAFF_LIMITS, staffSessionFor, staffSignIn, staffSignInOptions } from "./staff-flow.js";
import { approveChange, disableStaff, lapseOldChanges, listChanges, listTeam, proposeInvite, proposePasskey, proposeRole, refuseChange } from "./team-flow.js";

/** Managing staff from the back office (R2 step 9, docs/04: staff roles and second-person approvals). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context } = kit;
const OFFICE = "http://localhost:5174";
let keys = 0;
const key = () => {
  keys += 1;
  return `team-${keys}`;
};

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** A staff member made by the command on the server, who has not made a passkey: enough to act through these flows. */
async function member(role: StaffRole, name = "Selam Girma"): Promise<Staff> {
  const { staffId } = value(await inviteStaff(context(), { name, role, by: "server" }));
  return { staffId, role };
}

/** A staff member who made their passkey and is signed in. */
async function signedIn(role: StaffRole) {
  const { staffId, invite } = value(await inviteStaff(context(), { name: "Meron Alemu", role, by: "server" }));
  const device = new SoftAuthenticator(OFFICE, "localhost");
  const { challengeId, options } = value(await enrolOptions(context(), { invite }));
  const done = value(await enrol(context(), { invite, challengeId, response: device.register(options) }));
  return { staff: { staffId, role } as Staff, device, session: done.session };
}

const events = async (changeId: string): Promise<string[]> =>
  (await db.app.query("SELECT event FROM app.staff_events WHERE change_id = $1 ORDER BY id", [changeId])).rows.map((row) => row.event as string);

/** As the database owner with triggers off: to set up states the application can never reach on its own. */
const bypass = (sql: string) => db.owner.query(`BEGIN; SET LOCAL session_replication_role = replica; ${sql}; COMMIT;`);

const roleOf = async (staffId: string): Promise<string> => (await db.app.query("SELECT role FROM app.staff WHERE id = $1", [staffId])).rows[0]?.role as string;

describe("inviting a staff member from the back office", () => {
  it("gives the link once, and it works only after a second person approves", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const k = key();
    const put = value(await proposeInvite(context(), admin, { idempotencyKey: k, name: "  Tigist Haile ", role: "support" }));
    expect(put.replayed).toBe(false);
    const { changeId, invite } = put.response;
    expect(invite).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // A repeat of the request names the same change, but never the link: it is not kept anywhere.
    const again = value(await proposeInvite(context(), admin, { idempotencyKey: k, name: "Tigist Haile", role: "support" }));
    expect(again).toEqual({ response: { changeId, invite: null }, replayed: true });
    const stored = await db.app.query("SELECT response::text AS r FROM app.idempotency_keys WHERE key = $1", [k]);
    expect(stored.rows[0]?.r).not.toContain(invite);

    // Waiting: the link says so, and nobody is on the staff yet.
    expect(failure(await enrolOptions(context(), { invite: invite as string }))).toEqual({ code: "INVITE_PENDING" });
    expect((await listChanges(context())).changes).toContainEqual(
      expect.objectContaining({ changeId, kind: "invite", name: "Tigist Haile", role: "support", proposedBy: admin.staffId, proposedByName: "Selam Girma" }),
    );
    expect((await listTeam(context())).members.map((m) => m.name)).not.toContain("Tigist Haile");

    // Whoever put it forward cannot approve it.
    expect(failure(await approveChange(context(), admin, { idempotencyKey: key(), changeId }))).toEqual({ code: "SAME_PERSON" });
    const approved = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId })).response;
    expect(approved).toMatchObject({ changeId, role: "support" });

    const opened = value(await enrolOptions(context(), { invite: invite as string }));
    expect(opened).toMatchObject({ name: "Tigist Haile", role: "support" });
    expect(await events(changeId)).toEqual(["change_proposed", "change_approved", "invited"]);
    const made = await db.app.query("SELECT created_by FROM app.staff WHERE id = $1", [approved.staffId]);
    expect(made.rows[0]?.created_by).toBe(admin.staffId);
    // Approved once only.
    expect(failure(await approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId }))).toEqual({ code: "CHANGE_CLOSED" });
    // The link then works for 24 hours from the approval.
    clock.now += STAFF_LIMITS.inviteHours * HOUR + 1;
    expect(failure(await enrolOptions(context(), { invite: invite as string }))).toEqual({ code: "INVITE_INVALID" });
  });

  it("refuses a bad name or role, and a change nobody knows", async () => {
    const admin = await member("administrator");
    expect(failure(await proposeInvite(context(), admin, { idempotencyKey: key(), name: " ", role: "support" }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await proposeInvite(context(), admin, { idempotencyKey: key(), name: "Someone", role: "owner" }))).toEqual({ code: "INVALID_REQUEST" });
    const other = await member("finance");
    expect(failure(await approveChange(context(), other, { idempotencyKey: key(), changeId: "019a0000-0000-7000-8000-000000000000" }))).toEqual({
      code: "NOT_FOUND",
    });
    expect(failure(await refuseChange(context(), other, { idempotencyKey: key(), changeId: "nope" }))).toEqual({ code: "NOT_FOUND" });
  });

  it("makes one person when two approve the same invitation at the same moment", async () => {
    const admin = await member("administrator");
    const { changeId } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name: "Only Once", role: "support" })).response;
    const [a, b] = await Promise.all([
      approveChange(context(), await member("finance"), { idempotencyKey: key(), changeId }),
      approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId }),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect((a.ok ? b : a).ok === false && (a.ok ? b : a)).toMatchObject({ error: { code: "CHANGE_CLOSED" } });
    const made = await db.app.query("SELECT count(*)::int AS n FROM app.staff WHERE name = 'Only Once'");
    expect(made.rows[0]?.n).toBe(1);
  });
});

describe("changing a staff member's role", () => {
  it("takes effect at once when a second person approves, and never by the person it is about", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const { staff: person, session } = await signedIn("support");
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: admin.staffId, role: "finance" }))).toEqual({ code: "OWN_CHANGE" });
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "support" }))).toEqual({
      code: "INVALID_REQUEST",
    });
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "boss" }))).toEqual({
      code: "INVALID_REQUEST",
    });
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: "019a0000-0000-7000-8000-000000000000", role: "finance" }))).toEqual({
      code: "NOT_FOUND",
    });

    const { changeId } = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "compliance" })).response;
    // One waits per person.
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" }))).toEqual({
      code: "CHANGE_OPEN",
    });
    expect((await listChanges(context())).changes).toContainEqual(
      expect.objectContaining({ changeId, kind: "role", staffId: person.staffId, name: "Meron Alemu", fromRole: "support", role: "compliance", lapsed: false }),
    );
    // Nobody approves or turns down a change to their own access, even with the right to approve (as compliance would).
    const theyAsApprover: Staff = { staffId: person.staffId, role: "compliance" };
    expect(failure(await approveChange(context(), theyAsApprover, { idempotencyKey: key(), changeId }))).toEqual({ code: "OWN_CHANGE" });
    expect(failure(await refuseChange(context(), theyAsApprover, { idempotencyKey: key(), changeId }))).toEqual({ code: "OWN_CHANGE" });
    expect(await roleOf(person.staffId)).toBe("support");

    value(await approveChange(context(), await member("finance"), { idempotencyKey: key(), changeId }));
    expect(await roleOf(person.staffId)).toBe("compliance");
    // Their open session carries the new role straight away.
    expect(await staffSessionFor(context(), session)).toMatchObject({ staffId: person.staffId, role: "compliance" });
    expect(await events(changeId)).toEqual(["change_proposed", "change_approved", "role_changed"]);
  });

  it("is not approved once the person's role changed or they were disabled after it was put forward", async () => {
    const admin = await member("administrator");
    const person = await member("support");
    const { changeId } = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response;
    await bypass(`UPDATE app.staff SET role = 'dispute_handler' WHERE id = '${person.staffId}'`);
    expect(failure(await approveChange(context(), await member("finance"), { idempotencyKey: key(), changeId }))).toEqual({ code: "CHANGE_STALE" });
    expect(await roleOf(person.staffId)).toBe("dispute_handler");
  });

  it("lapses after 72 hours: it cannot be approved, only cleared, and a new one sets it aside", async () => {
    const admin = await member("administrator");
    const finance = await member("finance");
    const person = await member("support");
    const old = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response.changeId;
    clock.now += STAFF_LIMITS.changeHours * HOUR + 1;
    expect(failure(await approveChange(context(), finance, { idempotencyKey: key(), changeId: old }))).toEqual({ code: "CHANGE_CLOSED" });
    expect((await listChanges(context())).changes.find((c) => c.changeId === old)?.lapsed).toBe(true);
    const fresh = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response.changeId;
    expect((await db.app.query("SELECT outcome FROM app.staff_changes WHERE id = $1", [old])).rows[0]?.outcome).toBe("lapsed");
    clock.now += STAFF_LIMITS.changeHours * HOUR + 1;
    expect(value(await refuseChange(context(), finance, { idempotencyKey: key(), changeId: fresh })).response.outcome).toBe("lapsed");
    expect(await roleOf(person.staffId)).toBe("support");
  });

  it("is withdrawn by whoever put it forward, or turned down by someone else", async () => {
    const admin = await member("administrator");
    const person = await member("support");
    const first = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response.changeId;
    expect(value(await refuseChange(context(), admin, { idempotencyKey: key(), changeId: first })).response.outcome).toBe("cancelled");
    expect(failure(await refuseChange(context(), admin, { idempotencyKey: key(), changeId: first }))).toEqual({ code: "CHANGE_CLOSED" });
    const second = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response.changeId;
    expect(value(await refuseChange(context(), await member("compliance"), { idempotencyKey: key(), changeId: second })).response.outcome).toBe("refused");
    expect(await events(first)).toEqual(["change_proposed", "change_cancelled"]);
    expect(await events(second)).toEqual(["change_proposed", "change_refused"]);
    expect(await roleOf(person.staffId)).toBe("support");
  });
});

describe("disabling a staff member", () => {
  it("ends their sessions and sign-in at once, and cancels what waits on them", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const { staff: other, device, session } = await signedIn("administrator");
    // Something they put forward, and something about them.
    const theirs = value(await proposeInvite(context(), other, { idempotencyKey: key(), name: "Their Pick", role: "finance" })).response;
    const aboutThem = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: other.staffId, role: "support" })).response.changeId;

    expect(failure(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: admin.staffId }))).toEqual({ code: "OWN_CHANGE" });
    const done = value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: other.staffId })).response;
    expect(done).toEqual({ staffId: other.staffId, disabledAt: clock.now, invitedByThem: [] });
    expect(await staffSessionFor(context(), session)).toBeNull();
    const ended = await db.app.query("SELECT count(*)::int AS n FROM app.staff_sessions WHERE staff_id = $1 AND ended_at IS NULL", [other.staffId]);
    expect(ended.rows[0]?.n).toBe(0);
    const { challengeId, options } = await staffSignInOptions(context());
    expect(failure(await staffSignIn(context(), { challengeId, response: device.authenticate(options) }))).toEqual({ code: "PASSKEY_REFUSED" });

    const finance = await member("finance");
    expect(failure(await approveChange(context(), finance, { idempotencyKey: key(), changeId: theirs.changeId }))).toEqual({ code: "CHANGE_CLOSED" });
    expect(failure(await approveChange(context(), finance, { idempotencyKey: key(), changeId: aboutThem }))).toEqual({ code: "CHANGE_CLOSED" });
    expect(failure(await enrolOptions(context(), { invite: theirs.invite as string }))).toEqual({ code: "INVITE_INVALID" });
    expect(await events(aboutThem)).toEqual(["change_proposed", "change_cancelled"]);
    expect(failure(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: other.staffId }))).toEqual({ code: "CHANGE_CLOSED" });
    expect((await listTeam(context())).members.find((m) => m.staffId === other.staffId)).toMatchObject({ disabledAt: clock.now, enrolled: true });
  });

  it("stops an invitation not yet used", async () => {
    const admin = await member("administrator");
    const { staffId, invite } = value(await inviteStaff(context(), { name: "Never Came", role: "support", by: "server" }));
    value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId }));
    expect(failure(await enrolOptions(context(), { invite }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: "x" }))).toEqual({ code: "NOT_FOUND" });
  });

  it("does not approve a change put forward by someone since disabled, even with the database half way", async () => {
    const admin = await member("administrator");
    const proposer = await member("administrator", "Gone Soon");
    const { changeId } = value(await proposeInvite(context(), proposer, { idempotencyKey: key(), name: "Late Pick", role: "support" })).response;
    // As if they were disabled some other way than through disableStaff, which would have cancelled the change.
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [proposer.staffId]);
    expect(failure(await approveChange(context(), admin, { idempotencyKey: key(), changeId }))).toEqual({ code: "CHANGE_STALE" });
  });
});

describe("the work queue and the database", () => {
  it("puts each change before the roles that approve it, and closes it when decided", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const { changeId } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name: "Queue Test", role: "support" })).response;
    const item = (await listWork(context(), finance, 200)).items.find(
      (i) => i.topic === "staff.change_proposed" && (i.payload as { changeId: string }).changeId === changeId,
    );
    expect(item).toBeDefined();
    expect((await listWork(context(), { staffId: "s1", role: "support" }, 200)).items.some((i) => i.topic === "staff.change_proposed")).toBe(false);
    // It cannot be marked handled while it waits: approve it or turn it down.
    expect(failure(await handleWork(context(), finance, { idempotencyKey: key(), workId: item?.id as string, note: "Looked" }))).toEqual({
      code: "STILL_OPEN",
    });
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId }));
    expect((await listWork(context(), finance, 200)).items.some((i) => i.id === item?.id)).toBe(false);
  });

  it("lets the application change only a staff member's role and when they were disabled, and never the record", async () => {
    const person = await member("support");
    await expect(db.app.query("UPDATE app.staff SET name = 'Someone Else' WHERE id = $1", [person.staffId])).rejects.toThrow(/permission denied/);
    await expect(db.app.query("UPDATE app.staff_changes SET role = 'administrator'")).rejects.toThrow(/permission denied/);
    await expect(db.app.query("UPDATE app.staff_events SET event = 'invited'")).rejects.toThrow(/permission denied/);
    await expect(db.app.query("DELETE FROM app.staff_changes")).rejects.toThrow(/permission denied/);
  });
});

describe("review of #75: access never outlives whoever gave it, nor two accounts of one person", () => {
  it("revokes an approved invitation not yet used when whoever put it forward is disabled, and names who they invited", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const rogue = await member("administrator", "Rogue Admin");
    const waiting = value(await proposeInvite(context(), rogue, { idempotencyKey: key(), name: "Unused Pick", role: "administrator" })).response;
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: waiting.changeId }));
    const used = value(await proposeInvite(context(), rogue, { idempotencyKey: key(), name: "Used Pick", role: "support" })).response;
    const usedStaff = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: used.changeId })).response.staffId;
    const device = new SoftAuthenticator(OFFICE, "localhost");
    const opened = value(await enrolOptions(context(), { invite: used.invite as string }));
    value(await enrol(context(), { invite: used.invite as string, challengeId: opened.challengeId, response: device.register(opened.options) }));

    const done = value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: rogue.staffId })).response;
    // The link they still held is worth nothing now; whoever never made a passkey is disabled; whoever did is named.
    expect(failure(await enrolOptions(context(), { invite: waiting.invite as string }))).toEqual({ code: "INVITE_INVALID" });
    expect(done.invitedByThem).toEqual([usedStaff]);
    const team = (await listTeam(context())).members;
    expect(team.find((m) => m.name === "Unused Pick")?.disabledAt).toBe(clock.now);
    expect(team.find((m) => m.name === "Used Pick")?.disabledAt).toBeNull();
    expect(await events(waiting.changeId)).toEqual(["change_proposed", "change_approved", "invited", "invite_revoked"]);
  });

  it("takes back what someone put forward when they stop being an administrator, and never approves it after", async () => {
    const admin = await member("administrator");
    const finance = await member("finance");
    const leaving = await member("administrator", "Leaving Admin");
    const pending = value(await proposeInvite(context(), leaving, { idempotencyKey: key(), name: "Pending Pick", role: "administrator" })).response;
    const approved = value(await proposeInvite(context(), leaving, { idempotencyKey: key(), name: "Approved Pick", role: "support" })).response;
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: approved.changeId }));
    const demote = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: leaving.staffId, role: "support" })).response.changeId;
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: demote }));
    expect(failure(await approveChange(context(), finance, { idempotencyKey: key(), changeId: pending.changeId }))).toEqual({ code: "CHANGE_CLOSED" });
    expect(failure(await enrolOptions(context(), { invite: approved.invite as string }))).toEqual({ code: "INVITE_INVALID" });
    // And should a change from someone no longer an administrator still be waiting, it is not approved.
    const late = await member("administrator", "Late Admin");
    const theirs = value(await proposeInvite(context(), late, { idempotencyKey: key(), name: "Late Pick", role: "support" })).response.changeId;
    await bypass(`UPDATE app.staff SET role = 'support' WHERE id = '${late.staffId}'`);
    expect(failure(await approveChange(context(), finance, { idempotencyKey: key(), changeId: theirs }))).toEqual({ code: "CHANGE_STALE" });
  });

  it("never lets someone approve for whoever invited them, or for anyone they invited, however far down", async () => {
    const owner = await member("administrator", "Owner Admin");
    const finance = await member("finance");
    // The owner invites a second account, which a finance approver lets through.
    const alias = value(await proposeInvite(context(), owner, { idempotencyKey: key(), name: "Alias One", role: "administrator" })).response;
    const aliasId = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: alias.changeId })).response.staffId;
    const aliasStaff: Staff = { staffId: aliasId, role: "administrator" };
    const second = value(await proposeInvite(context(), aliasStaff, { idempotencyKey: key(), name: "Alias Two", role: "compliance" })).response;
    const secondId = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: second.changeId })).response.staffId;
    // Neither approves the other's changes, nor does the alias's own pick approve the owner's.
    const ownerChange = value(await proposeInvite(context(), owner, { idempotencyKey: key(), name: "Owner Pick", role: "support" })).response.changeId;
    expect(failure(await approveChange(context(), aliasStaff, { idempotencyKey: key(), changeId: ownerChange }))).toEqual({ code: "INVITED_BY_THEM" });
    expect(failure(await approveChange(context(), { staffId: secondId, role: "compliance" }, { idempotencyKey: key(), changeId: ownerChange }))).toEqual({
      code: "INVITED_BY_THEM",
    });
    const aliasChange = value(await proposeInvite(context(), aliasStaff, { idempotencyKey: key(), name: "Alias Pick", role: "support" })).response.changeId;
    expect(failure(await approveChange(context(), owner, { idempotencyKey: key(), changeId: aliasChange }))).toEqual({ code: "INVITED_BY_THEM" });
    // Someone unrelated still can.
    value(await approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId: ownerChange }));
  });

  it("lets every change that waited too long lapse with its record, and leave the work queue", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const person = await member("support");
    const role = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response.changeId;
    const invite = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name: "Never Approved", role: "support" })).response.changeId;
    clock.now += STAFF_LIMITS.changeHours * HOUR + 1;
    // A new change for the same person lapses the old one, with its record and its work item.
    value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "compliance" }));
    expect(await events(role)).toEqual(["change_proposed", "change_lapsed"]);
    // The worker lapses the rest.
    expect(await lapseOldChanges(context(), 1_000)).toBeGreaterThanOrEqual(1);
    expect(await events(invite)).toEqual(["change_proposed", "change_lapsed"]);
    const open = (await listWork(context(), finance, 200)).items.map((i) => (i.payload as { changeId?: string }).changeId);
    expect(open).not.toContain(role);
    expect(open).not.toContain(invite);
  });
});

describe("review of #74: a new passkey for someone who lost theirs", () => {
  it("is approved by a second person, and making it removes the old passkey and ends its sessions", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const { staff: person, device: lost, session } = await signedIn("support");
    expect(failure(await proposePasskey(context(), admin, { idempotencyKey: key(), staffId: admin.staffId }))).toEqual({ code: "OWN_CHANGE" });
    expect(failure(await proposePasskey(context(), admin, { idempotencyKey: key(), staffId: "nobody" }))).toEqual({ code: "NOT_FOUND" });
    const k = key();
    const put = value(await proposePasskey(context(), admin, { idempotencyKey: k, staffId: person.staffId })).response;
    expect(value(await proposePasskey(context(), admin, { idempotencyKey: k, staffId: person.staffId })).response).toEqual({
      changeId: put.changeId,
      invite: null,
    });
    // One change waits per person, of any kind.
    expect(failure(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" }))).toEqual({ code: "CHANGE_OPEN" });
    expect(failure(await enrolOptions(context(), { invite: put.invite as string }))).toEqual({ code: "INVITE_PENDING" });
    expect((await listChanges(context())).changes).toContainEqual(expect.objectContaining({ changeId: put.changeId, kind: "passkey", name: "Meron Alemu" }));
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: put.changeId }));

    const fresh = new SoftAuthenticator(OFFICE, "localhost");
    const opened = value(await enrolOptions(context(), { invite: put.invite as string }));
    expect(opened).toMatchObject({ name: "Meron Alemu", role: "support" });
    const made = value(await enrol(context(), { invite: put.invite as string, challengeId: opened.challengeId, response: fresh.register(opened.options) }));
    expect(made.staffId).toBe(person.staffId);
    // The old passkey and its session are gone; the new one signs in.
    expect(await staffSessionFor(context(), session)).toBeNull();
    const before = await staffSignInOptions(context());
    expect(failure(await staffSignIn(context(), { challengeId: before.challengeId, response: lost.authenticate(before.options) }))).toEqual({
      code: "PASSKEY_REFUSED",
    });
    const after = await staffSignInOptions(context());
    expect(value(await staffSignIn(context(), { challengeId: after.challengeId, response: fresh.authenticate(after.options) })).staffId).toBe(person.staffId);
    const kept = await db.app.query("SELECT event FROM app.staff_events WHERE staff_id = $1 ORDER BY id", [person.staffId]);
    expect(kept.rows.map((row) => row.event)).toEqual(expect.arrayContaining(["passkey_replaced", "passkey_refused"]));
  });
});

describe("review of #75: what is set once stays set, even for the application's own role", () => {
  it("refuses undoing a disable, redeciding a change, a role changed without its approval, and reopening what was used", async () => {
    const admin = await member("administrator");
    const person = await member("support");
    value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: person.staffId }));
    await expect(db.app.query("UPDATE app.staff SET disabled_at = NULL WHERE id = $1", [person.staffId])).rejects.toThrow(/set once/);
    const other = await member("support");
    await expect(db.app.query("UPDATE app.staff SET role = 'administrator' WHERE id = $1", [other.staffId])).rejects.toThrow(/only with its approval/);
    const { changeId } = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: other.staffId, role: "finance" })).response;
    value(await refuseChange(context(), await member("compliance"), { idempotencyKey: key(), changeId }));
    await expect(db.app.query("UPDATE app.staff_changes SET outcome = 'approved' WHERE id = $1", [changeId])).rejects.toThrow(/set once/);
    // An old approval is not reused for a later change of role.
    await expect(db.app.query("UPDATE app.staff SET role = 'finance' WHERE id = $1", [other.staffId])).rejects.toThrow(/only with its approval/);
    const { session } = await signedIn("finance");
    await db.app.query("UPDATE app.staff_sessions SET ended_at = now() WHERE token_hash IS NOT NULL AND ended_at IS NULL");
    await expect(db.app.query("UPDATE app.staff_sessions SET ended_at = NULL")).rejects.toThrow(/set once/);
    await expect(db.app.query("UPDATE app.staff_invites SET used_at = NULL WHERE used_at IS NOT NULL")).rejects.toThrow(/set once/);
    await expect(db.app.query("UPDATE app.staff_challenges SET used_at = NULL WHERE used_at IS NOT NULL")).rejects.toThrow(/set once/);
    expect(await staffSessionFor(context(), session)).toBeNull();
  });
});
