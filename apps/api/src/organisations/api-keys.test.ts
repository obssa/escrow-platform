import { ok } from "@escrow/domain";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { sha256 } from "../accounts/account-flow.js";
import { transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import { API_KEY, keyCaller, listKeys, makeKey, mayGiveScopes, revokeKey } from "./api-keys.js";
import { acceptInvite, createOrganisation, inviteMember, removeMember } from "./org-flow.js";
import { LINKS_PAGE, listLinks } from "./payment-links.js";

/** An organisation's API keys (R4 step 2; docs/adr/0007-developer-platform.md, section 1). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});

afterAll(async () => {
  await db.close();
});

async function business(name: string) {
  const owner = person();
  const { id } = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  return { owner, id };
}

async function join(organisationId: string, by: string, role: string): Promise<string> {
  const { invite } = value(await inviteMember(context(), { userId: by }, { idempotencyKey: key(), organisationId, role })).response;
  const who = person();
  value(await acceptInvite(context(), { userId: who }, { idempotencyKey: key(), invite: invite ?? "" }));
  return who;
}

describe("an organisation's API keys", () => {
  it("are shown once, kept only as a hash, listed without themselves, and found by the key", async () => {
    const shop = await business("Keys Shop PLC");
    const asked = { idempotencyKey: key(), organisationId: shop.id, name: "  Online shop  ", scopes: ["deals.read", "deals.read", "links.write"] };
    const made = value(await makeKey(context(), { userId: shop.owner }, asked)).response;
    const presented = made.key as string;
    expect(presented).toMatch(API_KEY);
    expect(presented.startsWith("esk_test_")).toBe(true);
    expect(made.view).toMatchObject({
      name: "Online shop",
      lastFour: presented.slice(-4),
      scopes: ["deals.read", "links.write"],
      madeBy: shop.owner,
      revokedAt: null,
    });
    // Sent again: the same key, but not shown again; nothing new is made.
    const again = value(await makeKey(context(), { userId: shop.owner }, asked));
    expect([again.replayed, again.response.key, again.response.view.id]).toEqual([true, null, made.view.id]);

    // Never stored: only its hash, which is not the key.
    const stored = (await db.owner.query("SELECT key_hash FROM app.api_keys WHERE organisation_id = $1", [shop.id])).rows as { key_hash: string }[];
    expect(stored).toEqual([{ key_hash: sha256(presented) }]);
    const idempotent = await db.owner.query("SELECT response::text AS response FROM app.idempotency_keys WHERE response::text LIKE $1", [`%${presented}%`]);
    expect(idempotent.rows).toEqual([]);

    const listed = value(await listKeys(context(), { userId: shop.owner }, shop.id)).keys;
    expect(listed.map((k) => k.id)).toEqual([made.view.id]);
    expect(JSON.stringify(listed)).not.toContain(presented.slice(9, -4));

    // Found by the key, and its use noted, at most once a minute.
    expect(await keyCaller(context(), presented)).toEqual({
      keyId: made.view.id,
      organisationId: shop.id,
      madeBy: shop.owner,
      scopes: ["deals.read", "links.write"],
    });
    expect(value(await listKeys(context(), { userId: shop.owner }, shop.id)).keys[0]?.lastUsedAt).toBe(START);
    clock.now = START + 30_000;
    await keyCaller(context(), presented);
    expect(value(await listKeys(context(), { userId: shop.owner }, shop.id)).keys[0]?.lastUsedAt).toBe(START);
    clock.now = START;
    // Anything else: nobody.
    for (const other of ["", "esk_test_short", `${presented.slice(0, -1)}x`, presented.replace("esk_test_", "esk_live_"), presented.slice(9)])
      expect(await keyCaller(context(), other), other).toBeNull();
  });

  it("are made, seen and revoked by owners, admins and developers, with no scope their role does not allow", async () => {
    const shop = await business("Roles Shop PLC");
    const developer = await join(shop.id, shop.owner, "developer");
    const finance = await join(shop.id, shop.owner, "finance");
    const outsider = person();
    const asked = (scopes: string[]) => ({ idempotencyKey: key(), organisationId: shop.id, name: "Integration", scopes });

    // A developer reads deals and manages webhooks, but does not act in deals: a key of theirs cannot either.
    value(await makeKey(context(), { userId: developer }, asked(["deals.read", "webhooks.manage"])));
    expect(failure(await makeKey(context(), { userId: developer }, asked(["deals.write"])))).toEqual({ code: "FORBIDDEN" });
    expect(failure(await makeKey(context(), { userId: finance }, asked(["statements.read"])))).toEqual({ code: "FORBIDDEN" });
    expect(failure(await makeKey(context(), { userId: outsider }, asked(["deals.read"])))).toEqual({ code: "NOT_FOUND" });
    for (const scopes of [[], ["deals.delete"], ["DEALS.READ"]])
      expect(failure(await makeKey(context(), { userId: shop.owner }, asked(scopes)))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await makeKey(context(), { userId: shop.owner }, { ...asked(["deals.read"]), name: "   " }))).toEqual({ code: "INVALID_REQUEST" });
    expect(mayGiveScopes("viewer", ["deals.read"])).toBe(true);
    expect(mayGiveScopes("admin", ["deals.write", "links.write", "statements.read", "webhooks.manage"])).toBe(true);

    expect(failure(await listKeys(context(), { userId: finance }, shop.id))).toEqual({ code: "FORBIDDEN" });
    expect(failure(await listKeys(context(), { userId: outsider }, shop.id))).toEqual({ code: "NOT_FOUND" });
  });

  it("stop working when revoked, for good, and the organisation's record says who made and revoked them", async () => {
    const shop = await business("Revoked Shop PLC");
    const made = value(
      await makeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, name: "Old", scopes: ["deals.read"] }),
    ).response;
    clock.now = START + HOUR;
    const revoked = value(await revokeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, keyId: made.view.id })).response;
    clock.now = START;
    expect(revoked.revokedAt).toBe(START + HOUR);
    expect(await keyCaller(context(), made.key as string)).toBeNull();
    // Revoked again: nothing changes.
    expect(
      value(await revokeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, keyId: made.view.id })).response.revokedAt,
    ).toBe(START + HOUR);
    // Never brought back, even by the database's owner.
    expect(await sqlStateOf(db.owner.query("UPDATE app.api_keys SET revoked_at = NULL, revoked_by = NULL WHERE id = $1", [made.view.id]))).toBe("23514");

    const events = (
      await db.owner.query("SELECT event, by_id, key_id FROM app.organisation_events WHERE organisation_id = $1 AND key_id IS NOT NULL ORDER BY at, id", [
        shop.id,
      ])
    ).rows;
    expect(events).toEqual([
      { event: "key_made", by_id: shop.owner, key_id: made.view.id },
      { event: "key_revoked", by_id: shop.owner, key_id: made.view.id },
    ]);
    // Another organisation's key, or none: not there.
    const other = await business("Other Keys PLC");
    expect(failure(await revokeKey(context(), { userId: other.owner }, { idempotencyKey: key(), organisationId: other.id, keyId: made.view.id }))).toEqual({
      code: "NOT_FOUND",
    });
  });

  it("are the organisation's alone: another organisation's transaction neither sees nor adds one", async () => {
    const a = await business("Key A PLC");
    const b = await business("Key B PLC");
    value(await makeKey(context(), { userId: a.owner }, { idempotencyKey: key(), organisationId: a.id, name: "A's", scopes: ["deals.read"] }));
    const seen = value(await transactFor(db.app, b.id, async (tx) => ok((await tx.query("SELECT id FROM app.api_keys")).rows.length)));
    expect(seen).toBe(0);
    const add = transactFor(db.app, b.id, async (tx) =>
      ok(
        await tx.query(
          `INSERT INTO app.api_keys (organisation_id, mode, name, key_hash, last_four, scopes, made_by, made_at)
           VALUES ($1, 'test', 'x', $2, 'abcd', ARRAY['deals.read'], 'x', now())`,
          [a.id, "0".repeat(64)],
        ),
      ),
    );
    expect(await sqlStateOf(add)).toBe("42501");
  });

  it("stop with their maker: one who leaves takes their keys with them, revoked (review of #141)", async () => {
    const shop = await business("Leaving Shop PLC");
    const developer = await join(shop.id, shop.owner, "developer");
    const made = value(
      await makeKey(context(), { userId: developer }, { idempotencyKey: key(), organisationId: shop.id, name: "Dev", scopes: ["deals.read"] }),
    ).response;
    value(await removeMember(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, memberId: developer }));
    // Still listed, with its maker, and revoked; the record says by whom.
    const listed = value(await listKeys(context(), { userId: shop.owner }, shop.id)).keys;
    expect(listed.map((k) => [k.id, k.madeBy, k.revokedAt])).toEqual([[made.view.id, developer, START]]);
    expect(await keyCaller(context(), made.key as string)).toBeNull();
    const revoked = (await db.owner.query("SELECT by_id FROM app.organisation_events WHERE key_id = $1 AND event = 'key_revoked'", [made.view.id])).rows;
    expect(revoked).toEqual([{ by_id: shop.owner }]);
  });

  it("do nothing once revoked, even in a request that came in before (review of #141)", async () => {
    const shop = await business("Late Shop PLC");
    const made = value(
      await makeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, name: "Late", scopes: ["links.read"] }),
    ).response;
    const asKey = { userId: shop.owner, apiKey: { id: made.view.id, organisationId: shop.id } };
    expect(value(await listLinks(context(), asKey, shop.id)).links).toEqual([]);
    value(await revokeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, keyId: made.view.id }));
    expect(failure(await listLinks(context(), asKey, shop.id))).toEqual({ code: "FORBIDDEN" });
  });
});

describe("an organisation's keys, a page at a time (R4 step 3)", () => {
  it("come fifty at a time, newest first", async () => {
    const shop = await business("Many Keys PLC");
    for (let n = 0; n <= LINKS_PAGE; n += 1) {
      clock.now = START + n * 1_000;
      value(await makeKey(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, name: `Key ${n}`, scopes: ["deals.read"] }));
    }
    clock.now = START;
    const first = value(await listKeys(context(), { userId: shop.owner }, shop.id));
    expect([first.keys.length, first.keys[0]?.name]).toEqual([LINKS_PAGE, `Key ${LINKS_PAGE}`]);
    const second = value(await listKeys(context(), { userId: shop.owner }, shop.id, { after: first.next as string }));
    expect([second.keys.map((k) => k.name), second.next]).toEqual([["Key 0"], null]);
    expect(failure(await listKeys(context(), { userId: shop.owner }, shop.id, { after: "x" }))).toEqual({ code: "INVALID_REQUEST" });
  });
});
