import { randomBytes } from "node:crypto";
import { KEY_POINTS, ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, DAY, failure, HOUR, START, terms, value } from "../../test/kit.js";
import { type Actor, acceptTerms, confirmKeyPoint, getDeal, proposeDeal } from "../deals/agreement-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { payeeHeldUntil } from "../deals/payee-hold.js";
import { acceptDelivery, markDelivered, sendPayout } from "../deals/release-flow.js";
import { transact, transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import { acceptInvite, changeRole, createOrganisation, inviteMember, removeMember } from "./org-flow.js";

/** An organisation as the seller in a deal (R3 step 3; docs/adr/0006-organisations-and-payment-links.md, sections 1-2). */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** An organisation, known to the party directory and with a payout account, as a business's would be. */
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

const acting = (userId: string, id: string, permission: "deals.act" | "org.read" = "deals.act"): Actor => ({ userId, organisation: { id, permission } });

async function agreeAs(actor: Actor, dealId: string) {
  const version = value(await getDeal(context(), actor, dealId)).terms.version;
  for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), actor, { idempotencyKey: key(), dealId, point, version }));
  return value(await acceptTerms(context(), actor, { idempotencyKey: key(), dealId, version })).response;
}

/** A deal the organisation sells, proposed by one of its members to a new buyer. */
async function sold(organisationId: string, by: string) {
  const buyer = person();
  const deal = value(
    await proposeDeal(context(), acting(by, organisationId), { idempotencyKey: key(), side: "seller", counterpartyId: buyer, terms: terms() }),
  ).response;
  return { deal, buyer };
}

describe("an organisation as the seller", () => {
  it("is the party: members act for it, each within their role, and the record names who acted", async () => {
    const { owner, id } = await business();
    const admin = await join(id, owner, "admin");
    const viewer = await join(id, owner, "viewer");
    const { deal, buyer } = await sold(id, owner);
    expect(deal.state).toBe("PROPOSED");
    const row = (await db.app.query("SELECT seller_id, buyer_id, organisation_id FROM app.deals WHERE id = $1", [deal.id])).rows[0];
    expect(row).toEqual({ seller_id: id, buyer_id: buyer, organisation_id: id });

    // Any member may read it for the organisation; a viewer may not act; the person alone, not acting for it, is no party.
    expect(value(await getDeal(context(), acting(viewer, id, "org.read"), deal.id)).id).toBe(deal.id);
    expect(failure(await confirmKeyPoint(context(), acting(viewer, id), { idempotencyKey: key(), dealId: deal.id, point: KEY_POINTS[0], version: 1 }))).toEqual(
      {
        code: "FORBIDDEN",
      },
    );
    expect(failure(await getDeal(context(), { userId: admin }, deal.id))).toEqual({ code: "NOT_FOUND" });
    // Someone who is not a member, claiming to act for it, is refused before anything is read.
    expect(failure(await getDeal(context(), acting(person(), id, "org.read"), deal.id))).toEqual({ code: "FORBIDDEN" });

    // The buyer agrees; the deal is agreed. The evidence names each person, and the organisation they acted for.
    const agreedDeal = await agreeAs({ userId: buyer }, deal.id);
    expect(agreedDeal.state).toBe("AGREED");
    const evidence = await db.app.query("SELECT DISTINCT side, user_id, organisation_id FROM app.agreement_evidence WHERE deal_id = $1 ORDER BY side", [
      deal.id,
    ]);
    expect(evidence.rows).toEqual([
      { side: "buyer", user_id: buyer, organisation_id: null },
      { side: "seller", user_id: owner, organisation_id: id },
    ]);

    // The buyer pays; an admin delivers for the organisation; the buyer accepts.
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    sim.takeDueCallbacks();
    value(await markDelivered(context(), acting(admin, id), { idempotencyKey: key(), dealId: deal.id }));
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }));

    // Paid to the organisation, after the wait that follows its making (its first owner is new to its payouts).
    const payoutId = (await db.app.query("SELECT o.id, d.seller_id FROM app.payouts o JOIN app.deals d ON d.id = o.deal_id WHERE o.deal_id = $1", [deal.id]))
      .rows[0] as { id: string; seller_id: string };
    expect(payoutId.seller_id).toBe(id);
    expect(await sendPayout(context(), payoutId.id)).toBe("new_device");
    clock.now = START + 25 * HOUR;
    expect(await sendPayout(context(), payoutId.id)).toBe("submitted");
    clock.now = START;
  });

  it("refuses a member removed a moment ago, replays of their earlier requests included", async () => {
    const { owner, id } = await business();
    const admin = await join(id, owner, "admin");
    const k = key();
    const buyer = person();
    const asked = { idempotencyKey: k, side: "seller" as const, counterpartyId: buyer, terms: terms() };
    value(await proposeDeal(context(), acting(admin, id), asked));
    value(await removeMember(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: admin }));
    expect(failure(await proposeDeal(context(), acting(admin, id), asked))).toEqual({ code: "FORBIDDEN" });
    // Moved to a role that may not act: refused the same way.
    const other = await join(id, owner, "admin");
    value(await changeRole(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, memberId: other, role: "finance" }));
    expect(failure(await proposeDeal(context(), acting(other, id), { ...asked, idempotencyKey: key() }))).toEqual({ code: "FORBIDDEN" });
  });

  it("keeps a person's own keys apart from the ones they use for an organisation", async () => {
    const { owner, id } = await business();
    const buyer = person();
    const k = key();
    const forIt = value(await proposeDeal(context(), acting(owner, id), { idempotencyKey: k, side: "seller", counterpartyId: buyer, terms: terms() }));
    const forThemselves = value(await proposeDeal(context(), { userId: owner }, { idempotencyKey: k, side: "seller", counterpartyId: buyer, terms: terms() }));
    expect(forThemselves.replayed).toBe(false);
    expect(forThemselves.response.id).not.toBe(forIt.response.id);
  });

  it("sells only, never to its own members, and is never named as the other side by a person", async () => {
    const { owner, id } = await business();
    const finance = await join(id, owner, "admin");
    const buyer = person();
    expect(failure(await proposeDeal(context(), acting(owner, id), { idempotencyKey: key(), side: "buyer", counterpartyId: buyer, terms: terms() }))).toEqual({
      code: "ORGANISATION_SELLS_ONLY",
    });
    for (const member of [owner, finance])
      expect(
        failure(await proposeDeal(context(), acting(owner, id), { idempotencyKey: key(), side: "seller", counterpartyId: member, terms: terms() })),
      ).toEqual({ code: "SAME_PARTY" });
    for (const side of ["buyer", "seller"] as const)
      expect(failure(await proposeDeal(context(), { userId: buyer }, { idempotencyKey: key(), side, counterpartyId: id, terms: terms() }))).toEqual({
        code: "COUNTERPARTY_IS_ORGANISATION",
      });
  });

  it("is made in test mode only, until business verification is designed", async () => {
    expect(failure(await createOrganisation(context({ mode: "live" }), { userId: person() }, { idempotencyKey: key(), name: "Live PLC" }))).toEqual({
      code: "ORGANISATIONS_TEST_ONLY",
    });
  });
});

describe("deals kept apart by row-level security (docs/04, threat 8)", () => {
  it("shows a transaction acting for an organisation only its deals; a person's own, and system work, see all", async () => {
    const a = await business("A PLC");
    const b = await business("B PLC");
    const { deal: ofA } = await sold(a.id, a.owner);
    const { deal: ofB } = await sold(b.id, b.owner);
    const personal = value(
      await proposeDeal(context(), { userId: person() }, { idempotencyKey: key(), side: "buyer", counterpartyId: person(), terms: terms() }),
    ).response;
    const seen = async (tenant: string | null) => {
      const read = async (tx: Queryable) =>
        ok(
          ((await tx.query("SELECT id FROM app.deals WHERE id = ANY($1::uuid[])", [[ofA.id, ofB.id, personal.id]])).rows as { id: string }[])
            .map((r) => r.id)
            .sort(),
        );
      return value(tenant === null ? await transact(db.app, read) : await transactFor(db.app, tenant, read));
    };
    expect(await seen(a.id)).toEqual([ofA.id]);
    expect(await seen(b.id)).toEqual([ofB.id]);
    expect(await seen(null)).toEqual([ofA.id, ofB.id, personal.id].sort());
    expect(await seen("*")).toEqual([ofA.id, ofB.id, personal.id].sort());
    // A member of B, acting for B, cannot read A's deal through the flow either.
    expect(failure(await getDeal(context(), acting(b.owner, b.id, "org.read"), ofA.id))).toEqual({ code: "NOT_FOUND" });
  });

  it("lets only a transaction acting for an organisation make its deal, and never changes whose a deal is", async () => {
    const a = await business("C PLC");
    const b = await business("D PLC");
    const { deal } = await sold(a.id, a.owner);
    const copy = `INSERT INTO app.deals (mode, state, buyer_id, seller_id, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement,
                    acceptance_deadline, created_at, updated_at, terms_set_at, organisation_id)
                  SELECT mode, state, buyer_id, $2::text, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement,
                    acceptance_deadline, created_at, updated_at, terms_set_at, $2::text::uuid FROM app.deals WHERE id = $1`;
    const attempt = async (tenant: string | null, sql: string, values: unknown[]) => {
      const run = async (tx: Queryable) => ok(await tx.query(sql, values));
      return sqlStateOf(tenant === null ? transact(db.app, run) : transactFor(db.app, tenant, run));
    };
    // A person's own transaction may not make an organisation's deal; A may not make one for B.
    expect(await attempt(null, copy, [deal.id, a.id])).toBe("42501");
    expect(await attempt(a.id, copy, [deal.id, b.id])).toBe("42501");
    expect(await attempt(null, "UPDATE app.deals SET organisation_id = NULL WHERE id = $1", [deal.id])).toBe("23514");
    expect(await attempt(null, "UPDATE app.deals SET buyer_id = 'someone_else' WHERE id = $1", [deal.id])).toBe("23514");
    // B cannot change A's deal: it does not see it, so nothing is changed.
    const changed = value(
      await transactFor(db.app, b.id, async (tx) =>
        ok((await tx.query("UPDATE app.deals SET updated_at = now() WHERE id = $1 RETURNING id", [deal.id])).rows.length),
      ),
    );
    expect(changed).toBe(0);
  });

  it("counts every deal towards limits, whatever the transaction acts for", async () => {
    const a = await business("E PLC");
    const { deal, buyer } = await sold(a.id, a.owner);
    // Only agreed deals count (security audit, S2): the buyer accepts.
    await kit.agree(deal.id, buyer);
    const other = await business("F PLC");
    const total = async (tenant: string | null) => {
      const read = async (tx: Queryable) =>
        ok(((await tx.query("SELECT app.held_since('test', to_timestamp(0), $1, NULL)::text AS n", [buyer])).rows[0] as { n: string }).n);
      return value(tenant === null ? await transact(db.app, read) : await transactFor(db.app, tenant, read));
    };
    expect(BigInt(await total(null))).toBeGreaterThan(0n);
    expect(await total(other.id)).toBe(await total(null));
  });
});

describe("an organisation's payout wait (docs/04, threat 3)", () => {
  it("holds its payouts after someone who may change where it is paid joins, or trusts a new device", async () => {
    const { owner, id } = await business("G PLC");
    const ctx = context();
    expect((await payeeHeldUntil(ctx, id)).until).toBe(START + DAY);
    // A finance member joining later starts the wait again.
    clock.now = START + 2 * DAY;
    const account = (
      await db.owner.query("INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', $1, now()) RETURNING id::text", [
        `+2519${randomBytes(4).readUInt32BE(0).toString().padStart(8, "0").slice(0, 8)}`,
      ])
    ).rows[0]?.id as string;
    await join(id, owner, "finance", account);
    expect((await payeeHeldUntil(ctx, id)).until).toBe(START + 3 * DAY);
    // Nothing new: the wait stays as it was. A finance member's new device starts it again.
    clock.now = START + 5 * DAY;
    expect((await payeeHeldUntil(ctx, id)).until).toBe(START + 3 * DAY);
    await db.owner.query(
      "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($3 / 1000.0) + interval '30 days', to_timestamp($3 / 1000.0))",
      [account, randomBytes(32).toString("hex"), clock.now],
    );
    expect((await payeeHeldUntil(ctx, id)).until).toBe(START + 6 * DAY);
    clock.now = START;
  });
});

describe("review of #117", () => {
  const newAccount = async (): Promise<string> =>
    (
      await db.owner.query("INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', $1, now()) RETURNING id::text", [
        `+2519${randomBytes(4).readUInt32BE(0).toString().padStart(8, "0").slice(0, 8)}`,
      ])
    ).rows[0]?.id as string;

  it("never lets someone who joined after buying act for the organisation in that deal", async () => {
    const { owner, id } = await business("J PLC");
    const { deal, buyer } = await sold(id, owner);
    await join(id, owner, "admin", buyer);
    const point = KEY_POINTS[0];
    expect(failure(await confirmKeyPoint(context(), acting(buyer, id), { idempotencyKey: key(), dealId: deal.id, point, version: 1 }))).toEqual({
      code: "SAME_PARTY",
    });
    // As themselves, the buyer goes on as before.
    expect(value(await confirmKeyPoint(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, point, version: 1 })).response.yourSide).toBe(
      "buyer",
    );
  });

  it("keeps an organisation a party only as the seller of its own deal, in the database too", async () => {
    const a = await business("K PLC");
    const { deal } = await sold(a.id, a.owner);
    const copy = (buyer: string, seller: string, organisation: string) =>
      `INSERT INTO app.deals (mode, state, buyer_id, seller_id, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement,
                    acceptance_deadline, created_at, updated_at, terms_set_at, organisation_id)
                  SELECT mode, state, ${buyer}, ${seller}, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement,
                    acceptance_deadline, created_at, updated_at, terms_set_at, ${organisation} FROM app.deals WHERE id = $1`;
    const attempt = (tenant: string | null, sql: string, values: unknown[]) => {
      const run = async (tx: Queryable) => ok(await tx.query(sql, values));
      return sqlStateOf(tenant === null ? transact(db.app, run) : transactFor(db.app, tenant, run));
    };
    // A person's own deal naming the organisation as seller, without being its deal; or the organisation as buyer.
    expect(await attempt(null, copy("buyer_id", "$2::text", "NULL"), [deal.id, a.id])).toBe("23514");
    expect(await attempt("*", copy("$2::text", "buyer_id", "NULL"), [deal.id, a.id])).toBe("23514");
  });

  it("sees a finance member's device trusted while an organisation's payout is being sent", async () => {
    const { owner, id } = await business("L PLC");
    const finance = await newAccount();
    await join(id, owner, "finance", finance);
    const { deal, buyer } = await sold(id, owner);
    await agreeAs({ userId: buyer }, deal.id);
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    sim.takeDueCallbacks();
    value(await markDelivered(context(), acting(owner, id), { idempotencyKey: key(), dealId: deal.id }));
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.id])).rows[0]?.id as string;
    clock.now = START + 3 * DAY;
    try {
      // The device is being trusted, its account locked, when the payout is sent: the send waits, then sees it.
      await db.owner.query("BEGIN");
      await db.owner.query("SELECT 1 FROM app.accounts WHERE id = $1 FOR UPDATE", [finance]);
      await db.owner.query(
        "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($3 / 1000.0) + interval '30 days', to_timestamp($3 / 1000.0))",
        [finance, randomBytes(32).toString("hex"), clock.now],
      );
      const sending = sendPayout(context(), payoutId);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await db.owner.query("COMMIT");
      expect(await sending).toBe("new_device");
    } finally {
      clock.now = START;
    }
  });
});
