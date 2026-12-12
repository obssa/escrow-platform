import { PLACEHOLDER_RULE_SET, type RuleSet } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { enterHandoverCode, HANDOVER_CODES, HANDOVER_TRIES, handoverCodesOpenBefore, issueHandoverCode } from "./handover-flow.js";

/**
 * The handover code for in-person delivery (R2 step 5; docs/03, section 7).
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, key } = kit;
const inPerson = { delivery: { method: "in_person_code" as const, deadline: START + 30 * 24 * HOUR } };

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  clock.now = START;
  sim.takeDueCallbacks();
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const issue = async (dealId: string, buyer: string, idempotencyKey = key()) => issueHandoverCode(context(), { userId: buyer }, { idempotencyKey, dealId });
const enter = (dealId: string, seller: string, code: string, ctx = context(), idempotencyKey = key()) =>
  enterHandoverCode(ctx, { userId: seller }, { idempotencyKey, dealId, code });
const wrongFor = (code: string) => (code === "000000" ? "000001" : "000000");

describe("the handover code", () => {
  it("the buyer gets a six-digit code, only a keyed hash of it is kept, and it is shown only once", async () => {
    const { deal, buyer } = await active(inPerson);
    const request = key();
    const issued = value(await issue(deal.id, buyer, request));
    expect(issued.code).toMatch(/^\d{6}$/);
    expect(issued.response).toEqual({ issuedAt: START, issuedCount: 1 });
    const stored = await one("SELECT code_hash FROM app.handover_codes WHERE deal_id = $1", [deal.id]);
    expect(stored.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.code_hash).not.toContain(issued.code as string);
    // Nowhere in the database is the code itself, including the record of the request.
    const anywhere = await db.owner.query("SELECT 1 FROM app.idempotency_keys WHERE response::text LIKE $1", [`%${issued.code}%`]);
    expect(anywhere.rows).toHaveLength(0);
    // The same request again is answered without the code.
    expect(value(await issue(deal.id, buyer, request))).toEqual({ response: issued.response, replayed: true, code: null });
  });

  it("a correct code from the seller releases the money at once, by the placeholder rule set, and the code is used up", async () => {
    const { deal, buyer, seller, holdingId } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    clock.now = START + HOUR;
    const done = value(await enter(deal.id, seller, code as string));
    expect(done.response).toMatchObject({ accepted: true, deal: { state: "ACCEPTED" } });
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(0n);
    expect(await balanceOf(db.app, accounts.sellerPayable(holdingId))).toBe(97_700n);
    expect((await one("SELECT used_at IS NOT NULL AS used FROM app.handover_codes WHERE deal_id = $1", [deal.id])).used).toBe(true);
    expect(await one("SELECT outcome, record -> 'event' AS event FROM app.decisions WHERE deal_id = $1 AND kind = 'handover_code'", [deal.id])).toEqual({
      outcome: "allow",
      event: "handover_accept",
    });
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE deal_id = $1", [deal.id])).rows).toHaveLength(1);
    // Using it again does nothing: the deal has moved on.
    expect(failure(await enter(deal.id, seller, code as string))).toEqual({ code: "WRONG_STATE", state: "ACCEPTED" });
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a code given out before the handover key was changed still works while the old key is kept (audit S6)", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    const old = context().secrets.handoverCode;
    const rotated = (previous: string | null) => context({ secrets: { ...context().secrets, handoverCode: "n".repeat(32), handoverCodePrevious: previous } });
    // With only the new key, the code is wrong, and counted as a try.
    expect(value(await enter(deal.id, seller, code as string, rotated(null))).response).toMatchObject({ accepted: false, triesLeft: HANDOVER_TRIES - 1 });
    expect(value(await enter(deal.id, seller, code as string, rotated(old))).response).toMatchObject({ accepted: true, deal: { state: "ACCEPTED" } });
    // A wrong code is one try, not one per key; a locked code stays locked whichever key made it.
    const other = await active(inPerson);
    const otherCode = value(await issue(other.deal.id, other.buyer)).code as string;
    expect(value(await enter(other.deal.id, other.seller, wrongFor(otherCode), rotated(old))).response).toMatchObject({ triesLeft: HANDOVER_TRIES - 1 });
    for (let n = 1; n < HANDOVER_TRIES; n += 1) await enter(other.deal.id, other.seller, wrongFor(otherCode), rotated(old));
    expect(failure(await enter(other.deal.id, other.seller, otherCode, rotated(old)))).toEqual({ code: "HANDOVER_LOCKED" });
    // A code given out after the change is made with the new key.
    const next = await active(inPerson);
    const fresh = value(await issueHandoverCode(rotated(old), { userId: next.buyer }, { idempotencyKey: key(), dealId: next.deal.id }));
    expect(value(await enter(next.deal.id, next.seller, fresh.code as string, rotated(null))).response).toMatchObject({ accepted: true });
  });

  it("counts the open codes given out before a time, for start-up to say when the old key may go (review of #200)", async () => {
    clock.now += HOUR;
    const before = await handoverCodesOpenBefore(context(), clock.now + 1);
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    expect(await handoverCodesOpenBefore(context(), clock.now + 1)).toBe(before + 1);
    // Given out at the time asked about or after: not counted.
    expect(await handoverCodesOpenBefore(context(), clock.now)).toBe(before);
    value(await enter(deal.id, seller, code as string));
    expect(await handoverCodesOpenBefore(context(), clock.now + 1)).toBe(before);
  });

  it("where the rule set wants a checking time even after a correct code, the deal is delivered and the checking time starts", async () => {
    const checking: RuleSet = { ...PLACEHOLDER_RULE_SET, timers: { ...PLACEHOLDER_RULE_SET.timers, handoverReleasesAtOnce: false } };
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    const done = value(await enter(deal.id, seller, code as string, context({ ruleSets: [checking] })));
    expect(done.response).toMatchObject({ accepted: true, deal: { state: "INSPECTING", inspectionEndsAt: START + 24 * HOUR } });
  });

  it("wrong codes count, are recorded even though refused, and the fifth locks it; both people are told; a new code unlocks it", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    const wrong = wrongFor(code as string);
    for (let n = 1; n < HANDOVER_TRIES; n += 1) {
      expect(value(await enter(deal.id, seller, wrong)).response).toEqual({ accepted: false, triesLeft: HANDOVER_TRIES - n });
    }
    expect(value(await enter(deal.id, seller, wrong)).response).toEqual({ accepted: false, triesLeft: 0 });
    // Locked: even the right code is refused now.
    expect(failure(await enter(deal.id, seller, code as string))).toEqual({ code: "HANDOVER_LOCKED" });
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'deal.handover_locked' AND payload ->> 'dealId' = $1", [deal.id])).rows).toHaveLength(1);
    const wrongs = await one("SELECT count(*)::int AS n FROM app.deal_events WHERE deal_id = $1 AND event = 'handover_code_wrong'", [deal.id]);
    expect(wrongs.n).toBe(HANDOVER_TRIES);

    // The buyer asks for a new code: the old one no longer works, the new one does, and the tries start again.
    const renewed = value(await issue(deal.id, buyer));
    expect(renewed.response.issuedCount).toBe(2);
    if (renewed.code !== code) expect(value(await enter(deal.id, seller, code as string)).response).toMatchObject({ accepted: false, triesLeft: 4 });
    expect(value(await enter(deal.id, seller, renewed.code as string)).response).toMatchObject({ accepted: true });
  });

  it("a repeated attempt with the same request is answered from its record, and does not count twice", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    const request = key();
    const first = value(await enter(deal.id, seller, wrongFor(code as string), context(), request));
    const again = value(await enter(deal.id, seller, wrongFor(code as string), context(), request));
    expect(again).toEqual({ response: first.response, replayed: true });
    expect((await one("SELECT failed_attempts FROM app.handover_codes WHERE deal_id = $1", [deal.id])).failed_attempts).toBe(1);
  });

  it("only the buyer gets it and only the seller enters it, only for an in-person deal, only while the money is held", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    expect(failure(await issue(deal.id, seller))).toEqual({ code: "ONLY_THE_BUYER_GETS_THE_CODE" });
    expect(failure(await enter(deal.id, seller, "123456"))).toEqual({ code: "NO_CODE_ISSUED" });
    const { code } = value(await issue(deal.id, buyer));
    expect(failure(await enter(deal.id, buyer, code as string))).toEqual({ code: "ONLY_THE_SELLER_ENTERS_THE_CODE" });
    expect(failure(await issue(deal.id, kit.person()))).toEqual({ code: "NOT_FOUND" });
    expect(failure(await enter(deal.id, kit.person(), code as string))).toEqual({ code: "NOT_FOUND" });

    const shipped = await active({ delivery: { method: "shipped", deadline: START + 30 * 24 * HOUR } });
    expect(failure(await issue(shipped.deal.id, shipped.buyer))).toEqual({ code: "NOT_IN_PERSON" });

    const unpaid = await kit.agreed(inPerson);
    expect(failure(await issue(unpaid.deal.id, unpaid.buyer))).toEqual({ code: "WRONG_STATE", state: "AGREED" });
    expect(failure(await enter(unpaid.deal.id, unpaid.seller, "123456"))).toEqual({ code: "WRONG_STATE", state: "AGREED" });

    // A rule set that cannot be read: the code is not used up, and nothing moves.
    const broken = await enter(deal.id, seller, code as string, context({ ruleSets: [] }));
    expect(failure(broken).code).toBe("RULES_UNAVAILABLE");
    expect((await one("SELECT used_at FROM app.handover_codes WHERE deal_id = $1", [deal.id])).used_at).toBeNull();
  });

  it("a deal whose money is not simply held (for example frozen) is not released by a code", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    const { code } = value(await issue(deal.id, buyer));
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE deal_id = $1", [deal.id]);
    expect(failure(await enter(deal.id, seller, code as string))).toEqual({ code: "WRONG_STATE", state: "ACTIVE" });
    expect((await one("SELECT used_at FROM app.handover_codes WHERE deal_id = $1", [deal.id])).used_at).toBeNull();
    // Nor one with no money held at all.
    await db.owner.query("UPDATE app.holdings SET state = 'CLOSED' WHERE deal_id = $1", [deal.id]);
    expect(failure(await enter(deal.id, seller, code as string))).toEqual({ code: "WRONG_STATE", state: "ACTIVE" });
  });

  it("the same code means nothing for another deal", async () => {
    const first = await active(inPerson);
    const second = await active(inPerson);
    const a = value(await issue(first.deal.id, first.buyer));
    await issue(second.deal.id, second.buyer);
    const hashes = await db.app.query("SELECT code_hash FROM app.handover_codes WHERE deal_id = ANY($1)", [[first.deal.id, second.deal.id]]);
    expect(new Set(hashes.rows.map((r) => r.code_hash)).size).toBe(2);
    // The first deal's code entered on the second deal is just a wrong code there (unless the codes happen to match).
    const tried = value(await enter(second.deal.id, second.seller, a.code as string)).response;
    expect(typeof tried.accepted).toBe("boolean");
  });
});

describe("review of #32: a limit on codes", () => {
  it("the tenth code tells a person, and an eleventh is refused", async () => {
    const { deal, buyer } = await active(inPerson);
    for (let n = 1; n <= HANDOVER_CODES; n += 1) value(await issue(deal.id, buyer));
    expect(
      (await db.app.query("SELECT payload -> 'reasons' AS reasons FROM app.outbox WHERE topic = 'deal.review_needed' AND payload ->> 'dealId' = $1", [deal.id]))
        .rows,
    ).toEqual([{ reasons: ["MANY_HANDOVER_CODES"] }]);
    expect(failure(await issue(deal.id, buyer))).toEqual({ code: "HANDOVER_CODES_EXHAUSTED" });
  });
});
