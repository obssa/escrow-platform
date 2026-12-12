import { ok } from "@escrow/domain";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import { acceptInvite, createOrganisation, inviteMember } from "./org-flow.js";
import { addEndpoint, disableEndpoint, getEndpoint, listEndpoints, openSecret, rotateSecret, sealSecret, WEBHOOK_LIMITS } from "./webhooks.js";

/** An organisation's webhook endpoints (R4 step 4; docs/adr/0007-developer-platform.md, section 3). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, names } = kit;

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

const SECRET = /^whsec_[A-Za-z0-9+/]{43}=$/;

describe("a webhook endpoint", () => {
  it("is registered with its events and a secret shown once, kept only sealed", async () => {
    const shop = await business("Hooks Shop PLC");
    const asked = {
      idempotencyKey: key(),
      organisationId: shop.id,
      url: "https://hooks.example.com/escrow",
      events: ["deal.funded", "deal.funded", "payout.paid"],
    };
    const made = value(await addEndpoint(context(), { userId: shop.owner }, asked)).response;
    expect(made.secret).toMatch(SECRET);
    expect(made.endpoint).toMatchObject({
      url: asked.url,
      events: ["deal.funded", "payout.paid"],
      madeBy: shop.owner,
      disabledAt: null,
      secretRotatedAt: null,
    });
    // Sent again: the same endpoint, its secret not shown again.
    const again = value(await addEndpoint(context(), { userId: shop.owner }, asked));
    expect([again.replayed, again.response.secret, again.response.endpoint.id]).toEqual([true, null, made.endpoint.id]);

    // Never in the clear, in the endpoint or the record of the request; the sealed one opens only for its own endpoint.
    const stored = (await db.owner.query("SELECT secret_sealed FROM app.webhook_endpoints WHERE id = $1", [made.endpoint.id])).rows[0] as {
      secret_sealed: string;
    };
    expect(stored.secret_sealed).not.toContain((made.secret as string).slice(6, 30));
    expect(openSecret("w".repeat(32), made.endpoint.id, stored.secret_sealed)).toBe(made.secret);
    expect(() => openSecret("w".repeat(32), "0193a8f0-0000-7000-8000-0000000000aa", stored.secret_sealed)).toThrow();
    expect(() => openSecret("x".repeat(32), made.endpoint.id, stored.secret_sealed)).toThrow();
    const recorded = await db.owner.query("SELECT 1 FROM app.idempotency_keys WHERE response::text LIKE $1", [`%${(made.secret as string).slice(6, 30)}%`]);
    expect(recorded.rows).toEqual([]);
    // Each sealing is different, even of the same secret.
    expect(sealSecret("w".repeat(32), made.endpoint.id, "whsec_x")).not.toBe(sealSecret("w".repeat(32), made.endpoint.id, "whsec_x"));

    expect(value(await listEndpoints(context(), { userId: shop.owner }, shop.id)).endpoints.map((e) => e.id)).toEqual([made.endpoint.id]);
    expect(JSON.stringify(value(await listEndpoints(context(), { userId: shop.owner }, shop.id)))).not.toContain("whsec_");
  });

  it("is only an https name that leads to the public internet, now", async () => {
    const shop = await business("Careful Hooks PLC");
    const add = (url: string) =>
      addEndpoint(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, url, events: ["deal.funded"] });
    names.set("inside.example.com", ["10.0.0.5"]);
    names.set("metadata.example.com", ["93.184.215.14", "169.254.169.254"]);
    names.set("nowhere.example.com", []);
    for (const [url, reason] of [
      ["http://hooks.example.com/x", "NOT_HTTPS"],
      ["https://10.0.0.5/x", "NOT_A_NAME"],
      ["https://hooks.example.com:8443/x", "NOT_ALLOWED"],
      ["https://inside.example.com/x", "NOT_PUBLIC"],
      ["https://metadata.example.com/x", "NOT_PUBLIC"],
      ["https://nowhere.example.com/x", "NOT_PUBLIC"],
    ] as const)
      expect(failure(await add(url)), url).toEqual({ code: "WEBHOOK_ADDRESS_REFUSED", reason });
    for (const events of [[], ["deal.anything"], ["Deal.Funded"]])
      expect(
        failure(
          await addEndpoint(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, url: "https://hooks.example.com/x", events }),
        ),
      ).toEqual({
        code: "INVALID_REQUEST",
      });
    // Without the key that seals secrets, none is registered.
    expect(
      failure(
        await addEndpoint(
          context({ webhooks: { ...context().webhooks, secretsKey: null, resolve: () => Promise.resolve(["93.184.215.14"]) } }),
          { userId: shop.owner },
          {
            idempotencyKey: key(),
            organisationId: shop.id,
            url: "https://hooks.example.com/x",
            events: ["deal.funded"],
          },
        ),
      ),
    ).toEqual({ code: "WEBHOOKS_UNAVAILABLE" });
  });

  it("is managed by owners, admins and developers, up to a limit, and switched off for good", async () => {
    const shop = await business("Managed Hooks PLC");
    const developer = await join(shop.id, shop.owner, "developer");
    const finance = await join(shop.id, shop.owner, "finance");
    const add = (by: string) =>
      addEndpoint(
        context(),
        { userId: by },
        { idempotencyKey: key(), organisationId: shop.id, url: "https://hooks.example.com/escrow", events: ["deal.funded"] },
      );
    const first = value(await add(developer)).response.endpoint;
    expect(failure(await add(finance))).toEqual({ code: "FORBIDDEN" });
    expect(failure(await add(person()))).toEqual({ code: "NOT_FOUND" });
    for (let n = 1; n < WEBHOOK_LIMITS.perOrganisation; n += 1) value(await add(shop.owner));
    expect(failure(await add(shop.owner))).toEqual({ code: "WEBHOOK_LIMIT" });

    const off = value(
      await disableEndpoint(context(), { userId: developer }, { idempotencyKey: key(), organisationId: shop.id, endpointId: first.id }),
    ).response;
    expect([off.disabledAt, off.disabledReason]).toEqual([START, "by_member"]);
    // Off for good: one more may be registered, and the one switched off is never switched back on, even by the owner.
    value(await add(shop.owner));
    expect(await sqlStateOf(db.owner.query("UPDATE app.webhook_endpoints SET disabled_at = NULL, disabled_reason = NULL WHERE id = $1", [first.id]))).toBe(
      "23514",
    );
    expect(failure(await rotateSecret(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, endpointId: first.id }))).toEqual({
      code: "NOT_FOUND",
    });
    const events = (await db.owner.query("SELECT event, by_id FROM app.organisation_events WHERE webhook_id = $1 ORDER BY at, id", [first.id])).rows;
    expect(events).toEqual([
      { event: "webhook_added", by_id: developer },
      { event: "webhook_disabled", by_id: developer },
    ]);
  });

  it("gets a new secret, shown once, while the one before keeps signing for a day", async () => {
    const shop = await business("Rotating Hooks PLC");
    const made = value(
      await addEndpoint(
        context(),
        { userId: shop.owner },
        { idempotencyKey: key(), organisationId: shop.id, url: "https://hooks.example.com/r", events: ["deal.funded"] },
      ),
    ).response;
    clock.now = START + HOUR;
    const rotated = value(
      await rotateSecret(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, endpointId: made.endpoint.id }),
    ).response;
    clock.now = START;
    expect(rotated.secret).toMatch(SECRET);
    expect(rotated.secret).not.toBe(made.secret);
    expect(rotated.endpoint.secretRotatedAt).toBe(START + HOUR);
    const row = (
      await db.owner.query(
        "SELECT secret_sealed, previous_sealed, (extract(epoch FROM previous_until) * 1000)::bigint::text AS until FROM app.webhook_endpoints WHERE id = $1",
        [made.endpoint.id],
      )
    ).rows[0] as { secret_sealed: string; previous_sealed: string; until: string };
    expect(openSecret("w".repeat(32), made.endpoint.id, row.secret_sealed)).toBe(rotated.secret);
    expect(openSecret("w".repeat(32), made.endpoint.id, row.previous_sealed)).toBe(made.secret);
    expect(Number(row.until)).toBe(START + HOUR + WEBHOOK_LIMITS.previousSecretHours * HOUR);
  });

  it("refuses what it cannot read, and a name that cannot be looked up as it refuses one inside a network", async () => {
    const shop = await business("Strict Hooks PLC");
    const me = { userId: shop.owner };
    const asked = { idempotencyKey: key(), organisationId: shop.id, url: "https://hooks.example.com/s", events: ["deal.funded"] };
    expect(failure(await addEndpoint(context(), me, { ...asked, idempotencyKey: "" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await addEndpoint(context(), me, { ...asked, organisationId: "nope" }))).toEqual({ code: "NOT_FOUND" });
    const failing = context({ webhooks: { ...context().webhooks, secretsKey: "w".repeat(32), resolve: () => Promise.reject(new Error("no answer")) } });
    // The same answer as for a name that leads to a private address, so names inside a network cannot be found out (S6).
    expect(failure(await addEndpoint(failing, me, asked))).toEqual({ code: "WEBHOOK_ADDRESS_REFUSED", reason: "NOT_PUBLIC" });
    const nothing = context({ webhooks: { ...context().webhooks, secretsKey: "w".repeat(32), resolve: () => Promise.resolve([]) } });
    expect(failure(await addEndpoint(nothing, me, asked))).toEqual({ code: "WEBHOOK_ADDRESS_REFUSED", reason: "NOT_PUBLIC" });
    const inside = context({ webhooks: { ...context().webhooks, secretsKey: "w".repeat(32), resolve: () => Promise.resolve(["10.1.2.3"]) } });
    expect(failure(await addEndpoint(inside, me, asked))).toEqual({ code: "WEBHOOK_ADDRESS_REFUSED", reason: "NOT_PUBLIC" });
    const made = value(await addEndpoint(context(), me, asked)).response.endpoint;

    const target = { idempotencyKey: key(), organisationId: shop.id, endpointId: made.id };
    for (const bad of [
      { ...target, idempotencyKey: "" },
      { ...target, organisationId: "nope" },
      { ...target, endpointId: "nope" },
    ]) {
      expect(failure(await rotateSecret(context(), me, bad))).toMatchObject({ code: expect.stringMatching(/^(IDEMPOTENCY_KEY_INVALID|NOT_FOUND)$/) });
      expect(failure(await disableEndpoint(context(), me, bad))).toMatchObject({ code: expect.stringMatching(/^(IDEMPOTENCY_KEY_INVALID|NOT_FOUND)$/) });
    }
    const unsealed = context({ webhooks: { ...context().webhooks, secretsKey: null, resolve: () => Promise.resolve(["93.184.215.14"]) } });
    expect(failure(await rotateSecret(unsealed, me, target))).toEqual({ code: "WEBHOOKS_UNAVAILABLE" });
    expect(failure(await rotateSecret(context(), { userId: person() }, { ...target, idempotencyKey: key() }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await disableEndpoint(context(), { userId: person() }, { ...target, idempotencyKey: key() }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await disableEndpoint(context(), me, { ...target, idempotencyKey: key(), endpointId: "0193a8f0-0000-7000-8000-0000000000aa" }))).toEqual({
      code: "NOT_FOUND",
    });
    // Switched off twice: the same, once.
    value(await disableEndpoint(context(), me, { ...target, idempotencyKey: key() }));
    expect(value(await disableEndpoint(context(), me, { ...target, idempotencyKey: key() })).response.disabledReason).toBe("by_member");

    for (const after of ["x", ""]) expect(failure(await listEndpoints(context(), me, shop.id, { after }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await listEndpoints(context(), me, "nope"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listEndpoints(context(), { userId: person() }, shop.id))).toEqual({ code: "NOT_FOUND" });
    expect(() => openSecret("w".repeat(32), made.id, "plain")).toThrow(/not a sealed/);
  });

  it("comes fifty at a time", async () => {
    const shop = await business("Paged Hooks PLC");
    const me = { userId: shop.owner };
    for (let n = 0; n < 3; n += 1)
      value(
        await addEndpoint(context(), me, { idempotencyKey: key(), organisationId: shop.id, url: `https://hooks.example.com/${n}`, events: ["deal.funded"] }),
      );
    const page = value(await listEndpoints(context(), me, shop.id));
    expect([page.endpoints.length, page.next]).toEqual([3, null]);
    const last = page.endpoints.at(-1);
    const after = value(await listEndpoints(context(), me, shop.id, { after: `${last?.madeAt}.${last?.id}` }));
    expect(after.endpoints).toEqual([]);
  });

  it("is read one at a time by its id, for those who manage them, never with its secret", async () => {
    const shop = await business("One Hook PLC");
    const made = value(
      await addEndpoint(
        context(),
        { userId: shop.owner },
        { idempotencyKey: key(), organisationId: shop.id, url: "https://hooks.example.com/one", events: ["deal.funded"] },
      ),
    ).response;
    const seen = value(await getEndpoint(context(), { userId: shop.owner }, shop.id, made.endpoint.id));
    expect(seen).toEqual(made.endpoint);
    expect(JSON.stringify(seen)).not.toContain("whsec_");
    const other = await business("Other One Hook PLC");
    expect(failure(await getEndpoint(context(), { userId: other.owner }, other.id, made.endpoint.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await getEndpoint(context(), { userId: other.owner }, shop.id, made.endpoint.id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await getEndpoint(context(), { userId: shop.owner }, shop.id, "nope"))).toEqual({ code: "NOT_FOUND" });
  });

  it("is the organisation's alone", async () => {
    const a = await business("Hooks A PLC");
    const b = await business("Hooks B PLC");
    const made = value(
      await addEndpoint(
        context(),
        { userId: a.owner },
        { idempotencyKey: key(), organisationId: a.id, url: "https://hooks.example.com/a", events: ["deal.funded"] },
      ),
    ).response;
    expect(value(await transactFor(db.app, b.id, async (tx) => ok((await tx.query("SELECT id FROM app.webhook_endpoints")).rows.length)))).toBe(0);
    const theirs = { idempotencyKey: key(), organisationId: b.id, endpointId: made.endpoint.id };
    expect(failure(await disableEndpoint(context(), { userId: b.owner }, theirs))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await rotateSecret(context(), { userId: b.owner }, { ...theirs, idempotencyKey: key() }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listEndpoints(context(), { userId: b.owner }, a.id))).toEqual({ code: "NOT_FOUND" });
  });
});
