import { KEY_POINTS } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, DAY, failure, HOUR, START, terms, value } from "../../test/kit.js";
import type { Actor } from "../deals/agreement-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { buyFromLink } from "../deals/link-deal-flow.js";
import { acceptDelivery, markDelivered, sendPayout } from "../deals/release-flow.js";
import type { LinkTerms } from "../deals/terms.js";
import { allMigrations } from "../platform/migrations.js";
import { acceptInvite, createOrganisation, inviteMember } from "./org-flow.js";
import { createLink, publicLink } from "./payment-links.js";
import { exportStatement, listExports, type Movement, periodOf, STATEMENT_ACCOUNTS, STATEMENT_LIMITS, statementOf } from "./statements.js";

/** An organisation's statements and exports (R3 step 7): from the ledger, its own money only, every export recorded. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** A day in Addis Ababa. */
const day = (at: number): string => new Date(at + 3 * HOUR).toISOString().slice(0, 10);
/**
 * A period that holds everything these tests make: deals are made on the test's clock, while the ledger stamps its
 * entries with the database's own time.
 */
const everything = () => ({ from: day(Math.min(START, Date.now()) - DAY), to: day(Math.max(START, Date.now()) + DAY) });

async function business(name: string) {
  const owner = person();
  const { id } = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  levels.set(id, "L2");
  destinations.set(id, { kind: "bank", institution: "cbe", accountNumber: "20001", accountName: name });
  const { delivery: _delivery, ...rest } = terms();
  const linkTerms: LinkTerms = { ...rest, delivery: { method: "shipped", hours: 72 } };
  const made = value(await createLink(context(), { userId: owner }, { idempotencyKey: key(), organisationId: id, terms: linkTerms })).response;
  return { owner, id, code: made.code };
}

async function join(organisationId: string, by: string, role: string): Promise<string> {
  const { invite } = value(await inviteMember(context(), { userId: by }, { idempotencyKey: key(), organisationId, role })).response;
  const who = person();
  value(await acceptInvite(context(), { userId: who }, { idempotencyKey: key(), invite: invite ?? "" }));
  return who;
}

async function buy(code: string) {
  const buyer = person();
  const shown = value(await publicLink(context(), code));
  const deal = value(
    await buyFromLink(
      context(),
      { userId: buyer },
      { idempotencyKey: key(), code, version: shown.version, confirmed: KEY_POINTS, buyerPays: { amount: shown.quote.buyerPays.amount, currency: "ETB" } },
    ),
  ).response;
  return { deal, buyer, quote: shown.quote };
}

async function pay(dealId: string, buyer: string) {
  const payment = value(await startPayment(context(), { userId: buyer }, dealId));
  sim.customerPays(payment.paymentId);
  expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
  sim.takeDueCallbacks();
}

/** Paid, delivered, accepted and sent on to the organisation: held, released, owed to it, then on its way. */
async function sold(shop: { owner: string; id: string; code: string }) {
  const bought = await buy(shop.code);
  await pay(bought.deal.id, bought.buyer);
  const seller: Actor = { userId: shop.owner, organisation: { id: shop.id, permission: "deals.act" } };
  value(await markDelivered(context(), seller, { idempotencyKey: key(), dealId: bought.deal.id }));
  value(await acceptDelivery(context(), { userId: bought.buyer }, { idempotencyKey: key(), dealId: bought.deal.id }));
  const payout = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [bought.deal.id])).rows[0] as { id: string };
  // After the wait that follows an organisation's making (its first owner is new to its payouts).
  clock.now = START + 25 * HOUR;
  expect(await sendPayout(context(), payout.id)).toBe("submitted");
  clock.now = START;
  return bought;
}

const sum = (rows: readonly Movement[], account: string, direction: "debit" | "credit"): string =>
  String(rows.filter((row) => row.account === account && row.direction === direction).reduce((total, row) => total + BigInt(row.amount), 0n));

describe("a period", () => {
  it("is whole days in Addis Ababa, both included, of at most a year", () => {
    expect(periodOf("2026-12-01", "2026-12-01")).toEqual({
      from: "2026-12-01",
      to: "2026-12-01",
      start: Date.UTC(2026, 10, 30, 21),
      end: Date.UTC(2026, 11, 1, 21),
    });
    expect(periodOf("2026-01-01", "2026-12-31")).not.toBeNull();
    expect(periodOf("2028-01-01", "2028-12-31")).not.toBeNull(); // 366 days
    expect(periodOf("2026-01-01", "2027-01-01")).not.toBeNull(); // 366 days
    for (const [from, to] of [
      ["2026-01-01", "2027-01-02"],
      ["2026-12-02", "2026-12-01"],
      ["2026-02-30", "2026-03-01"],
      ["2026-1-01", "2026-01-02"],
      ["", "2026-01-01"],
      ["2026-01-01T00:00", "2026-01-02"],
    ] as const)
      expect(periodOf(from, to), `${from}..${to}`).toBeNull();
  });
});

describe("an organisation's statement", () => {
  it("shows its deals and the ledger's lines on its money, with totals that are the ledger's", async () => {
    const shop = await business("Statement Shop PLC");
    const other = await business("Other Statement PLC");
    const done = await sold(shop);
    const waiting = await buy(shop.code);
    // A buyer who pays the wrong amount: the payment is not used, and is owed back to them. Its lines name the payment,
    // not a holding, so they reach the statement through the deal's payments (review of #133).
    const wrong = await buy(shop.code);
    const payment = value(await startPayment(context(), { userId: wrong.buyer }, wrong.deal.id));
    sim.customerPays(payment.paymentId, { amount: 99_900n, currency: "ETB" });
    expect(await settlePayment(context(), payment.paymentId)).toBe("unmatched");
    await sold(other);

    const period = everything();
    const statement = value(await statementOf(context(), { userId: shop.owner }, shop.id, period));
    const total = (account: string) => statement.totals.find((row) => row.account === account);
    const { buyerPays, sellerReceives } = done.quote;
    expect(statement.deals).toBe(3);
    expect(statement.totals.map((row) => row.account)).toEqual([...STATEMENT_ACCOUNTS]);
    // Held when paid, then released: owed to the shop less the fee and VAT, then on its way.
    expect(total("deal_held")).toEqual({ account: "deal_held", debit: buyerPays.amount, credit: buyerPays.amount });
    expect(total("seller_payable")).toEqual({ account: "seller_payable", debit: sellerReceives.amount, credit: sellerReceives.amount });
    expect(total("payout_in_transit")).toEqual({ account: "payout_in_transit", debit: "0", credit: sellerReceives.amount });
    expect(BigInt(total("fee_revenue")?.credit ?? "") + BigInt(total("vat_payable")?.credit ?? "")).toBe(
      BigInt(buyerPays.amount) - BigInt(sellerReceives.amount),
    );
    expect(total("owed_back")?.credit).toBe("99900");

    // The movements export is every line the totals count, each on the shop's own deal.
    const moved = value(await exportStatement(context(), { userId: shop.owner }, shop.id, { idempotencyKey: key(), kind: "movements", ...period }));
    if (moved.kind !== "movements") throw new Error("not movements");
    expect(moved.rows).toHaveLength(statement.movements);
    expect(new Set(moved.rows.map((row) => row.dealId))).toEqual(new Set([done.deal.id, wrong.deal.id]));
    expect(new Set(moved.rows.filter((row) => row.dealId === done.deal.id).map((row) => row.event))).toEqual(
      new Set(["funding_confirmed", "release_decided", "payout_submitted"]),
    );
    expect(moved.rows.filter((row) => row.dealId === wrong.deal.id && row.event === "unmatched_payment" && row.account === "owed_back")).toEqual([
      expect.objectContaining({ direction: "credit", amount: "99900" }),
    ]);
    for (const row of statement.totals) {
      expect(sum(moved.rows, row.account, "debit"), row.account).toBe(row.debit);
      expect(sum(moved.rows, row.account, "credit"), row.account).toBe(row.credit);
    }
    // What the ledger keeps as each of the shop's balances is what the statement's lines leave.
    const balances = await db.owner.query(
      `SELECT b.account_kind, sum(b.balance)::text AS balance FROM ledger.balances b
        WHERE b.account_subject IN (SELECT h.id::text FROM app.holdings h WHERE h.deal_id = $1 UNION SELECT o.id::text FROM app.payouts o WHERE o.deal_id = $1)
        GROUP BY b.account_kind`,
      [done.deal.id],
    );
    for (const { account_kind, balance } of balances.rows as { account_kind: string; balance: string }[])
      expect(String(BigInt(total(account_kind)?.credit ?? "") - BigInt(total(account_kind)?.debit ?? "")), account_kind).toBe(balance);

    // The deals export: the shop's three deals, oldest first, with what each costs and pays.
    const deals = value(await exportStatement(context(), { userId: shop.owner }, shop.id, { idempotencyKey: key(), kind: "deals", ...period }));
    expect(deals.rows).toEqual([
      expect.objectContaining({
        id: done.deal.id,
        state: expect.stringMatching(/^(ACCEPTED|COMPLETED)$/),
        title: terms().item.title,
        price: done.quote.price.amount,
        buyerPays: buyerPays.amount,
        sellerFee: String(BigInt(done.quote.price.amount) - BigInt(sellerReceives.amount)),
        sellerReceives: sellerReceives.amount,
      }),
      expect.objectContaining({ id: waiting.deal.id, state: "AGREED" }),
      expect.objectContaining({ id: wrong.deal.id, state: "AGREED" }),
    ]);

    // Nothing in a period before any of it.
    const before = value(await statementOf(context(), { userId: shop.owner }, shop.id, { from: "2020-01-01", to: "2020-01-31" }));
    expect([before.deals, before.movements, before.totals.every((row) => row.debit === "0" && row.credit === "0")]).toEqual([0, 0, true]);
  });

  it("records every export once per request, newest first, and lists them to those who may export", async () => {
    const shop = await business("Recorded Shop PLC");
    await buy(shop.code);
    const finance = await join(shop.id, shop.owner, "finance");
    const period = { from: "2026-11-01", to: "2026-11-30" };
    const asked = { idempotencyKey: key(), kind: "deals" as const, ...period };
    value(await exportStatement(context(), { userId: shop.owner }, shop.id, asked));
    // Sent twice: one record.
    value(await exportStatement(context(), { userId: shop.owner }, shop.id, asked));
    // The same key for another file or another period: refused, so nothing is taken away off the record.
    for (const other of [{ kind: "movements" as const }, { from: "2026-10-01" }, { to: "2026-11-29" }])
      expect(failure(await exportStatement(context(), { userId: shop.owner }, shop.id, { ...asked, ...other }))).toEqual({ code: "IDEMPOTENCY_KEY_REUSED" });
    clock.now = START + HOUR;
    value(await exportStatement(context(), { userId: finance }, shop.id, { idempotencyKey: key(), kind: "movements", ...period }));
    clock.now = START;

    const records = value(await listExports(context(), { userId: finance }, shop.id));
    expect(records.map(({ kind, from, to, rows, by, madeAt }) => ({ kind, from, to, rows, by, madeAt }))).toEqual([
      { kind: "movements", ...period, rows: 0, by: finance, madeAt: START + HOUR },
      { kind: "deals", ...period, rows: 1, by: shop.owner, madeAt: START },
    ]);
    expect(records.length).toBeLessThanOrEqual(STATEMENT_LIMITS.history);

    // The record is never changed or taken away.
    await expect(db.owner.query("UPDATE app.organisation_exports SET row_count = 0 WHERE organisation_id = $1", [shop.id])).rejects.toThrow();
    await expect(db.owner.query("DELETE FROM app.organisation_exports WHERE organisation_id = $1", [shop.id])).rejects.toThrow();
  });

  it("refuses a file with more rows than one export takes, and records nothing", async () => {
    const shop = await business("Large Shop PLC");
    await buy(shop.code);
    await buy(shop.code);
    const limits = STATEMENT_LIMITS as { rows: number };
    const rows = limits.rows;
    limits.rows = 1;
    try {
      expect(failure(await exportStatement(context(), { userId: shop.owner }, shop.id, { idempotencyKey: key(), kind: "deals", ...everything() }))).toEqual({
        code: "STATEMENT_TOO_LARGE",
      });
      expect(
        value(await exportStatement(context(), { userId: shop.owner }, shop.id, { idempotencyKey: key(), kind: "movements", ...everything() })).rows,
      ).toEqual([]);
    } finally {
      limits.rows = rows;
    }
    expect(value(await listExports(context(), { userId: shop.owner }, shop.id)).map((record) => record.kind)).toEqual(["movements"]);
  });

  it("is for owners, admins and finance; a viewer is refused, anyone else learns nothing", async () => {
    const shop = await business("Private Shop PLC");
    await buy(shop.code);
    const admin = await join(shop.id, shop.owner, "admin");
    const viewer = await join(shop.id, shop.owner, "viewer");
    const developer = await join(shop.id, shop.owner, "developer");
    const period = everything();
    expect(value(await statementOf(context(), { userId: admin }, shop.id, period)).deals).toBe(1);
    for (const who of [viewer, developer]) {
      expect(failure(await statementOf(context(), { userId: who }, shop.id, period))).toEqual({ code: "FORBIDDEN" });
      expect(failure(await exportStatement(context(), { userId: who }, shop.id, { idempotencyKey: key(), kind: "deals", ...period }))).toEqual({
        code: "FORBIDDEN",
      });
      expect(failure(await listExports(context(), { userId: who }, shop.id))).toEqual({ code: "FORBIDDEN" });
    }
    const outsider = person();
    expect(failure(await statementOf(context(), { userId: outsider }, shop.id, period))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listExports(context(), { userId: outsider }, shop.id))).toEqual({ code: "NOT_FOUND" });
    // Nothing was recorded for the refused.
    expect((await db.owner.query("SELECT count(*)::int AS n FROM app.organisation_exports WHERE organisation_id = $1", [shop.id])).rows[0]).toEqual({ n: 0 });

    // A malformed organisation, period or key.
    expect(failure(await statementOf(context(), { userId: shop.owner }, "not-an-id", period))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await listExports(context(), { userId: shop.owner }, "not-an-id"))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await statementOf(context(), { userId: shop.owner }, shop.id, { from: "2026-12-02", to: "2026-12-01" }))).toEqual({
      code: "INVALID_REQUEST",
    });
    expect(failure(await exportStatement(context(), { userId: shop.owner }, shop.id, { idempotencyKey: "", kind: "deals", ...period }))).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
  });

  it("is isolated by row-level security: acting for one organisation, another's exports are not there", async () => {
    const shop = await business("Walled Shop PLC");
    const other = await business("Next Door PLC");
    value(await exportStatement(context(), { userId: other.owner }, other.id, { idempotencyKey: key(), kind: "deals", ...everything() }));
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant', $1, true)", [shop.id]);
      expect((await client.query("SELECT count(*)::int AS n FROM app.organisation_exports")).rows[0]).toEqual({ n: 0 });
      await client.query("SELECT set_config('app.tenant', $1, true)", [other.id]);
      expect((await client.query("SELECT count(*)::int AS n FROM app.organisation_exports")).rows[0]).toEqual({ n: 1 });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });
});
