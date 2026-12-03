import { KEY_POINTS, ok, PLACEHOLDER_RULE_SET } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, DAY, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { type Actor, getAgreementRecord, getDeal, requestTermsChange } from "../deals/agreement-flow.js";
import { cancelDeal } from "../deals/cancel-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { buyFromLink } from "../deals/link-deal-flow.js";
import type { LinkTerms } from "../deals/terms.js";
import { transact, transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import { acceptInvite, createOrganisation, inviteMember } from "./org-flow.js";
import { changeLinkTerms, createLink, disableLink, getLink, LINKS_PAGE, listLinks, publicLink } from "./payment-links.js";

/** Payment links (R3 step 4; docs/adr/0006-organisations-and-payment-links.md, section 3). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

async function business(name = "Sample Trading PLC") {
  const owner = person();
  const { id } = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  levels.set(id, "L2");
  destinations.set(id, { kind: "bank", institution: "cbe", accountNumber: "20001", accountName: name });
  return { owner, id };
}

async function join(organisationId: string, by: string, role: string, who: string = person()): Promise<string> {
  const { invite } = value(await inviteMember(context(), { userId: by }, { idempotencyKey: key(), organisationId, role })).response;
  if (invite === null) throw new Error("no invitation was shown");
  value(await acceptInvite(context(), { userId: who }, { idempotencyKey: key(), invite }));
  return who;
}

const linkTerms = (change: Partial<LinkTerms> = {}): LinkTerms => {
  const { delivery: _delivery, ...rest } = terms();
  return { ...rest, delivery: { method: "shipped", hours: 72 }, ...change };
};

async function link(organisationId: string, by: string, options: { maxDeals?: number; endsAt?: number; terms?: LinkTerms } = {}) {
  return value(await createLink(context(), { userId: by }, { idempotencyKey: key(), organisationId, terms: options.terms ?? linkTerms(), ...options }))
    .response;
}

/** A buyer reads the link's page, confirms every key point and buys, as the checkout does. */
async function buy(code: string, buyer: string = person(), change: { version?: number; confirmed?: readonly string[]; amount?: string } = {}) {
  const shown = value(await publicLink(context(), code));
  return buyFromLink(
    context(),
    { userId: buyer },
    {
      idempotencyKey: key(),
      code,
      version: change.version ?? shown.version,
      confirmed: change.confirmed ?? KEY_POINTS,
      buyerPays: { amount: change.amount ?? shown.quote.buyerPays.amount, currency: "ETB" },
    },
  );
}

describe("a payment link", () => {
  it("is the organisation's acceptance once; a buyer's deal from it is agreed at once and goes to payment", async () => {
    const { owner, id } = await business("Abebe Electronics PLC");
    const made = await link(id, owner);
    expect(made).toMatchObject({ version: 1, dealsMade: 0, disabled: false, maxDeals: null, endsAt: null });
    expect(made.code).toMatch(/^[2-9a-hjkmnp-z]{10}$/);

    // Anyone with the code sees the seller's name, the terms and the cost, and nothing about who made it.
    const shown = value(await publicLink(context(), made.code));
    expect(shown).toMatchObject({ code: made.code, seller: { name: "Abebe Electronics PLC" }, version: 1, unavailable: null, fingerprint: made.fingerprint });
    expect(Object.keys(shown).sort()).toEqual(["code", "endsAt", "fingerprint", "quote", "seller", "terms", "unavailable", "version"]);
    expect(shown.terms).toMatchObject({ delivery: { method: "shipped", hours: 72 } });

    const buyer = person();
    const keyUsed = key();
    const request = {
      idempotencyKey: keyUsed,
      code: made.code,
      version: 1,
      confirmed: [...KEY_POINTS].reverse(),
      buyerPays: { amount: shown.quote.buyerPays.amount, currency: "ETB" },
    };
    const bought = value(await buyFromLink(context(), { userId: buyer }, request));
    const deal = bought.response;
    expect(deal).toMatchObject({ state: "AGREED", yourSide: "buyer", buyerId: buyer, sellerId: id, agreement: { agreed: true } });
    expect(deal.holding?.amount).toEqual(shown.quote.buyerPays);
    expect(deal.terms.document).toMatchObject({ delivery: { method: "shipped", deadline: START + 72 * HOUR } });

    // A repeat is the same deal; it makes no second one.
    const again = value(await buyFromLink(context(), { userId: buyer }, request));
    expect(again).toMatchObject({ replayed: true, response: { id: deal.id } });

    const row = (await db.owner.query("SELECT organisation_id, payment_link_id, payment_link_version FROM app.deals WHERE id = $1", [deal.id])).rows[0];
    expect(row).toEqual({ organisation_id: id, payment_link_id: made.id, payment_link_version: 1 });
    const evidence = await db.owner.query("SELECT side, user_id, action, point, organisation_id FROM app.agreement_evidence WHERE deal_id = $1 ORDER BY id", [
      deal.id,
    ]);
    expect(evidence.rows[0]).toEqual({ side: "seller", user_id: owner, action: "accepted_link", point: null, organisation_id: id });
    expect(evidence.rows.slice(1).map((r) => [r.side, r.user_id, r.action, r.organisation_id])).toEqual([
      ...KEY_POINTS.map(() => ["buyer", buyer, "confirmed_point", null]),
      ["buyer", buyer, "accepted", null],
    ]);
    expect(value(await listLinks(context(), { userId: owner }, id)).links[0]).toMatchObject({ id: made.id, dealsMade: 1 });

    // The buyer, as themselves, sees their deal and pays it.
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).state).toBe("AGREED");
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    sim.takeDueCallbacks();
  });

  it("makes the deal only from what the buyer read and confirmed", async () => {
    const { owner, id } = await business();
    const admin = await join(id, owner, "admin");
    const { code } = await link(id, owner);
    const buyer = person();
    expect(failure(await buy(code, buyer, { version: 2 }))).toEqual({ code: "TERMS_CHANGED", version: 1 });
    expect(failure(await buy(code, buyer, { confirmed: KEY_POINTS.slice(1) }))).toEqual({ code: "POINTS_NOT_CONFIRMED", missing: [KEY_POINTS[0]] });
    expect(failure(await buy(code, buyer, { confirmed: [...KEY_POINTS, "colour"] }))).toEqual({ code: "UNKNOWN_KEY_POINT" });
    expect(failure(await buy(code, buyer, { amount: "1" }))).toEqual({ code: "QUOTE_CHANGED" });
    // Its own members, and the organisation itself, cannot buy from it.
    expect(failure(await buy(code, admin))).toEqual({ code: "SAME_PARTY" });
    const forIt: Actor = { userId: owner, organisation: { id, permission: "deals.act" } };
    const shown = value(await publicLink(context(), code));
    expect(
      failure(await buyFromLink(context(), forIt, { idempotencyKey: key(), code, version: 1, confirmed: KEY_POINTS, buyerPays: shown.quote.buyerPays })),
    ).toEqual({ code: "ORGANISATION_SELLS_ONLY" });
    // A code that is not a link's tells nothing.
    expect(failure(await publicLink(context(), "abcdefghjk"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await publicLink(context(), "ABC"))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(
        await buyFromLink(
          context(),
          { userId: buyer },
          { idempotencyKey: key(), code: "abcdefghjk", version: 1, confirmed: KEY_POINTS, buyerPays: shown.quote.buyerPays },
        ),
      ),
    ).toEqual({ code: "NOT_FOUND" });
    // Nothing was made by any of these.
    expect(value(await listLinks(context(), { userId: owner }, id)).links[0]?.dealsMade).toBe(0);
  });

  it("changes by new versions: a deal keeps the version it was made from", async () => {
    const { owner, id } = await business();
    const made = await link(id, owner);
    const first = value(await buy(made.code)).response;

    const dearer = linkTerms({ price: { amount: "150000", currency: "ETB" } });
    const changed = value(
      await changeLinkTerms(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, linkId: made.id, terms: dearer }),
    ).response;
    expect(changed).toMatchObject({ id: made.id, code: made.code, version: 2 });
    // The same terms again make no new version.
    const same = value(
      await changeLinkTerms(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, linkId: made.id, terms: dearer }),
    ).response;
    expect(same.version).toBe(2);

    // A buyer who read version 1 is sent back to read version 2.
    expect(failure(await buy(made.code, person(), { version: 1 }))).toEqual({ code: "TERMS_CHANGED", version: 2 });
    const second = value(await buy(made.code)).response;
    expect(second.terms.quote.price.amount).toBe("150000");
    const versions = await db.owner.query("SELECT id, payment_link_version FROM app.deals WHERE payment_link_id = $1 ORDER BY created_at, id", [made.id]);
    expect(versions.rows).toEqual([
      { id: first.id, payment_link_version: 1 },
      { id: second.id, payment_link_version: 2 },
    ]);
    const kept = await db.owner.query("SELECT version, made_by FROM app.payment_link_versions WHERE link_id = $1 ORDER BY version", [made.id]);
    expect(kept.rows).toEqual([
      { version: 1, made_by: owner },
      { version: 2, made_by: owner },
    ]);
  });

  it("stops new deals when switched off, ended or sold out; deals already made carry on", async () => {
    const { owner, id } = await business();
    const once = await link(id, owner, { maxDeals: 1 });
    const made = value(await buy(once.code)).response;
    expect(failure(await buy(once.code))).toEqual({ code: "LINK_UNAVAILABLE", reason: "sold_out" });
    expect(value(await publicLink(context(), once.code)).unavailable).toBe("sold_out");

    const ending = await link(id, owner, { endsAt: START + DAY });
    clock.now = START + DAY;
    expect(value(await publicLink(context(), ending.code)).unavailable).toBe("ended");
    expect(failure(await buy(ending.code))).toEqual({ code: "LINK_UNAVAILABLE", reason: "ended" });
    clock.now = START;

    const off = await link(id, owner);
    const disabled = value(await disableLink(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, linkId: off.id })).response;
    expect(disabled.disabled).toBe(true);
    expect(value(await publicLink(context(), off.code)).unavailable).toBe("disabled");
    expect(failure(await buy(off.code))).toEqual({ code: "LINK_UNAVAILABLE", reason: "disabled" });
    expect(
      failure(await changeLinkTerms(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, linkId: off.id, terms: linkTerms() })),
    ).toEqual({ code: "LINK_DISABLED" });

    // The deal made before the link sold out is untouched.
    expect(value(await getDeal(context(), { userId: made.buyerId }, made.id)).state).toBe("AGREED");
  });

  it("gives a place back when a deal from it ends unpaid, and lets each buyer hold one unpaid deal at a time (review of #118)", async () => {
    const { owner, id } = await business();
    const once = await link(id, owner, { maxDeals: 1 });
    const buyer = person();
    const first = value(await buy(once.code, buyer)).response;
    // The same buyer again is sent to the deal they have not paid; anyone else finds it sold out.
    expect(failure(await buy(once.code, buyer))).toEqual({ code: "UNPAID_DEAL_OPEN", dealId: first.id });
    expect(failure(await buy(once.code))).toEqual({ code: "LINK_UNAVAILABLE", reason: "sold_out" });

    // Cancelled before paying: its place comes back.
    value(await cancelDeal(context(), { userId: buyer }, { idempotencyKey: key(), dealId: first.id }));
    expect(value(await publicLink(context(), once.code)).unavailable).toBeNull();
    const second = value(await buy(once.code)).response;
    expect(value(await publicLink(context(), once.code)).unavailable).toBe("sold_out");
    // Expired unpaid: the same.
    await db.owner.query("UPDATE app.deals SET state = 'EXPIRED' WHERE id = $1", [second.id]);
    expect(value(await publicLink(context(), once.code)).unavailable).toBeNull();
    value(await buy(once.code, buyer));
    // How many it ever made is kept apart from its places, and both are shown to the organisation (review of #122).
    expect(value(await listLinks(context(), { userId: owner }, id)).links[0]).toMatchObject({ maxDeals: 1, dealsMade: 3, placesTaken: 1 });
  });

  it("pauses when today's rules would give the organisation less than it accepted, until it confirms again (review of #118)", async () => {
    const { owner, id } = await business();
    const sellerPays = linkTerms({ feePayer: "seller" });
    const made = await link(id, owner, { terms: sellerPays });
    // The VAT on the fee doubles: the organisation would receive less than it accepted.
    const dearer = context({ ruleSets: [{ ...PLACEHOLDER_RULE_SET, fees: { ...PLACEHOLDER_RULE_SET.fees, vatBasisPoints: 3_000n } }] });
    const shown = value(await publicLink(dearer, made.code));
    expect(shown.unavailable).toBe("paused");
    // The organisation sees it paused too (review of #122).
    expect(value(await listLinks(dearer, { userId: owner }, id)).links[0]).toMatchObject({ id: made.id, paused: true });
    expect(value(await listLinks(context(), { userId: owner }, id)).links[0]).toMatchObject({ id: made.id, paused: false });
    const buying = (ctx: typeof dearer, version: number, buyerPays: { readonly amount: string; readonly currency: string }) =>
      buyFromLink(ctx, { userId: person() }, { idempotencyKey: key(), code: made.code, version, confirmed: KEY_POINTS, buyerPays });
    expect(failure(await buying(dearer, 1, shown.quote.buyerPays))).toEqual({ code: "LINK_UNAVAILABLE", reason: "paused" });

    // The same terms again, under today's rules, are its confirmation of the new amount: a new version.
    const confirmed = value(
      await changeLinkTerms(dearer, { userId: owner }, { idempotencyKey: key(), organisationId: id, linkId: made.id, terms: sellerPays }),
    ).response;
    expect(confirmed.version).toBe(2);
    const reread = value(await publicLink(dearer, made.code));
    expect(reread.unavailable).toBeNull();
    expect(value(await listLinks(dearer, { userId: owner }, id)).links[0]).toMatchObject({ version: 2, paused: false });
    expect(value(await buying(dearer, 2, reread.quote.buyerPays)).response.state).toBe("AGREED");
    // Rules that give it more than it accepted need nothing.
    expect(value(await publicLink(context(), made.code)).unavailable).toBeNull();
  });

  it("records the organisation's acceptance as the link version's: who made it, when, of which terms (review of #118)", async () => {
    const { owner, id } = await business();
    const made = await link(id, owner);
    clock.now = START + 5 * HOUR;
    try {
      const deal = value(await buy(made.code)).response;
      const seller = await db.owner.query(
        `SELECT user_id, action, fingerprint, (extract(epoch FROM at) * 1000)::bigint::text AS at FROM app.agreement_evidence WHERE deal_id = $1 AND side = 'seller'`,
        [deal.id],
      );
      expect(seller.rows).toEqual([{ user_id: owner, action: "accepted_link", fingerprint: made.fingerprint, at: String(START) }]);
      // Staff see which link version that fingerprint is of (review of #122).
      expect(value(await getAgreementRecord(context(), deal.id)).link).toEqual({
        linkId: made.id,
        version: 1,
        fingerprint: made.fingerprint,
        madeBy: owner,
        at: START,
      });

      // Its terms are the link's: neither side changes them, which would also take it back to proposed (review of #122).
      const change = (who: Actor) => requestTermsChange(context(), who, { idempotencyKey: key(), dealId: deal.id, terms: terms(), reason: "x" });
      expect(failure(await change({ userId: deal.buyerId }))).toEqual({ code: "LINK_TERMS_FIXED" });
      expect(failure(await change({ userId: owner, organisation: { id, permission: "deals.act" } }))).toEqual({ code: "LINK_TERMS_FIXED" });
    } finally {
      clock.now = START;
    }
  });

  it("gives the last place to one buyer only, however many ask at once", async () => {
    const { owner, id } = await business();
    const { code } = await link(id, owner, { maxDeals: 1 });
    const results = await Promise.all([buy(code), buy(code), buy(code)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.error))).toEqual([
      { code: "LINK_UNAVAILABLE", reason: "sold_out" },
      { code: "LINK_UNAVAILABLE", reason: "sold_out" },
    ]);
  });

  it("is made and changed only by owners and admins; any member reads them; others learn nothing", async () => {
    const { owner, id } = await business();
    const viewer = await join(id, owner, "viewer");
    const finance = await join(id, owner, "finance");
    const made = await link(id, owner);
    for (const who of [viewer, finance]) {
      expect(failure(await createLink(context(), { userId: who }, { idempotencyKey: key(), organisationId: id, terms: linkTerms() }))).toEqual({
        code: "FORBIDDEN",
      });
      expect(failure(await disableLink(context(), { userId: who }, { idempotencyKey: key(), organisationId: id, linkId: made.id }))).toEqual({
        code: "FORBIDDEN",
      });
      expect(value(await listLinks(context(), { userId: who }, id)).links.map((l) => l.id)).toEqual([made.id]);
    }
    const outsider = person();
    expect(failure(await listLinks(context(), { userId: outsider }, id))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await createLink(context(), { userId: outsider }, { idempotencyKey: key(), organisationId: id, terms: linkTerms() }))).toEqual({
      code: "NOT_FOUND",
    });
  });

  it("refuses terms a deal could not have, with codes a client can word", async () => {
    const { owner, id } = await business();
    const made = (change: Partial<LinkTerms>, options: { maxDeals?: number; endsAt?: number } = {}) =>
      createLink(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, terms: linkTerms(change), ...options });
    const late = failure(await made({ delivery: { method: "shipped", hours: 0 } }));
    expect(late).toMatchObject({ code: "INVALID_TERMS", checks: [{ code: "DELIVERY_TIME", min: 1, max: 2160 }] });
    const both = failure(await made({ delivery: { method: "shipped", hours: 9999 }, acceptancePoints: [] }));
    expect(both).toMatchObject({ code: "INVALID_TERMS", checks: [{ code: "DELIVERY_TIME" }, { code: "POINTS_COUNT" }] });
    expect(failure(await made({}, { maxDeals: 0 }))).toEqual({ code: "INVALID_REQUEST" });
    expect(failure(await made({}, { endsAt: START }))).toEqual({ code: "INVALID_REQUEST" });
  });
});

describe("payment links kept apart by row-level security (docs/04, threat 8)", () => {
  it("are seen and changed only by a transaction acting for their organisation", async () => {
    const a = await business("G PLC");
    const b = await business("H PLC");
    const made = await link(a.id, a.owner);
    const count = async (tenant: string | null) => {
      const run = async (tx: Queryable) =>
        ok(Number(((await tx.query("SELECT count(*)::int AS n FROM app.payment_links WHERE id = $1", [made.id])).rows[0] as { n: number }).n));
      return value(await (tenant === null ? transact(db.app, run) : transactFor(db.app, tenant, run)));
    };
    expect(await count(a.id)).toBe(1);
    expect(await count(b.id)).toBe(0);
    // A person's own transaction sees no organisation's links: they fail closed.
    expect(await count(null)).toBe(0);

    // B may not add a version to A's link, nor make a link for A.
    const attempt = (tenant: string, sql: string, values: unknown[]) => sqlStateOf(transactFor(db.app, tenant, async (tx) => ok(await tx.query(sql, values))));
    expect(
      await attempt(
        b.id,
        `INSERT INTO app.payment_link_versions (link_id, version, organisation_id, terms, fingerprint, made_by, made_at)
         VALUES ($1, 9, $2::text::uuid, '{}'::jsonb, repeat('a', 64), 'x', now())`,
        [made.id, a.id],
      ),
    ).toBe("42501");
    expect(
      await attempt(
        b.id,
        `INSERT INTO app.payment_links (organisation_id, mode, code, version, created_by, created_at, updated_at) VALUES ($1::text::uuid, 'test', 'zzzzzzzzzz', 1, 'x', now(), now())`,
        [a.id],
      ),
    ).toBe("42501");
    // Nor, even without row-level security in the way, name its own organisation on A's link (review of #118).
    expect(
      await sqlStateOf(
        db.owner.query(
          `INSERT INTO app.payment_link_versions (link_id, version, organisation_id, terms, fingerprint, made_by, made_at)
           VALUES ($1, 9, $2::text::uuid, '{}'::jsonb, repeat('a', 64), 'x', now())`,
          [made.id, b.id],
        ),
      ),
    ).toBe("23503");
    // A version is never changed, even by its own organisation.
    expect(await attempt(a.id, "UPDATE app.payment_link_versions SET made_by = 'someone' WHERE link_id = $1", [made.id])).toBe("42501");
    // B's update of A's link changes nothing: it does not see it.
    const changed = value(
      await transactFor(db.app, b.id, async (tx) =>
        ok((await tx.query("UPDATE app.payment_links SET disabled_by = 'x', disabled_at = now() WHERE id = $1 RETURNING id", [made.id])).rows.length),
      ),
    );
    expect(changed).toBe(0);
    // A member of B, naming A, is told A does not exist.
    expect(failure(await listLinks(context(), { userId: b.owner }, a.id))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(await changeLinkTerms(context(), { userId: b.owner }, { idempotencyKey: key(), organisationId: b.id, linkId: made.id, terms: linkTerms() })),
    ).toEqual({ code: "NOT_FOUND" });
  });
});

describe("an organisation's links, a page at a time (R4 step 3)", () => {
  it("come fifty at a time, newest first, each page starting where the last ended; one is read by its id", async () => {
    const shop = await business("Many Links PLC");
    const made: string[] = [];
    // All at the same moment: the page's place is the time and the id, so none is skipped or shown twice (review of #143).
    for (let n = 0; n <= LINKS_PAGE; n += 1) made.push((await link(shop.id, shop.owner)).id);
    const first = value(await listLinks(context(), { userId: shop.owner }, shop.id));
    expect(first.links.map((l) => l.id)).toEqual([...made].reverse().slice(0, LINKS_PAGE));
    expect(first.next).not.toBeNull();
    const second = value(await listLinks(context(), { userId: shop.owner }, shop.id, { after: first.next as string }));
    expect([second.links.map((l) => l.id), second.next]).toEqual([[made[0]], null]);
    for (const bad of ["", "x", "1.2", `${START}.not-an-id`])
      expect(failure(await listLinks(context(), { userId: shop.owner }, shop.id, { after: bad }))).toEqual({ code: "INVALID_REQUEST" });

    // One by its id: for any member; another organisation's, or none, is not there.
    const viewer = await join(shop.id, shop.owner, "viewer");
    expect(value(await getLink(context(), { userId: viewer }, shop.id, made[0] as string)).id).toBe(made[0]);
    const other = await business("Few Links PLC");
    expect(failure(await getLink(context(), { userId: other.owner }, other.id, made[0] as string))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await getLink(context(), { userId: other.owner }, shop.id, made[0] as string))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await getLink(context(), { userId: shop.owner }, shop.id, "nope"))).toEqual({ code: "NOT_FOUND" });
  });
});
