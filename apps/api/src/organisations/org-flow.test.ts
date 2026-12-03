import { ok } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, value } from "../../test/kit.js";
import { transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import {
  acceptInvite,
  changeRole,
  createOrganisation,
  inviteMember,
  ORG_LIMITS,
  organisationFor,
  organisationsOf,
  phoneHint,
  removeMember,
  revokeInvite,
} from "./org-flow.js";
import { mayGiveRole, orgMay } from "./roles.js";

/** Organisations, members and roles, and their isolation (R3 step 2; docs/adr/0006-organisations-and-payment-links.md). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person } = kit;
const DAY = 24 * 3_600_000;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** An organisation made by a new person, who is its owner. */
async function made(name = "Sample Trading PLC") {
  const owner = person();
  const org = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  return { owner, id: org.id };
}

/** An invitation as first shown, which is never null. */
function shown(invite: string | null): string {
  if (invite === null) throw new Error("no invitation was shown");
  return invite;
}

/** Someone joined to an organisation with a role, by invitation. */
async function joined(organisationId: string, by: string, role: string) {
  const someone = person();
  const { invite } = value(await inviteMember(context(), { userId: by }, { idempotencyKey: key(), organisationId, role })).response;
  value(await acceptInvite(context(), { userId: someone }, { idempotencyKey: key(), invite: shown(invite) }));
  return someone;
}

describe("organisations and their members", () => {
  it("makes an organisation with its maker as owner, and lists it only for its members", async () => {
    const { owner, id } = await made("  Sample Trading PLC ");
    expect(await organisationsOf(context(), { userId: owner })).toEqual([{ id, name: "Sample Trading PLC", role: "owner" }]);
    expect(await organisationsOf(context(), { userId: person() })).toEqual([]);
    const seen = value(await organisationFor(context(), { userId: owner }, id));
    expect(seen).toMatchObject({ id, name: "Sample Trading PLC", role: "owner", members: [{ memberId: owner, role: "owner" }], invites: [] });
    // Someone not in it learns nothing, not even that it exists.
    expect(seen.members).toEqual([{ memberId: owner, label: owner, role: "owner", addedAt: expect.any(Number) }]);
    expect(failure(await organisationFor(context(), { userId: person() }, id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await organisationFor(context(), { userId: owner }, "not-an-id"))).toEqual({ code: "NOT_FOUND" });
    // A repeat of the same request makes nothing more.
    const k = key();
    const first = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: k, name: "Second" }));
    const again = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: k, name: "Second" }));
    expect(again).toEqual({ response: first.response, replayed: true });
    expect((await organisationsOf(context(), { userId: owner })).map((o) => o.name)).toEqual(["Sample Trading PLC", "Second"]);
    expect(failure(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name: "   " }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name: "x".repeat(101) }))).toEqual({
      code: "INVALID_REQUEST",
    });
  });

  it("joins people by one-time invitation, which expires, can be withdrawn, and is kept only as a hash", async () => {
    const { owner, id } = await made();
    const someone = person();
    const { invite, expiresAt } = value(
      await inviteMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, role: "finance" }),
    ).response;
    expect(expiresAt).toBe(clock.now + ORG_LIMITS.inviteDays * DAY);
    const kept = await transactFor(db.app, id, async (tx) =>
      ok((await tx.query("SELECT token_hash FROM app.organisation_invites WHERE organisation_id = $1", [id])).rows),
    );
    expect(JSON.stringify(kept)).not.toContain(invite);
    expect(value(await acceptInvite(context(), { userId: someone }, { idempotencyKey: key(), invite: shown(invite) })).response).toEqual({
      organisationId: id,
      role: "finance",
    });
    // Once only.
    expect(failure(await acceptInvite(context(), { userId: person() }, { idempotencyKey: key(), invite: shown(invite) }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await acceptInvite(context(), { userId: person() }, { idempotencyKey: key(), invite: "x".repeat(43) }))).toEqual({ code: "INVITE_INVALID" });
    expect(failure(await acceptInvite(context(), { userId: person() }, { idempotencyKey: key(), invite: "bad" }))).toEqual({ code: "INVITE_INVALID" });
    // Someone already in it is told so.
    const second = value(await inviteMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, role: "viewer" })).response;
    expect(failure(await acceptInvite(context(), { userId: someone }, { idempotencyKey: key(), invite: shown(second.invite) }))).toEqual({
      code: "ALREADY_MEMBER",
    });
    // Withdrawn, or too late: refused.
    const listed = value(await organisationFor(context(), { userId: owner }, id)).invites;
    expect(listed.map((i) => i.role)).toEqual(["viewer"]);
    value(await revokeInvite(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, inviteId: listed[0]?.id ?? "" }));
    expect(failure(await acceptInvite(context(), { userId: person() }, { idempotencyKey: key(), invite: shown(second.invite) }))).toEqual({
      code: "INVITE_INVALID",
    });
    const late = value(await inviteMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, role: "viewer" })).response;
    clock.now += ORG_LIMITS.inviteDays * DAY + 1;
    expect(failure(await acceptInvite(context(), { userId: person() }, { idempotencyKey: key(), invite: shown(late.invite) }))).toEqual({
      code: "INVITE_INVALID",
    });
    // Members see each other; only those who manage members see invitations.
    expect(value(await organisationFor(context(), { userId: someone }, id))).toMatchObject({ role: "finance", invites: [] });
  });

  it("shows an invitation once and keeps it nowhere, not in the record of the request either (review of #115)", async () => {
    const { owner, id } = await made();
    const k = key();
    const first = value(await inviteMember(context(), { userId: owner }, { idempotencyKey: k, organisationId: id, role: "owner" }));
    const invite = shown(first.response.invite);
    const again = value(await inviteMember(context(), { userId: owner }, { idempotencyKey: k, organisationId: id, role: "owner" }));
    expect(again).toEqual({ response: { invite: null, expiresAt: first.response.expiresAt }, replayed: true });
    const stored = await db.owner.query("SELECT count(*)::int AS n FROM app.idempotency_keys WHERE response::text LIKE '%' || $1 || '%'", [invite]);
    expect(stored.rows[0]).toEqual({ n: 0 });
  });

  it("lets each role do only what it may: admins never touch owners, and one owner always stays", async () => {
    const { owner, id } = await made();
    const admin = await joined(id, owner, "admin");
    const finance = await joined(id, admin, "finance");
    // An admin may not make an owner, invite one, or change or remove one.
    expect(failure(await inviteMember(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, role: "owner" }))).toEqual({
      code: "FORBIDDEN",
    });
    expect(failure(await changeRole(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, memberId: finance, role: "owner" }))).toEqual({
      code: "FORBIDDEN",
    });
    expect(failure(await changeRole(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, memberId: owner, role: "viewer" }))).toEqual({
      code: "FORBIDDEN",
    });
    expect(failure(await removeMember(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, memberId: owner }))).toEqual({
      code: "FORBIDDEN",
    });
    // Finance manages no one.
    expect(failure(await inviteMember(context(), { userId: finance }, { idempotencyKey: key(), organisationId: id, role: "viewer" }))).toEqual({
      code: "FORBIDDEN",
    });
    // An admin changes a non-owner's role.
    value(await changeRole(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, memberId: finance, role: "viewer" }));
    // The last owner cannot step down or leave; with a second owner they can.
    expect(failure(await changeRole(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: owner, role: "admin" }))).toEqual({
      code: "LAST_OWNER",
    });
    expect(failure(await removeMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: owner }))).toEqual({
      code: "LAST_OWNER",
    });
    value(await changeRole(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: admin, role: "owner" }));
    value(await removeMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: owner }));
    expect(await organisationsOf(context(), { userId: owner })).toEqual([]);
    expect(failure(await organisationFor(context(), { userId: owner }, id))).toEqual({ code: "NOT_FOUND" });
    // A member may leave by themselves.
    value(await removeMember(context(), { userId: finance }, { idempotencyKey: key(), organisationId: id, memberId: finance }));
    expect(value(await organisationFor(context(), { userId: admin }, id)).members.map((m) => m.role)).toEqual(["owner"]);
    // Asking about someone not in it, or an unknown role.
    expect(failure(await changeRole(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, memberId: person(), role: "viewer" }))).toEqual({
      code: "NOT_FOUND",
    });
    expect(failure(await inviteMember(context(), { userId: admin }, { idempotencyKey: key(), organisationId: id, role: "boss" }))).toEqual({
      code: "INVALID_REQUEST",
    });
    // What happened is kept, in order, never changed.
    const events = await transactFor(db.app, id, async (tx) =>
      ok(
        (await tx.query("SELECT event FROM app.organisation_events WHERE organisation_id = $1 ORDER BY at, id", [id])).rows.map(
          (r) => (r as { event: string }).event,
        ),
      ),
    );
    expect(value(events)).toEqual(["created", "invited", "joined", "invited", "joined", "role_changed", "role_changed", "removed", "removed"]);
    await expect(db.owner.query("UPDATE app.organisation_events SET event = 'created' WHERE organisation_id = $1", [id])).rejects.toThrow(/only added/);
  });

  it("keeps the rules for roles in one table", () => {
    expect(orgMay("finance", "statements.read")).toBe(true);
    expect(orgMay("viewer", "deals.act")).toBe(false);
    expect(mayGiveRole("admin", null, "finance")).toBe(true);
    expect(mayGiveRole("admin", "owner", "admin")).toBe(false);
    expect(mayGiveRole("owner", "owner", "admin")).toBe(true);
    expect(mayGiveRole("viewer", null, "viewer")).toBe(false);
  });
});

describe("tenant isolation in the database (docs/04, threat 8)", () => {
  /** Rows of every organisation table the application's role sees, acting for `tenant` (or for none). */
  async function seen(tenant: string | null): Promise<Record<string, string[]>> {
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      if (tenant !== null) await client.query("SELECT set_config('app.tenant', $1, true)", [tenant]);
      const out: Record<string, string[]> = {};
      for (const table of ["organisations", "organisation_members", "organisation_invites", "organisation_events"]) {
        const column = table === "organisations" ? "id" : "organisation_id";
        out[table] = [...new Set((await client.query(`SELECT ${column}::text AS org FROM app.${table}`)).rows.map((r) => r.org as string))];
      }
      return out;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  it("shows an organisation's rows only when acting for it; nothing when acting for none; all only when asked for on purpose", async () => {
    const a = await made("Alpha");
    const b = await made("Beta");
    await inviteMember(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: a.id, role: "viewer" });
    await inviteMember(context(), { userId: b.owner }, { idempotencyKey: key(), organisationId: b.id, role: "viewer" });
    const asA = await seen(a.id);
    for (const rows of Object.values(asA)) expect(rows).toEqual([a.id]);
    for (const rows of Object.values(await seen(null))) expect(rows).toEqual([]);
    const all = await seen("*");
    for (const rows of Object.values(all)) expect(rows).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("refuses to write a row for another organisation than the one acted for", async () => {
    const a = await made("Gamma");
    const b = await made("Delta");
    const crossing = transactFor(db.app, a.id, async (tx) => {
      await tx.query(
        "INSERT INTO app.organisation_members (organisation_id, member_id, role, added_by, added_at) VALUES ($1, 'intruder', 'owner', 'intruder', now())",
        [b.id],
      );
      return ok(null);
    });
    await expect(crossing).rejects.toThrow(/row-level security/);
    const changing = await transactFor(db.app, a.id, async (tx) =>
      ok((await tx.query("UPDATE app.organisation_members SET role = 'viewer' WHERE organisation_id = $1 RETURNING 1", [b.id])).rows.length),
    );
    expect(value(changing)).toBe(0);
    // Acting for an organisation is only ever an id, or every one on purpose.
    expect(() => transactFor(db.app, "a' OR true --", async () => ok(null))).toThrow(/a tenant is/);
  });

  it("never lets a member of one organisation act on another through the flows", async () => {
    const a = await made("Epsilon");
    const b = await made("Zeta");
    expect(failure(await organisationFor(context(), { userId: a.owner }, b.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await inviteMember(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: b.id, role: "owner" }))).toEqual({
      code: "NOT_FOUND",
    });
    expect(
      failure(await changeRole(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: b.id, memberId: b.owner, role: "viewer" })),
    ).toEqual({
      code: "NOT_FOUND",
    });
    expect(failure(await removeMember(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: b.id, memberId: b.owner }))).toEqual({
      code: "NOT_FOUND",
    });
    const bInvite = value(await inviteMember(context(), { userId: b.owner }, { idempotencyKey: key(), organisationId: b.id, role: "viewer" }));
    expect(bInvite.response.invite).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const bInvites = value(await organisationFor(context(), { userId: b.owner }, b.id)).invites;
    expect(
      failure(await revokeInvite(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: a.id, inviteId: bInvites[0]?.id ?? "" })),
    ).toEqual({
      code: "NOT_FOUND",
    });
  });
});

describe("how members see each other", () => {
  it("names an account by its phone number mostly hidden, never the whole of it", async () => {
    const phone = `+2519${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const account = (await db.app.query("INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', $1, now()) RETURNING id::text AS id", [phone]))
      .rows[0] as { id: string };
    const { owner, id } = await made();
    const { invite } = value(await inviteMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, role: "viewer" })).response;
    value(await acceptInvite(context(), { userId: account.id }, { idempotencyKey: key(), invite: shown(invite) }));
    const members = value(await organisationFor(context(), { userId: owner }, id)).members;
    expect(members.map((m) => m.label)).toEqual([owner, phoneHint(phone)]);
    expect(JSON.stringify(members)).not.toContain(phone.slice(4));
    expect(phoneHint("+251911234567")).toBe("09•• ••• 567");
    expect(phoneHint("+251711234567")).toBe("07•• ••• 567");
  });
});
