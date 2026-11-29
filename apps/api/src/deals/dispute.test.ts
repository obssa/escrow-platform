import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel } from "./cancel-agreement-flow.js";
import { type DisputeReason, type DisputeSubject, openDispute } from "./dispute-flow.js";
import { enterHandoverCode, issueHandoverCode } from "./handover-flow.js";
import { acceptDelivery, checkElapsedInspection, markDelivered } from "./release-flow.js";

/**
 * Opening a dispute (R2 step 7; docs/03, section 8). It names the agreed point or term it is about, and freezes the
 * money: nothing that releases it works any more. Opening it and releasing the money at the same moment are
 * serialised by the deal's lock: one or the other, never both.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, active, key } = kit;
const inPerson = { delivery: { method: "in_person_code" as const, deadline: START + 30 * 24 * HOUR } };
const DAY = 24 * HOUR;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
});

const one = async (sql: string, params: unknown[] = []) => (await db.app.query(sql, params)).rows[0];
const open = (userId: string, dealId: string, reason: DisputeReason = "NOT_AS_DESCRIBED", subject: DisputeSubject = { point: 1 }, idempotencyKey = key()) =>
  openDispute(context(), { userId }, { idempotencyKey, dealId, reason, subject, statement: "  The screen is cracked.  " });

/** A deal delivered by courier and being checked by the buyer. */
async function inspecting() {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  return deal;
}

describe("opening a dispute", () => {
  it("names the agreed point, freezes the money, and starts the time to agree; it is recorded, and the other side told", async () => {
    const { deal, buyer, holdingId } = await active();
    const request = key();
    const opened = value(await open(buyer, deal.id, "NOT_AS_DESCRIBED", { point: 1 }, request));
    expect(opened.response).toMatchObject({
      state: "DISPUTED",
      holding: { state: "FROZEN" },
      dispute: {
        state: "NEGOTIATING",
        openedBy: "buyer",
        reason: "NOT_AS_DESCRIBED",
        termsVersion: 1,
        about: { point: 1 },
        statement: "The screen is cracked.",
        negotiationEndsAt: START + 72 * HOUR,
      },
    });
    expect(value(await open(buyer, deal.id, "NOT_AS_DESCRIBED", { point: 1 }, request)).replayed).toBe(true);
    const disputeId = opened.response.dispute?.id as string;
    expect(
      (await db.app.query("SELECT event, from_state, to_state, actor, actor_id FROM app.dispute_events WHERE dispute_id = $1 ORDER BY id", [disputeId])).rows,
    ).toEqual([
      { event: "open", from_state: "OPEN", to_state: "OPEN", actor: "buyer", actor_id: buyer },
      { event: "start_negotiation", from_state: "OPEN", to_state: "NEGOTIATING", actor: "system", actor_id: "" },
    ]);
    expect(await one("SELECT event, actor, actor_id FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "open_dispute",
      actor: "buyer",
      actor_id: buyer,
    });
    expect((await one("SELECT outcome FROM app.decisions WHERE deal_id = $1 AND kind = 'open_dispute'", [deal.id])).outcome).toBe("allow");
    expect((await one("SELECT payload FROM app.outbox WHERE topic = 'dispute.opened' AND payload ->> 'dealId' = $1", [deal.id])).payload).toEqual({
      dealId: deal.id,
      disputeId,
      by: "buyer",
    });
    // The money is still all there, frozen.
    expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
    // One dispute at a time.
    expect(failure(await open(buyer, deal.id))).toEqual({ code: "NOT_DISPUTABLE", state: "DISPUTED" });
  });

  it("the seller of an in-person deal whose buyer will not give the code: the code no longer works, and a request to cancel lapses", async () => {
    const { deal, buyer, seller } = await active(inPerson);
    const code = value(await issueHandoverCode(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).code as string;
    const asked = value(await askToCancel(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).response.cancelRequest?.id as string;
    value(await open(seller, deal.id, "BUYER_NOT_CONFIRMING", { term: "delivery" }));
    expect((await one("SELECT state FROM app.cancel_requests WHERE id = $1", [asked])).state).toBe("LAPSED");
    expect(
      failure(await answerCancelRequest(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, requestId: asked, agree: true })),
    ).toEqual({
      code: "REQUEST_CLOSED",
    });
    expect((await enterHandoverCode(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, code })).ok).toBe(false);
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE deal_id = $1", [deal.id])).rows).toHaveLength(0);
  });

  it("while the buyer checks the item: only the buyer, only in time; after it, nothing releases the money", async () => {
    const checking = await inspecting();
    expect(failure(await open(checking.seller, checking.deal.id, "OTHER"))).toEqual({ code: "ONLY_THE_BUYER_NOW", state: "INSPECTING" });
    value(await open(checking.buyer, checking.deal.id, "NOT_WORKING", { point: 0 }));
    expect(failure(await acceptDelivery(context(), { userId: checking.buyer }, { idempotencyKey: key(), dealId: checking.deal.id }))).toMatchObject({
      code: "WRONG_STATE",
    });
    clock.now = START + 2 * DAY;
    await checkElapsedInspection(context(), checking.deal.id);
    expect((await one("SELECT state FROM app.deals WHERE id = $1", [checking.deal.id])).state).toBe("DISPUTED");
    expect((await db.app.query("SELECT 1 FROM app.payouts WHERE deal_id = $1", [checking.deal.id])).rows).toHaveLength(0);

    clock.now = START;
    const late = await inspecting();
    clock.now = START + 24 * HOUR;
    expect(failure(await open(late.buyer, late.deal.id))).toEqual({ code: "CHECKING_TIME_OVER", state: "INSPECTING" });
  });

  it("a deal whose money is not released by itself (a vehicle): after the checking time either side may dispute (review of #42)", async () => {
    for (const side of ["buyer", "seller"] as const) {
      clock.now = START;
      const vehicle = await active({ category: "vehicle" });
      value(await markDelivered(context(), { userId: vehicle.seller }, { idempotencyKey: key(), dealId: vehicle.deal.id }));
      clock.now = START + 25 * HOUR;
      expect(await checkElapsedInspection(context(), vehicle.deal.id)).toBe("referred");
      const reason = side === "buyer" ? "NOT_AS_DESCRIBED" : "BUYER_NOT_CONFIRMING";
      expect(value(await open(vehicle[side], vehicle.deal.id, reason, { term: "item" })).response).toMatchObject({
        state: "DISPUTED",
        holding: { state: "FROZEN" },
      });
    }
  });

  it("refuses what it cannot be about, or who cannot open it", async () => {
    const { deal, buyer, seller } = await active();
    expect(failure(await open(seller, deal.id, "NOT_DELIVERED"))).toEqual({ code: "REASON_NOT_FOR_YOUR_SIDE" });
    expect(failure(await open(buyer, deal.id, "BUYER_NOT_CONFIRMING"))).toEqual({ code: "REASON_NOT_FOR_YOUR_SIDE" });
    // The test terms have two acceptance points: 0 and 1.
    expect(failure(await open(buyer, deal.id, "NOT_AS_DESCRIBED", { point: 2 }))).toEqual({ code: "UNKNOWN_POINT" });
    expect(failure(await open("stranger", deal.id))).toEqual({ code: "NOT_FOUND" });
    expect(
      failure(
        await openDispute(
          context({ ruleSets: [] }),
          { userId: buyer },
          { idempotencyKey: key(), dealId: deal.id, reason: "OTHER", subject: { term: "item" }, statement: "x" },
        ),
      ),
    ).toEqual({ code: "RULES_UNAVAILABLE" });
    const unpaid = await agreed();
    expect(failure(await open(unpaid.buyer, unpaid.deal.id))).toEqual({ code: "NOT_DISPUTABLE", state: "AGREED" });
    // Money not simply held.
    await db.owner.query("UPDATE app.holdings SET state = 'FROZEN' WHERE deal_id = $1", [deal.id]);
    expect(failure(await open(buyer, deal.id, "OTHER", { term: "condition" }))).toEqual({ code: "MONEY_NOT_HELD", state: "ACTIVE" });
  });
});

describe("releasing and disputing at the same moment", () => {
  /** Exactly one of the two happened: the money was released (a payout), or it is frozen in a dispute. */
  async function oneOrTheOther(dealId: string, holdingId: string): Promise<"released" | "disputed"> {
    const deal = (await one("SELECT state FROM app.deals WHERE id = $1", [dealId])).state as string;
    const holding = (await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state as string;
    const payouts = (await db.app.query("SELECT 1 FROM app.payouts WHERE holding_id = $1", [holdingId])).rows.length;
    const disputes = (await db.app.query("SELECT 1 FROM app.disputes WHERE deal_id = $1", [dealId])).rows.length;
    if (deal === "DISPUTED") {
      expect([holding, payouts, disputes]).toEqual(["FROZEN", 0, 1]);
      return "disputed";
    }
    expect([deal, holding, payouts, disputes]).toEqual(["ACCEPTED", "RELEASE_PENDING", 1, 0]);
    return "released";
  }

  it("the buyer accepting and disputing (two taps on two devices): one or the other", async () => {
    for (let n = 0; n < 4; n += 1) {
      const { deal, buyer, holdingId } = await inspecting();
      await Promise.all([open(buyer, deal.id), acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })]);
      await oneOrTheOther(deal.id, holdingId);
    }
  });

  it("the end of the checking time and a dispute opened at its last moment: one or the other", async () => {
    for (let n = 0; n < 4; n += 1) {
      clock.now = START;
      const { deal, buyer, holdingId } = await inspecting();
      clock.now = START + 24 * HOUR - 1;
      const disputing = open(buyer, deal.id);
      clock.now = START + 24 * HOUR;
      await Promise.all([disputing, checkElapsedInspection(context(), deal.id)]);
      await oneOrTheOther(deal.id, holdingId);
    }
  });

  it("the handover code and the seller's dispute: one or the other", async () => {
    for (let n = 0; n < 4; n += 1) {
      const { deal, buyer, seller, holdingId } = await active(inPerson);
      const code = value(await issueHandoverCode(context(), { userId: buyer }, { idempotencyKey: key(), dealId: deal.id })).code as string;
      await Promise.all([
        open(seller, deal.id, "BUYER_NOT_CONFIRMING", { term: "delivery" }),
        enterHandoverCode(context(), { userId: seller }, { idempotencyKey: key(), dealId: deal.id, code }),
      ]);
      await oneOrTheOther(deal.id, holdingId);
    }
  });

  it("each order on its own: released first, the dispute is refused; disputed first, nothing releases", async () => {
    const releasedFirst = await inspecting();
    value(await acceptDelivery(context(), { userId: releasedFirst.buyer }, { idempotencyKey: key(), dealId: releasedFirst.deal.id }));
    expect(failure(await open(releasedFirst.buyer, releasedFirst.deal.id))).toEqual({ code: "NOT_DISPUTABLE", state: "ACCEPTED" });
    expect(await oneOrTheOther(releasedFirst.deal.id, releasedFirst.holdingId)).toBe("released");

    const disputedFirst = await inspecting();
    value(await open(disputedFirst.buyer, disputedFirst.deal.id));
    expect((await acceptDelivery(context(), { userId: disputedFirst.buyer }, { idempotencyKey: key(), dealId: disputedFirst.deal.id })).ok).toBe(false);
    expect(await oneOrTheOther(disputedFirst.deal.id, disputedFirst.holdingId)).toBe("disputed");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});
