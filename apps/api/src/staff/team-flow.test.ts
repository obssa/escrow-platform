import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SoftAuthenticator } from "../../test/authenticator.js";
import { createKit, failure, HOUR, value } from "../../test/kit.js";
import { handleWork, listWork } from "../backoffice/work.js";
import type { Staff, StaffRole } from "../http/auth.js";
import { allMigrations } from "../platform/migrations.js";
import {
  CODE_TRIES,
  enrol,
  enrolOptions,
  inviteStaff,
  linksOnOtherKeys,
  STAFF_LIMITS,
  staffSessionFor,
  staffSignIn,
  staffSignInOptions,
} from "./staff-flow.js";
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
    const ka = key();
    const approved = value(await approveChange(context(), finance, { idempotencyKey: ka, changeId })).response;
    expect(approved).toMatchObject({ changeId, role: "support" });
    expect(approved.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    // The code is shown once, to whoever approved, and never stored.
    expect(value(await approveChange(context(), finance, { idempotencyKey: ka, changeId })).response.code).toBeNull();
    const kept = await db.app.query("SELECT response::text AS r FROM app.idempotency_keys WHERE key = $1", [ka]);
    expect(kept.rows[0]?.r).not.toContain(approved.code);

    // The link alone opens nothing: the code from whoever approved is needed too (review of #77).
    expect(failure(await enrolOptions(context(), { invite: invite as string }))).toEqual({ code: "CODE_NEEDED" });
    const opened = value(await enrolOptions(context(), { invite: invite as string, code: (approved.code as string).toLowerCase().replace("-", " ") }));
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
    const usedOk = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: used.changeId })).response;
    const usedStaff = usedOk.staffId;
    const device = new SoftAuthenticator(OFFICE, "localhost");
    const code = usedOk.code as string;
    const opened = value(await enrolOptions(context(), { invite: used.invite as string, code }));
    value(await enrol(context(), { invite: used.invite as string, code, challengeId: opened.challengeId, response: device.register(opened.options) }));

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
    const code = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: put.changeId })).response.code as string;

    const fresh = new SoftAuthenticator(OFFICE, "localhost");
    const opened = value(await enrolOptions(context(), { invite: put.invite as string, code }));
    expect(opened).toMatchObject({ name: "Meron Alemu", role: "support" });
    const made = value(
      await enrol(context(), { invite: put.invite as string, code, challengeId: opened.challengeId, response: fresh.register(opened.options) }),
    );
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

describe("review of #77: access is never handed over by one person", () => {
  /** An invitation put forward and approved, with its link and code. */
  async function approvedInvite(name: string) {
    const admin = await member("administrator");
    const { changeId, invite } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name, role: "support" })).response;
    const done = value(await approveChange(context(), await member("finance"), { idempotencyKey: key(), changeId })).response;
    return { admin, changeId, invite: invite as string, code: done.code as string, staffId: done.staffId };
  }

  it("refuses wrong codes, and revokes the link at the fifth", async () => {
    clock.now += HOUR;
    const { invite, code, staffId } = await approvedInvite("Guessed At");
    for (let n = 1; n < CODE_TRIES; n += 1) expect(failure(await enrolOptions(context(), { invite, code: "AAAAA-AAAAA" }))).toEqual({ code: "CODE_WRONG" });
    expect(failure(await enrolOptions(context(), { invite, code: "AAAAA-AAAAA" }))).toEqual({ code: "INVITE_INVALID" });
    // Revoked: even the right code is too late.
    expect(failure(await enrolOptions(context(), { invite, code }))).toEqual({ code: "INVITE_INVALID" });
    const kept = await db.app.query("SELECT event FROM app.staff_events WHERE staff_id = $1 AND event IN ('code_wrong', 'invite_revoked')", [staffId]);
    expect(kept.rows.map((row) => row.event).sort()).toEqual([...Array(CODE_TRIES).fill("code_wrong"), "invite_revoked"]);
  });

  it("needs the code at the passkey too, not only to open the page", async () => {
    const { invite, code } = await approvedInvite("Checked Twice");
    const opened = value(await enrolOptions(context(), { invite, code }));
    const device = new SoftAuthenticator(OFFICE, "localhost");
    expect(failure(await enrol(context(), { invite, challengeId: opened.challengeId, response: device.register(opened.options) }))).toEqual({
      code: "CODE_NEEDED",
    });
    const again = value(await enrolOptions(context(), { invite, code }));
    value(await enrol(context(), { invite, code, challengeId: again.challengeId, response: device.register(again.options) }));
  });

  it("lets an approved link not yet used be withdrawn, and keeps only the newest link for a person", async () => {
    const { admin, changeId, invite, code } = await approvedInvite("Withdrawn Pick");
    expect((await listChanges(context())).changes).toContainEqual(expect.objectContaining({ changeId, approved: true, lapsed: false }));
    expect(value(await refuseChange(context(), admin, { idempotencyKey: key(), changeId })).response.outcome).toBe("revoked");
    expect(failure(await enrolOptions(context(), { invite, code }))).toEqual({ code: "INVITE_INVALID" });
    expect((await listChanges(context())).changes.map((c) => c.changeId)).not.toContain(changeId);
    expect(failure(await refuseChange(context(), admin, { idempotencyKey: key(), changeId }))).toEqual({ code: "CHANGE_CLOSED" });

    // A second new passkey for the same person revokes the first link, approved but unused.
    const { staff: person } = await signedIn("support");
    const finance = await member("finance");
    const first = value(await proposePasskey(context(), admin, { idempotencyKey: key(), staffId: person.staffId })).response;
    const firstCode = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: first.changeId })).response.code as string;
    const second = value(await proposePasskey(context(), admin, { idempotencyKey: key(), staffId: person.staffId })).response;
    value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: second.changeId }));
    expect(failure(await enrolOptions(context(), { invite: first.invite as string, code: firstCode }))).toEqual({ code: "INVITE_INVALID" });
  });

  it("leaves one passkey when two links for one person are used at the same moment", async () => {
    // The second link below is written with the database's clock, so the service's clock is the real one from the start:
    // set only after the first link was made, that link was already more than a day old once the real date passed the
    // kit's fixed start (it began failing on 12 Dec 2026).
    clock.now = Math.max(clock.now, Date.now());
    const { staffId, invite, code } = await approvedInvite("Raced Twice");
    // A second, older-style link for the same person, as the command on the server makes (no code).
    const extra = "r".repeat(43);
    await db.owner.query(
      "INSERT INTO app.staff_invites (staff_id, token_hash, expires_at, created_at) VALUES ($1, encode(sha256($2::bytea), 'hex'), now() + interval '1 day', now())",
      [staffId, extra],
    );
    const a = new SoftAuthenticator(OFFICE, "localhost");
    const b = new SoftAuthenticator(OFFICE, "localhost");
    const oa = value(await enrolOptions(context(), { invite, code }));
    const ob = value(await enrolOptions(context(), { invite: extra }));
    await Promise.all([
      enrol(context(), { invite, code, challengeId: oa.challengeId, response: a.register(oa.options) }),
      enrol(context(), { invite: extra, challengeId: ob.challengeId, response: b.register(ob.options) }),
    ]);
    const live = await db.app.query("SELECT count(*)::int AS n FROM app.staff_passkeys WHERE staff_id = $1 AND removed_at IS NULL", [staffId]);
    expect(live.rows[0]?.n).toBe(1);
  });

  it("never lets someone approve a change about whoever invited them, or about someone they invited", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const finance = await member("finance");
    const inviter = await member("administrator", "Inviter Admin");
    const theirs = value(await proposeInvite(context(), inviter, { idempotencyKey: key(), name: "Their Friend", role: "compliance" })).response;
    const friendId = value(await approveChange(context(), finance, { idempotencyKey: key(), changeId: theirs.changeId })).response.staffId;
    const promote = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: inviter.staffId, role: "finance" })).response.changeId;
    expect(failure(await approveChange(context(), { staffId: friendId, role: "compliance" }, { idempotencyKey: key(), changeId: promote }))).toEqual({
      code: "INVITED_BY_THEM",
    });
  });

  it("reads whoever approves again: disabled, or no longer in a role that approves, they cannot", async () => {
    const admin = await member("administrator");
    const person = await member("support");
    const { changeId } = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: person.staffId, role: "finance" })).response;
    const approver = await member("finance");
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [approver.staffId]);
    expect(failure(await approveChange(context(), approver, { idempotencyKey: key(), changeId }))).toEqual({ code: "FORBIDDEN" });
    const support = await member("support");
    expect(failure(await approveChange(context(), { staffId: support.staffId, role: "finance" }, { idempotencyKey: key(), changeId }))).toEqual({
      code: "FORBIDDEN",
    });
  });

  it("never lets the application put a change forward already decided", async () => {
    const person = await member("support");
    await expect(
      db.app.query(
        `INSERT INTO app.staff_changes (mode, kind, staff_id, from_role, role, proposed_by, proposed_at, outcome, decided_by, decided_at)
         VALUES ('test', 'role', $1, 'support', 'administrator', 'x', now(), 'approved', 'y', now())`,
        [person.staffId],
      ),
    ).rejects.toThrow(/undecided/);
  });
});

describe("review of #78: the code kept safe, and links that never outlive their approver", () => {
  async function approvedInvite(name: string, approver?: Staff) {
    const admin = await member("administrator");
    const { changeId, invite } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name, role: "support" })).response;
    const by = approver ?? (await member("finance"));
    const done = value(await approveChange(context(), by, { idempotencyKey: key(), changeId })).response;
    return { admin, by, changeId, invite: invite as string, code: done.code as string, staffId: done.staffId };
  }

  it("keeps the code as a keyed hash: the database alone is no way to try codes", async () => {
    clock.now += HOUR;
    const { staffId, code } = await approvedInvite("Keyed Code");
    const kept = await db.app.query("SELECT code_hash FROM app.staff_invites WHERE staff_id = $1", [staffId]);
    const plain = (await db.app.query("SELECT encode(sha256(convert_to($1, 'UTF8')), 'hex') AS h", [code.replace("-", "")])).rows[0]?.h;
    expect(kept.rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(kept.rows[0]?.code_hash).not.toBe(plain);
  });

  it("revokes the links someone approved when they are disabled, or stop being an approver", async () => {
    const approver = await member("finance", "Leaving Approver");
    const first = await approvedInvite("Approved By Them", approver);
    const second = await approvedInvite("Approved By Them Too", approver);
    const admin = await member("administrator");
    value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: approver.staffId }));
    expect(failure(await enrolOptions(context(), { invite: first.invite, code: first.code }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await enrolOptions(context(), { invite: second.invite, code: second.code }))).toEqual({ code: "INVITE_INVALID" });

    const other = await member("compliance", "Moving Approver");
    const third = await approvedInvite("Approved Before Move", other);
    const move = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId: other.staffId, role: "support" })).response.changeId;
    value(await approveChange(context(), await member("finance"), { idempotencyKey: key(), changeId: move }));
    expect(failure(await enrolOptions(context(), { invite: third.invite, code: third.code }))).toEqual({ code: "INVITE_INVALID" });
  });

  it("does not finish making a passkey for someone disabled while it waited for them", async () => {
    clock.now = Date.now();
    const { staffId, invite, code } = await approvedInvite("Disabled Meanwhile");
    const opened = value(await enrolOptions(context(), { invite, code }));
    const holder = new pg.Client({ connectionString: db.ownerUri });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.staff WHERE id = $1 FOR UPDATE", [staffId]);
      const device = new SoftAuthenticator(OFFICE, "localhost");
      const making = enrol(context(), { invite, code, challengeId: opened.challengeId, response: device.register(opened.options) });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [staffId]);
      await holder.query("COMMIT");
      expect(failure(await making)).toEqual({ code: "INVITE_INVALID" });
    } finally {
      await holder.end();
    }
    const passkeys = await db.app.query("SELECT count(*)::int AS n FROM app.staff_passkeys WHERE staff_id = $1", [staffId]);
    expect(passkeys.rows[0]?.n).toBe(0);
  });

  it("records the links a new passkey revokes, and lists no link for someone disabled", async () => {
    const { admin, staffId, invite, code, changeId } = await approvedInvite("Two Links");
    const extra = "e".repeat(43);
    await db.owner.query(
      "INSERT INTO app.staff_invites (staff_id, token_hash, expires_at, created_at) VALUES ($1, encode(sha256(convert_to($2, 'UTF8')), 'hex'), now() + interval '1 day', now())",
      [staffId, extra],
    );
    clock.now = Date.now();
    const opened = value(await enrolOptions(context(), { invite, code }));
    value(
      await enrol(context(), { invite, code, challengeId: opened.challengeId, response: new SoftAuthenticator(OFFICE, "localhost").register(opened.options) }),
    );
    const revoked = await db.app.query("SELECT count(*)::int AS n FROM app.staff_events WHERE staff_id = $1 AND event = 'invite_revoked'", [staffId]);
    expect(revoked.rows[0]?.n).toBe(1);

    const later = await approvedInvite("Disabled Before Use");
    value(await disableStaff(context(), admin, { idempotencyKey: key(), staffId: later.staffId }));
    const shown = (await listChanges(context())).changes.map((c) => c.changeId);
    expect(shown).not.toContain(later.changeId);
    expect(shown).not.toContain(changeId);
  });

  it("refuses the database tricks: wrong codes counted down, a change approved where it was put forward, a codeless link for someone with a passkey", async () => {
    const { staffId, invite } = await approvedInvite("Counted Up");
    expect(failure(await enrolOptions(context(), { invite, code: "AAAAA-AAAAA" }))).toEqual({ code: "CODE_WRONG" });
    await expect(db.app.query("UPDATE app.staff_invites SET wrong_codes = 0 WHERE staff_id = $1", [staffId])).rejects.toThrow(/only goes up/);

    const person = await member("support");
    const client = new pg.Client({ connectionString: db.appUri });
    await client.connect();
    try {
      await client.query("BEGIN");
      const made = await client.query(
        "INSERT INTO app.staff_changes (mode, kind, staff_id, from_role, role, proposed_by, proposed_at) VALUES ('test', 'role', $1, 'support', 'administrator', 'x', now()) RETURNING id",
        [person.staffId],
      );
      await expect(
        client.query("UPDATE app.staff_changes SET outcome = 'approved', decided_by = 'y', decided_at = now() WHERE id = $1", [made.rows[0]?.id]),
      ).rejects.toThrow(/never approved in the transaction/);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }

    const { staff: enrolled } = await signedIn("administrator");
    await expect(
      db.app.query("INSERT INTO app.staff_invites (staff_id, token_hash, expires_at, created_at) VALUES ($1, $2, now() + interval '1 day', now())", [
        enrolled.staffId,
        "f".repeat(64),
      ]),
    ).rejects.toThrow(/never had a passkey/);
  });
});

describe("review of #79: keys rotate without false alarms, codes bound to their link, nobody left unvetted", () => {
  async function approvedInvite(name: string, approver?: Staff) {
    const admin = await member("administrator");
    const { changeId, invite } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name, role: "administrator" })).response;
    const by = approver ?? (await member("finance"));
    const done = value(await approveChange(context(), by, { idempotencyKey: key(), changeId })).response;
    return { admin, invite: invite as string, code: done.code as string, staffId: done.staffId };
  }

  it("keeps a link working through a key rotation, and refuses it plainly once its key is gone, counting no wrong codes", async () => {
    clock.now += HOUR;
    const { invite, code, staffId } = await approvedInvite("Through Rotation");
    const old = context().secrets.accounts;
    const rotated = { ...context(), secrets: { accounts: "n".repeat(32), accountsPrevious: old } };
    expect(await linksOnOtherKeys(rotated)).toBeGreaterThanOrEqual(1);
    value(await enrolOptions(rotated, { invite, code }));
    const dropped = { ...context(), secrets: { accounts: "n".repeat(32) } };
    expect(failure(await enrolOptions(dropped, { invite, code }))).toEqual({ code: "INVITE_INVALID" });
    const wrong = await db.app.query("SELECT count(*)::int AS n FROM app.staff_events WHERE staff_id = $1 AND event = 'code_wrong'", [staffId]);
    expect(wrong.rows[0]?.n).toBe(0);
  });

  it("binds the code to its own link: a stored hash copied to another link opens nothing", async () => {
    const first = await approvedInvite("Bound One");
    const second = await approvedInvite("Bound Two");
    await bypass(
      `UPDATE app.staff_invites SET code_hash = (SELECT code_hash FROM app.staff_invites WHERE staff_id = '${first.staffId}') WHERE staff_id = '${second.staffId}'`,
    );
    expect(failure(await enrolOptions(context(), { invite: second.invite, code: first.code }))).toEqual({ code: "CODE_WRONG" });
  });

  it("disables someone let in by an approver since removed, if they never made a passkey", async () => {
    const approver = await member("finance", "Removed Approver");
    const { staffId } = await approvedInvite("Never Vetted Admin", approver);
    value(await disableStaff(context(), await member("administrator"), { idempotencyKey: key(), staffId: approver.staffId }));
    expect((await listTeam(context())).members.find((m) => m.staffId === staffId)?.disabledAt).not.toBeNull();
  });
});

describe("review of #80: refusing no more than needed", () => {
  async function approvedInvite(name: string, approver?: Staff) {
    const admin = await member("administrator");
    const { changeId, invite } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name, role: "support" })).response;
    const by = approver ?? (await member("finance"));
    const done = value(await approveChange(context(), by, { idempotencyKey: key(), changeId })).response;
    return { admin, changeId, invite: invite as string, code: done.code as string, staffId: done.staffId };
  }

  it("refuses plainly a link whose code was made before codes were bound to their link, counting no wrong code", async () => {
    clock.now += HOUR;
    const { invite, code, staffId } = await approvedInvite("Old Style Code");
    await bypass(`UPDATE app.staff_invites SET code_key = NULL WHERE staff_id = '${staffId}'`);
    expect(failure(await enrolOptions(context(), { invite, code }))).toEqual({ code: "INVITE_INVALID" });
    const wrong = await db.app.query("SELECT count(*)::int AS n FROM app.staff_events WHERE staff_id = $1 AND event = 'code_wrong'", [staffId]);
    expect(wrong.rows[0]?.n).toBe(0);
  });

  it("records wrong codes and the revocation with the change they belong to", async () => {
    const { invite, staffId, changeId } = await approvedInvite("Traced Codes");
    for (let n = 0; n < CODE_TRIES; n += 1) await enrolOptions(context(), { invite, code: "AAAAA-AAAAA" });
    const kept = await db.app.query("SELECT DISTINCT change_id FROM app.staff_events WHERE staff_id = $1 AND event IN ('code_wrong', 'invite_revoked')", [
      staffId,
    ]);
    expect(kept.rows).toEqual([{ change_id: changeId }]);
  });

  it("keeps someone vetted again by another approver when the first is removed", async () => {
    const first = await member("finance", "First Approver");
    const { admin, staffId } = await approvedInvite("Vetted Twice", first);
    const again = value(await proposePasskey(context(), admin, { idempotencyKey: key(), staffId })).response;
    const code = value(await approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId: again.changeId })).response.code as string;
    value(await disableStaff(context(), await member("administrator"), { idempotencyKey: key(), staffId: first.staffId }));
    expect((await listTeam(context())).members.find((m) => m.staffId === staffId)?.disabledAt).toBeNull();
    value(await enrolOptions(context(), { invite: again.invite as string, code }));
  });

  it("keeps the links an administrator approved when they move to another role that approves", async () => {
    const approver = await member("administrator", "Moving Admin");
    const { invite, code, staffId } = await approvedInvite("Kept Link", approver);
    const move = value(await proposeRole(context(), await member("administrator"), { idempotencyKey: key(), staffId: approver.staffId, role: "finance" }))
      .response.changeId;
    value(await approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId: move }));
    value(await enrolOptions(context(), { invite, code }));
    expect((await listTeam(context())).members.find((m) => m.staffId === staffId)?.disabledAt).toBeNull();
  });

  it("cancels what waits about someone disabled along with whoever let them in", async () => {
    const approver = await member("finance", "Removed With Them");
    const { admin, staffId } = await approvedInvite("Disabled Along", approver);
    const waiting = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId, role: "compliance" })).response.changeId;
    value(await disableStaff(context(), await member("administrator"), { idempotencyKey: key(), staffId: approver.staffId }));
    expect(await events(waiting)).toEqual(["change_proposed", "change_cancelled"]);
  });

  it("counts only this mode's links for people still on the staff", async () => {
    const { staffId } = await approvedInvite("Live Elsewhere");
    await bypass(`UPDATE app.staff_invites SET code_key = 'ffffffffffffffff' WHERE staff_id = '${staffId}'`);
    const before = await linksOnOtherKeys(context());
    expect(await linksOnOtherKeys({ ...context(), mode: "live" })).toBe(0);
    await db.owner.query("UPDATE app.staff SET disabled_at = now() WHERE id = $1", [staffId]);
    expect(await linksOnOtherKeys(context())).toBe(before - 1);
  });
});

describe("review of #82: only a new passkey still open vouches for someone again", () => {
  it("disables someone a removed approver let in, even after a role change someone else approved", async () => {
    clock.now += HOUR;
    const admin = await member("administrator");
    const first = await member("finance", "Removed Approver Two");
    const { changeId } = value(await proposeInvite(context(), admin, { idempotencyKey: key(), name: "Role Changed Only", role: "support" })).response;
    const staffId = value(await approveChange(context(), first, { idempotencyKey: key(), changeId })).response.staffId;
    const move = value(await proposeRole(context(), admin, { idempotencyKey: key(), staffId, role: "compliance" })).response.changeId;
    value(await approveChange(context(), await member("compliance"), { idempotencyKey: key(), changeId: move }));
    value(await disableStaff(context(), await member("administrator"), { idempotencyKey: key(), staffId: first.staffId }));
    expect((await listTeam(context())).members.find((m) => m.staffId === staffId)?.disabledAt).not.toBeNull();
  });
});
