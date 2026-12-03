import { KEY_POINTS } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, terms, value } from "../../test/kit.js";
import type { Actor } from "../deals/agreement-flow.js";
import { cancelDeal } from "../deals/cancel-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { buyFromLink } from "../deals/link-deal-flow.js";
import { acceptDelivery, markDelivered, sendPayout } from "../deals/release-flow.js";
import type { LinkTerms } from "../deals/terms.js";
import { allMigrations } from "../platform/migrations.js";
import { listOrgDeals, ORG_DEALS_PAGE, orgSummary } from "./org-deal-list.js";
import { acceptInvite, createOrganisation, inviteMember } from "./org-flow.js";
import { createLink, publicLink } from "./payment-links.js";

/** An organisation's deals list and dashboard (R3 step 6): its own deals only, for any member. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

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

async function buy(code: string, buyer: string = person()) {
  const shown = value(await publicLink(context(), code));
  const deal = value(
    await buyFromLink(
      context(),
      { userId: buyer },
      { idempotencyKey: key(), code, version: shown.version, confirmed: KEY_POINTS, buyerPays: { amount: shown.quote.buyerPays.amount, currency: "ETB" } },
    ),
  ).response;
  return { deal, buyer, sellerReceives: shown.quote.sellerReceives.amount, price: shown.quote.price.amount };
}

describe("an organisation's deals", () => {
  it("lists its own deals, newest first, by view; its dashboard counts only them", async () => {
    const shop = await business("Sample Shop PLC");
    const other = await business("Other Shop PLC");
    const first = await buy(shop.code);
    const second = await buy(shop.code);
    const third = await buy(shop.code);
    await buy(other.code);

    const all = value(await listOrgDeals(context(), { userId: shop.owner }, shop.id, { view: "all" }));
    expect(all.deals.map((d) => d.id)).toEqual([third.deal.id, second.deal.id, first.deal.id]);
    expect(all.next).toBeNull();
    expect(all.deals[0]).toMatchObject({
      state: "AGREED",
      title: terms().item.title,
      price: first.price,
      sellerReceives: first.sellerReceives,
    });
    expect(all.deals[0]?.paymentLinkId).toMatch(/^[0-9a-f-]{36}$/);

    // One paid, one cancelled.
    const payment = value(await startPayment(context(), { userId: first.buyer }, first.deal.id));
    sim.customerPays(payment.paymentId);
    expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
    sim.takeDueCallbacks();
    value(await cancelDeal(context(), { userId: second.buyer }, { idempotencyKey: key(), dealId: second.deal.id }));

    const ids = async (view: "unpaid" | "going" | "ended" | "disputed" | "completed") =>
      value(await listOrgDeals(context(), { userId: shop.owner }, shop.id, { view })).deals.map((d) => d.id);
    expect(await ids("unpaid")).toEqual([third.deal.id]);
    expect(await ids("going")).toEqual([first.deal.id]);
    expect(await ids("ended")).toEqual([second.deal.id]);
    expect(await ids("disputed")).toEqual([]);
    expect(await ids("completed")).toEqual([]);

    expect(value(await orgSummary(context(), { userId: shop.owner }, shop.id))).toEqual({
      unpaid: { deals: 1, amount: third.price },
      held: { deals: 1, amount: first.sellerReceives },
      payingOut: { deals: 0, amount: "0" },
      paidOut30Days: { deals: 0, amount: "0" },
      disputed: 0,
      linksOn: 1,
    });
    // The other organisation sees only its own one deal.
    expect(value(await orgSummary(context(), { userId: other.owner }, other.id))).toMatchObject({ unpaid: { deals: 1 }, held: { deals: 0, amount: "0" } });
    expect(value(await listOrgDeals(context(), { userId: other.owner }, other.id, { view: "all" })).deals).toHaveLength(1);
  });

  it("counts a released deal's money once, on its way and not still held; and only the links that take deals", async () => {
    const shop = await business("Release Shop PLC");
    const kept = await buy(shop.code);
    const sold = await buy(shop.code);
    for (const each of [kept, sold]) {
      const payment = value(await startPayment(context(), { userId: each.buyer }, each.deal.id));
      sim.customerPays(payment.paymentId);
      expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
      sim.takeDueCallbacks();
    }
    const seller: Actor = { userId: shop.owner, organisation: { id: shop.id, permission: "deals.act" } };
    value(await markDelivered(context(), seller, { idempotencyKey: key(), dealId: sold.deal.id }));
    value(await acceptDelivery(context(), { userId: sold.buyer }, { idempotencyKey: key(), dealId: sold.deal.id }));

    // Released, its payout waiting: on its way, and no longer held.
    expect(value(await orgSummary(context(), { userId: shop.owner }, shop.id))).toMatchObject({
      held: { deals: 1, amount: kept.sellerReceives },
      payingOut: { deals: 1, amount: sold.sellerReceives },
      paidOut30Days: { deals: 0, amount: "0" },
    });
    // Sent to the provider, after the wait that follows an organisation's making: still on its way, still not held.
    const payout = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [sold.deal.id])).rows[0] as { id: string };
    clock.now = START + 25 * HOUR;
    expect(await sendPayout(context(), payout.id)).toBe("submitted");
    clock.now = START;
    expect(value(await orgSummary(context(), { userId: shop.owner }, shop.id))).toMatchObject({
      held: { deals: 1, amount: kept.sellerReceives },
      payingOut: { deals: 1, amount: sold.sellerReceives },
    });

    // A link that is full, and one past its end, do not take deals: only the first is on.
    const { delivery: _delivery, ...rest } = terms();
    const linkTerms: LinkTerms = { ...rest, delivery: { method: "shipped", hours: 72 } };
    const full = value(
      await createLink(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, terms: linkTerms, maxDeals: 1 }),
    ).response;
    await buy(full.code);
    value(await createLink(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, terms: linkTerms, endsAt: START + HOUR }));
    clock.now = START + 2 * HOUR;
    expect(value(await orgSummary(context(), { userId: shop.owner }, shop.id)).linksOn).toBe(1);
    clock.now = START;
  });

  it("goes a page at a time", async () => {
    const shop = await business("Busy Shop PLC");
    const made: string[] = [];
    for (let i = 0; i < ORG_DEALS_PAGE + 2; i++) made.unshift((await buy(shop.code)).deal.id);
    const first = value(await listOrgDeals(context(), { userId: shop.owner }, shop.id, { view: "all" }));
    expect(first.deals).toHaveLength(ORG_DEALS_PAGE);
    expect(first.next).not.toBeNull();
    const second = value(await listOrgDeals(context(), { userId: shop.owner }, shop.id, { view: "all", after: first.next ?? "" }));
    expect(second.next).toBeNull();
    expect([...first.deals, ...second.deals].map((d) => d.id)).toEqual(made);
  });

  it("is shown to every member, and to nobody else; a malformed page or organisation is refused", async () => {
    const shop = await business("Quiet Shop PLC");
    await buy(shop.code);
    const { invite } = value(
      await inviteMember(context(), { userId: shop.owner }, { idempotencyKey: key(), organisationId: shop.id, role: "viewer" }),
    ).response;
    const viewer = person();
    value(await acceptInvite(context(), { userId: viewer }, { idempotencyKey: key(), invite: invite ?? "" }));
    expect(value(await listOrgDeals(context(), { userId: viewer }, shop.id, { view: "all" })).deals).toHaveLength(1);
    expect(value(await orgSummary(context(), { userId: viewer }, shop.id)).unpaid.deals).toBe(1);

    // Someone not in it, even a buyer of its deals, learns nothing about it.
    const outsider = person();
    expect(failure(await listOrgDeals(context(), { userId: outsider }, shop.id, { view: "all" }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await orgSummary(context(), { userId: outsider }, shop.id))).toEqual({ code: "NOT_FOUND" });

    expect(failure(await listOrgDeals(context(), { userId: shop.owner }, "not-an-id", { view: "all" }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await orgSummary(context(), { userId: shop.owner }, "not-an-id"))).toEqual({ code: "NOT_FOUND" });
    for (const after of ["", "x", "12.not-a-uuid", "1.2.3"])
      expect(failure(await listOrgDeals(context(), { userId: shop.owner }, shop.id, { view: "all", after }))).toEqual({ code: "INVALID_REQUEST" });
  });
});
