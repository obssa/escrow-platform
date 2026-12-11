import { KEY_POINTS, type Level, PLACEHOLDER_RULE_SET, type RuleSet } from "@escrow/domain";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allMigrations } from "../platform/migrations.js";
import {
  acceptTerms,
  type Context,
  confirmKeyPoint,
  type DealView,
  dayStart,
  getAgreementRecord,
  getDeal,
  monthStart,
  proposeDeal,
  requestTermsChange,
} from "./agreement-flow.js";
import type { Terms } from "./terms.js";

const START = Date.UTC(2026, 10, 29, 9, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let db: TestDatabase;
let now = START;
let serial = 0;
const levels = new Map<string, Level>();

const person = (level: Level = "L1"): string => {
  serial += 1;
  const id = `user_${serial}`;
  levels.set(id, level);
  return id;
};
const key = (): string => `key-${++serial}`;
const context = (change: Partial<Context> = {}): Context => ({
  pool: db.app,
  ruleSets: [PLACEHOLDER_RULE_SET],
  mode: "test",
  now: () => now,
  parties: { levelOf: (id) => Promise.resolve(levels.get(id) ?? null) },
  ...change,
});

const terms = (change: Partial<Terms> = {}): Terms => ({
  category: "phone_electronics",
  item: { title: "Samsung Galaxy A54, 128 GB, black", condition: "Used, like new", included: "Charger and box" },
  price: { amount: "100000", currency: "ETB" },
  feePayer: "seller",
  delivery: { method: "in_person_code", deadline: START + 30 * DAY },
  inspectionHours: 24,
  acceptancePoints: ["Storage is 128 GB", "Screen has no cracks"],
  returnRule: "return_for_refund",
  ...change,
});

function value<T, E>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }): T {
  if (!result.ok) throw new Error(`expected a success, got ${JSON.stringify(result.error)}`);
  return result.value;
}
function failure<T, E>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }): E {
  if (result.ok) throw new Error("expected a failure");
  return result.error;
}

/** A buyer proposes to a seller. */
async function proposed(change: Partial<Terms> = {}, ctx: Context = context()): Promise<{ deal: DealView; buyer: string; seller: string }> {
  const buyer = person();
  const seller = person();
  const answer = value(await proposeDeal(ctx, { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms(change) }));
  return { deal: answer.response, buyer, seller };
}

/** The other side confirms every key point and accepts. */
async function agree(dealId: string, userId: string, ctx: Context = context()): Promise<DealView> {
  // Confirms and accepts the version the person can see now, as a real client would.
  const version = value(await getDeal(ctx, { userId }, dealId)).terms.version;
  for (const point of KEY_POINTS) value(await confirmKeyPoint(ctx, { userId }, { idempotencyKey: key(), dealId, point, version }));
  return value(await acceptTerms(ctx, { userId }, { idempotencyKey: key(), dealId, version })).response;
}

const count = async (table: string, dealId: string, where = "true"): Promise<number> => {
  const result = await db.app.query(`SELECT count(*)::int AS n FROM app.${table} WHERE deal_id = $1 AND ${where}`, [dealId]);
  return result.rows[0].n;
};

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

describe("proposing a deal", () => {
  it("creates the deal with the writer's acceptance recorded and the other side still to confirm", async () => {
    const { deal, buyer, seller } = await proposed({ price: { amount: "5800000", currency: "ETB" } });
    expect(deal).toMatchObject({
      mode: "test",
      state: "PROPOSED",
      yourSide: "buyer",
      buyerId: buyer,
      sellerId: seller,
      ruleSetVersion: 1,
      acceptanceDeadline: START + 72 * HOUR,
      fundingDeadline: null,
      holding: null,
    });
    expect(deal.terms.version).toBe(1);
    expect(deal.terms.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // 58,000.00 with the seller paying: fee 870.00, VAT 130.50.
    expect(deal.terms.quote).toEqual({
      price: { amount: "5800000", currency: "ETB" },
      fee: { amount: "87000", currency: "ETB" },
      vat: { amount: "13050", currency: "ETB" },
      buyerPays: { amount: "5800000", currency: "ETB" },
      sellerReceives: { amount: "5699950", currency: "ETB" },
    });
    expect(deal.agreement).toEqual({
      buyer: { confirmed: [...KEY_POINTS], accepted: true },
      seller: { confirmed: [], accepted: false },
      yourMissingPoints: [],
      agreed: false,
    });
    expect(await count("agreement_evidence", deal.id, "action = 'proposed'")).toBe(1);
    expect(await count("deal_events", deal.id, "event = 'send' AND from_state = 'DRAFT' AND to_state = 'PROPOSED'")).toBe(1);
    expect(await count("decisions", deal.id, "kind = 'deal_limits' AND outcome = 'allow'")).toBe(1);
  });

  it("a seller can propose too", async () => {
    const seller = person();
    const buyer = person();
    const deal = value(
      await proposeDeal(context(), { userId: seller }, { idempotencyKey: key(), side: "seller", counterpartyId: buyer, terms: terms() }),
    ).response;
    expect(deal).toMatchObject({ yourSide: "seller", buyerId: buyer, sellerId: seller });
    expect(deal.agreement.seller.accepted).toBe(true);
    expect(deal.agreement.buyer.accepted).toBe(false);
  });

  it("sent twice with the same key, it is created once", async () => {
    const buyer = person();
    const seller = person();
    const input = { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms() } as const;
    const first = value(await proposeDeal(context(), { userId: buyer }, input));
    const again = value(await proposeDeal(context(), { userId: buyer }, input));
    expect(again).toEqual({ response: first.response, replayed: true });
    const other = await proposeDeal(context(), { userId: buyer }, { ...input, terms: terms({ inspectionHours: 48 }) });
    expect(failure(other)).toEqual({ code: "IDEMPOTENCY_KEY_REUSED" });
    const made = await db.app.query("SELECT count(*)::int AS n FROM app.deals WHERE buyer_id = $1", [buyer]);
    expect(made.rows[0].n).toBe(1);
  });

  it("refuses bad terms, a deal with yourself and people it does not know", async () => {
    const buyer = person();
    const seller = person();
    const send = (counterpartyId: string, t: Terms) =>
      proposeDeal(context(), { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId, terms: t });
    expect(failure(await send(seller, terms({ acceptancePoints: [] })))).toEqual({
      code: "INVALID_TERMS",
      problems: ["there must be 1 to 12 acceptance points"],
      checks: [{ code: "POINTS_COUNT", min: 1, max: 12 }],
    });
    expect(failure(await send(buyer, terms()))).toEqual({ code: "SAME_PARTY" });
    expect(failure(await send("nobody", terms()))).toEqual({ code: "UNKNOWN_PARTY", side: "seller" });
    const stranger = await proposeDeal(context(), { userId: "ghost" }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms() });
    expect(failure(stranger)).toEqual({ code: "UNKNOWN_PARTY", side: "buyer" });
    expect(failure(await proposeDeal(context(), { userId: buyer }, { idempotencyKey: "", side: "buyer", counterpartyId: seller, terms: terms() }))).toEqual({
      code: "IDEMPOTENCY_KEY_INVALID",
    });
  });

  it("refuses a deal over a limit and says which", async () => {
    const unverified = person("L0");
    const seller = person();
    const blocked = await proposeDeal(context(), { userId: unverified }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms() });
    expect(failure(blocked)).toEqual({ code: "OVER_LIMITS", reasons: [{ code: "LEVEL_CANNOT_TRANSACT", side: "buyer" }] });

    const buyer = person();
    const tooBig = await proposeDeal(
      context(),
      { userId: buyer },
      { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms({ price: { amount: "15000000", currency: "ETB" } }) },
    );
    expect(failure(tooBig)).toMatchObject({ code: "OVER_LIMITS" });
    const made = await db.app.query("SELECT count(*)::int AS n FROM app.deals WHERE buyer_id IN ($1, $2)", [unverified, buyer]);
    expect(made.rows[0].n).toBe(0);
  });

  it("refuses when there is no usable rule set, and never uses unsigned rules for real money", async () => {
    const buyer = person();
    const seller = person();
    const input = () => ({ idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms() }) as const;
    expect(failure(await proposeDeal(context({ ruleSets: [] }), { userId: buyer }, input()))).toEqual({ code: "RULES_UNAVAILABLE", reason: "NO_RULE_SET" });
    expect(failure(await proposeDeal(context({ mode: "live" }), { userId: buyer }, input()))).toEqual({ code: "RULES_UNAVAILABLE", reason: "NOT_SIGNED_OFF" });
  });

  it("refuses a deal whose fee would leave the seller nothing", async () => {
    const steep: RuleSet = {
      ...PLACEHOLDER_RULE_SET,
      fees: {
        ...PLACEHOLDER_RULE_SET.fees,
        minimum: 0n,
        maximum: null,
        bands: [
          { upTo: 100_000n, basisPoints: 100n },
          { upTo: null, basisPoints: 10_000n },
        ],
      },
    };
    const { buyer, seller } = { buyer: person(), seller: person() };
    const result = await proposeDeal(
      context({ ruleSets: [steep] }),
      { userId: buyer },
      { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: terms({ price: { amount: "1000000", currency: "ETB" } }) },
    );
    expect(failure(result)).toEqual({ code: "QUOTE_REFUSED", reason: "FEE_EXCEEDS_PRICE" });
  });
});

describe("seeing a deal", () => {
  it("each side sees its own position, and nobody else sees the deal at all", async () => {
    const { deal, buyer, seller } = await proposed();
    const asSeller = value(await getDeal(context(), { userId: seller }, deal.id));
    expect(asSeller.yourSide).toBe("seller");
    expect(asSeller.agreement.yourMissingPoints).toEqual([...KEY_POINTS]);
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).agreement.yourMissingPoints).toEqual([]);

    const notFound = { ok: false, error: { code: "NOT_FOUND" } };
    expect(await getDeal(context(), { userId: person() }, deal.id)).toEqual(notFound);
    expect(await getDeal(context(), { userId: buyer }, "not-an-id")).toEqual(notFound);
    expect(await getDeal(context(), { userId: buyer }, "019ad000-0000-7000-8000-000000000000")).toEqual(notFound);
    // A test deal does not exist as far as live mode is concerned.
    expect(await getDeal(context({ mode: "live" }), { userId: buyer }, deal.id)).toEqual(notFound);
    expect(failure(await acceptTerms(context(), { userId: person() }, { idempotencyKey: key(), dealId: deal.id, version: 1 }))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await acceptTerms(context(), { userId: buyer }, { idempotencyKey: key(), dealId: "nope", version: 1 }))).toEqual({ code: "NOT_FOUND" });
  });
});

describe("confirming and accepting", () => {
  it("the other side cannot accept until it has confirmed all six key points", async () => {
    const { deal, seller } = await proposed();
    const early = await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 });
    expect(failure(early)).toEqual({ code: "POINTS_NOT_CONFIRMED", missing: [...KEY_POINTS] });

    for (const point of KEY_POINTS.slice(0, 5))
      value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point }));
    const nearly = await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 });
    expect(failure(nearly)).toEqual({ code: "POINTS_NOT_CONFIRMED", missing: ["safety"] });
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).state).toBe("PROPOSED");
    expect(await count("agreement_evidence", deal.id, "action = 'accepted'")).toBe(0);
  });

  it("each confirmation is recorded once, with the person's level at that moment", async () => {
    const { deal, seller } = await proposed();
    const once = value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" }));
    expect(once.response.agreement.seller.confirmed).toEqual(["price"]);
    expect(once.response.agreement.yourMissingPoints).toEqual(KEY_POINTS.filter((p) => p !== "price"));
    value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" }));
    expect(await count("agreement_evidence", deal.id, "action = 'confirmed_point' AND point = 'price' AND level = 'L1'")).toBe(1);

    levels.delete(seller);
    value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "item" }));
    expect(await count("agreement_evidence", deal.id, "point = 'item' AND level = 'L0'")).toBe(1);

    const unknown = await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "colour" });
    expect(failure(unknown)).toEqual({ code: "UNKNOWN_KEY_POINT" });
  });

  it("when both have accepted the same version the deal is agreed and gets its holding", async () => {
    const { deal, buyer, seller } = await proposed({ price: { amount: "5800000", currency: "ETB" }, feePayer: "buyer" });
    now = START + 2 * HOUR;
    const agreed = await agree(deal.id, seller);
    expect(agreed.state).toBe("AGREED");
    expect(agreed.agreement).toMatchObject({ agreed: true, buyer: { accepted: true }, seller: { accepted: true, confirmed: [...KEY_POINTS] } });
    expect(agreed.fundingDeadline).toBe(START + 2 * HOUR + 48 * HOUR);
    // The buyer pays the fee here: 58,000.00 + 870.00 + 130.50.
    expect(agreed.holding).toMatchObject({ state: "UNFUNDED", amount: { amount: "5900050", currency: "ETB" } });

    const holding = await db.app.query("SELECT amount::text, seller_receives::text, fee::text, vat::text, terms_version FROM app.holdings WHERE deal_id = $1", [
      deal.id,
    ]);
    expect(holding.rows).toEqual([{ amount: "5900050", seller_receives: "5800000", fee: "87000", vat: "13050", terms_version: 1 }]);
    expect(await count("deal_events", deal.id, "event = 'both_accepted' AND actor = 'system' AND to_state = 'AGREED'")).toBe(1);
    expect(await count("agreement_evidence", deal.id, "action = 'accepted' AND side = 'seller'")).toBe(1);
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).state).toBe("AGREED");
    now = START;
  });

  it("nothing more can be confirmed or accepted once the deal is agreed", async () => {
    const { deal, buyer, seller } = await proposed();
    await agree(deal.id, seller);
    const wrong = { code: "WRONG_STATE", state: "AGREED" };
    expect(failure(await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 }))).toEqual(wrong);
    expect(failure(await confirmKeyPoint(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" }))).toEqual(wrong);
  });

  it("the writer of the terms has already accepted and cannot do so twice", async () => {
    const { deal, buyer } = await proposed();
    const already = { code: "ALREADY_ACCEPTED" };
    expect(failure(await acceptTerms(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, version: 1 }))).toEqual(already);
    expect(failure(await confirmKeyPoint(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" }))).toEqual(
      already,
    );
  });

  it("accepting is refused after the acceptance window has closed", async () => {
    const { deal, seller } = await proposed();
    for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point }));
    now = START + 72 * HOUR + 1;
    expect(failure(await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 }))).toEqual({
      code: "ACCEPTANCE_WINDOW_CLOSED",
    });
    now = START + 72 * HOUR;
    expect(value(await acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 })).response.state).toBe("AGREED");
    now = START;
  });

  it("five accept requests arriving together agree the deal once and open one holding", async () => {
    const { deal, seller } = await proposed();
    for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point }));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results) if (!r.ok) expect(r.error).toEqual({ code: "WRONG_STATE", state: "AGREED" });
    expect(await count("holdings", deal.id)).toBe(1);
    expect(await count("deal_events", deal.id, "event = 'both_accepted'")).toBe(1);
  });

  it("someone who is not a party cannot confirm anything", async () => {
    const { deal } = await proposed();
    const outsider = await confirmKeyPoint(context(), { userId: person() }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" });
    expect(failure(outsider)).toEqual({ code: "NOT_FOUND" });
  });

  it("one acceptance alone does not agree a deal: both sides must have accepted", async () => {
    const { deal, buyer, seller } = await proposed();
    // A deal where neither side has accepted yet, as if the terms had been drafted by a third person.
    await db.owner.query(`UPDATE app.deals SET agreement = jsonb_set(agreement, '{buyer}', '{"confirmed": [], "acceptedVersion": null}') WHERE id = $1`, [
      deal.id,
    ]);
    const first = await agree(deal.id, seller);
    expect(first.state).toBe("PROPOSED");
    expect(first.agreement).toMatchObject({ agreed: false, seller: { accepted: true }, buyer: { accepted: false } });
    expect(first.holding).toBeNull();
    expect((await agree(deal.id, buyer)).state).toBe("AGREED");
  });

  it("refuses to agree a deal whose rule set can no longer be found, and changes nothing", async () => {
    const { deal, seller } = await proposed();
    for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point }));
    const lost = await acceptTerms(context({ ruleSets: [] }), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1 });
    expect(failure(lost)).toEqual({ code: "RULES_UNAVAILABLE", reason: "NO_RULE_SET" });
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).agreement.seller.accepted).toBe(false);
  });
});

describe("asking for a change", () => {
  const cheaper = terms({ price: { amount: "90000", currency: "ETB" } });

  it("makes a new version that the other side must confirm and accept again", async () => {
    const { deal, buyer, seller } = await proposed();
    value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, version: 1, point: "price" }));

    const changed = value(
      await requestTermsChange(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, terms: cheaper, reason: "Small scratch on the back" }),
    ).response;
    expect(changed.state).toBe("PROPOSED");
    expect(changed.terms.version).toBe(2);
    expect(changed.terms.fingerprint).not.toBe(deal.terms.fingerprint);
    expect(changed.terms.quote.price).toEqual({ amount: "90000", currency: "ETB" });
    // The asker has accepted the new version. The other side's earlier acceptance and confirmations are gone.
    expect(changed.agreement).toEqual({
      buyer: { confirmed: [], accepted: false },
      seller: { confirmed: [...KEY_POINTS], accepted: true },
      yourMissingPoints: [],
      agreed: false,
    });

    const agreed = await agree(deal.id, buyer);
    expect(agreed.state).toBe("AGREED");
    expect(agreed.holding?.amount).toEqual({ amount: "90000", currency: "ETB" });
    const holding = await db.app.query("SELECT terms_version FROM app.holdings WHERE deal_id = $1", [deal.id]);
    expect(holding.rows).toEqual([{ terms_version: 2 }]);
  });

  it("refuses the same terms again, a missing reason, bad terms and a deal over a limit", async () => {
    const { deal, seller } = await proposed();
    const ask = (t: Terms, reason = "Because") =>
      requestTermsChange(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, terms: t, reason });
    expect(failure(await ask(terms()))).toEqual({ code: "SAME_TERMS" });
    expect(failure(await ask(cheaper, "  "))).toEqual({
      code: "INVALID_TERMS",
      problems: ["a reason of 1 to 500 characters is needed for a change"],
      checks: [{ code: "REASON_LENGTH", min: 1, max: 500 }],
    });
    expect(failure(await ask(cheaper, "x".repeat(501)))).toMatchObject({ code: "INVALID_TERMS" });
    expect(failure(await ask(terms({ inspectionHours: 0 })))).toMatchObject({ code: "INVALID_TERMS" });
    expect(failure(await ask(terms({ price: { amount: "15000000", currency: "ETB" } })))).toMatchObject({ code: "OVER_LIMITS" });
    expect(
      failure(await requestTermsChange(context({ ruleSets: [] }), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, terms: cheaper, reason: "x" })),
    ).toEqual({
      code: "RULES_UNAVAILABLE",
      reason: "NO_RULE_SET",
    });
    expect(failure(await requestTermsChange(context(), { userId: person() }, { idempotencyKey: key(), dealId: deal.id, terms: cheaper, reason: "x" }))).toEqual(
      { code: "NOT_FOUND" },
    );
    expect(value(await getDeal(context(), { userId: seller }, deal.id)).terms.version).toBe(1);
  });

  it("after agreement but before payment, a change sends the deal back and closes the unpaid holding", async () => {
    const { deal, buyer, seller } = await proposed();
    await agree(deal.id, seller);

    const changed = value(
      await requestTermsChange(
        context(),
        { userId: buyer },
        { idempotencyKey: key(), dealId: deal.id, terms: cheaper, reason: "Agreed a lower price by phone" },
      ),
    ).response;
    expect(changed).toMatchObject({ state: "PROPOSED", fundingDeadline: null, holding: null });
    expect(changed.terms.version).toBe(2);
    expect(await count("holdings", deal.id, "state = 'CLOSED'")).toBe(1);
    expect(await count("deal_events", deal.id, "event = 'change_terms' AND from_state = 'AGREED' AND to_state = 'PROPOSED' AND actor = 'buyer'")).toBe(1);

    const again = await agree(deal.id, seller);
    expect(again.state).toBe("AGREED");
    expect(await count("holdings", deal.id, "state = 'UNFUNDED' AND terms_version = 2")).toBe(1);
  });

  it("is refused once money has arrived or the deal has moved on", async () => {
    const paid = await proposed();
    await agree(paid.deal.id, paid.seller);
    await db.owner.query("UPDATE app.holdings SET state = 'PART_FUNDED' WHERE deal_id = $1", [paid.deal.id]);
    const blocked = await requestTermsChange(context(), { userId: paid.buyer }, { idempotencyKey: key(), dealId: paid.deal.id, terms: cheaper, reason: "x" });
    expect(failure(blocked)).toEqual({ code: "WRONG_STATE", state: "AGREED" });
    expect(value(await getDeal(context(), { userId: paid.buyer }, paid.deal.id)).terms.version).toBe(1);

    const active = await proposed();
    await db.owner.query("UPDATE app.deals SET state = 'ACTIVE' WHERE id = $1", [active.deal.id]);
    const late = await requestTermsChange(context(), { userId: active.buyer }, { idempotencyKey: key(), dealId: active.deal.id, terms: cheaper, reason: "x" });
    expect(failure(late)).toEqual({ code: "WRONG_STATE", state: "ACTIVE" });
  });
});

describe("limits count what each side has already done", () => {
  const big = (amount: string) => terms({ price: { amount, currency: "ETB" } });
  /** A deal proposed and agreed: only agreed deals count (security audit, S2), so the acceptance is what is checked. */
  const send = async (buyer: string, t: Terms) => {
    const seller = person("L2");
    const made = await proposeDeal(context(), { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: t });
    if (!made.ok) return made;
    for (const point of KEY_POINTS)
      value(await confirmKeyPoint(context(), { userId: seller }, { idempotencyKey: key(), dealId: made.value.response.id, point, version: 1 }));
    return acceptTerms(context(), { userId: seller }, { idempotencyKey: key(), dealId: made.value.response.id, version: 1 });
  };

  it("counts a proposal for nothing until it is agreed: nobody can fill another's limits, or the platform's, by proposing (S2)", async () => {
    const victim = person();
    // Far more in proposals naming them than their daily limit allows: none of it counts.
    for (let n = 0; n < 4; n += 1)
      value(await proposeDeal(context(), { userId: person("L2") }, { idempotencyKey: key(), side: "seller", counterpartyId: victim, terms: big("9000000") }));
    value(await send(victim, big("9000000")));
    value(await send(victim, big("9000000")));
    // Their own agreed deals still do.
    expect(failure(await send(victim, big("9000000")))).toEqual({ code: "OVER_LIMITS", reasons: [{ code: "OVER_DAILY_LIMIT", side: "buyer" }] });
  });

  it("refuses the deal that would take a person over their daily limit, and allows it the next day", async () => {
    const buyer = person();
    const first = value(await send(buyer, big("9000000"))).response;
    value(await send(buyer, big("9000000")));
    // 90,000 + 90,000 + 90,000 is over the 200,000.00 a day allowed at this level.
    expect(failure(await send(buyer, big("9000000")))).toEqual({ code: "OVER_LIMITS", reasons: [{ code: "OVER_DAILY_LIMIT", side: "buyer" }] });

    // A cancelled deal no longer counts.
    await db.owner.query("UPDATE app.deals SET state = 'CANCELLED' WHERE id = $1", [first.id]);
    value(await send(buyer, big("9000000")));
    expect(failure(await send(buyer, big("9000000")))).toMatchObject({ code: "OVER_LIMITS" });

    now = START + DAY;
    value(await send(buyer, big("9000000")));
    now = START;
  });

  it("changing a deal's price does not count the deal twice", async () => {
    const buyer = person();
    value(await send(buyer, big("9000000")));
    const second = value(await send(buyer, big("9000000"))).response;
    const raised = await requestTermsChange(
      context(),
      { userId: buyer },
      { idempotencyKey: key(), dealId: second.id, terms: big("9500000"), reason: "Added a case" },
    );
    expect(value(raised).response.terms.quote.price.amount).toBe("9500000");
  });

  it("two deals sent at the same moment cannot both slip under one limit", async () => {
    const buyer = person();
    value(await send(buyer, big("9000000")));
    const results = await Promise.all([send(buyer, big("9000000")), send(buyer, big("9000000")), send(buyer, big("9000000"))]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("counts days and months by the clock in Addis Ababa", () => {
    // 21:00 UTC is midnight in Addis Ababa.
    expect(dayStart(Date.UTC(2026, 10, 29, 9, 0))).toBe(Date.UTC(2026, 10, 28, 21, 0));
    expect(dayStart(Date.UTC(2026, 10, 29, 20, 59))).toBe(Date.UTC(2026, 10, 28, 21, 0));
    expect(dayStart(Date.UTC(2026, 10, 29, 21, 0))).toBe(Date.UTC(2026, 10, 29, 21, 0));
    expect(monthStart(Date.UTC(2026, 10, 29, 9, 0))).toBe(Date.UTC(2026, 9, 31, 21, 0));
    expect(monthStart(Date.UTC(2026, 10, 30, 21, 30))).toBe(Date.UTC(2026, 10, 30, 21, 0));
  });
});

describe("the record of how a deal was agreed", () => {
  it("shows staff every version, every confirmation and acceptance, and every state change, in order", async () => {
    const { deal, buyer, seller } = await proposed();
    now = START + HOUR;
    value(
      await requestTermsChange(
        context(),
        { userId: seller },
        { idempotencyKey: key(), dealId: deal.id, terms: terms({ inspectionHours: 48 }), reason: "Need two days to check" },
      ),
    );
    now = START + 2 * HOUR;
    await agree(deal.id, buyer);

    const record = value(await getAgreementRecord(context(), deal.id));
    expect(record.versions.map((v) => [v.version, v.proposedBy, v.reason, v.at])).toEqual([
      [1, "buyer", "", START],
      [2, "seller", "Need two days to check", START + HOUR],
    ]);
    expect(record.versions[0]?.fingerprint).toBe(deal.terms.fingerprint);
    expect(record.evidence.map((e) => [e.version, e.side, e.action, e.point])).toEqual([
      [1, "buyer", "proposed", null],
      [2, "seller", "proposed", null],
      ...KEY_POINTS.map((point) => [2, "buyer", "confirmed_point", point]),
      [2, "buyer", "accepted", null],
    ]);
    expect(record.evidence.at(-1)).toMatchObject({ userId: buyer, level: "L1", at: START + 2 * HOUR, fingerprint: record.versions[1]?.fingerprint });
    expect(record.events.map((e) => [e.event, e.from, e.to, e.actor])).toEqual([
      ["send", "DRAFT", "PROPOSED", "buyer"],
      ["both_accepted", "PROPOSED", "AGREED", "system"],
    ]);
    expect(await getAgreementRecord(context(), "nope")).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    now = START;
  });

  it("cannot be changed or deleted by the application", async () => {
    for (const table of ["deal_terms", "agreement_evidence", "deal_events", "decisions"]) {
      expect(await sqlStateOf(db.app.query(`UPDATE app.${table} SET deal_id = deal_id`))).toBe("42501");
      expect(await sqlStateOf(db.app.query(`DELETE FROM app.${table}`))).toBe("42501");
    }
    expect(await sqlStateOf(db.app.query("DELETE FROM app.deals"))).toBe("42501");
  });
});
