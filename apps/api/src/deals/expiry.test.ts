import { ok } from "@escrow/domain";
import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, HOUR, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { getDeal } from "./agreement-flow.js";
import { expireIfOverdue, expireOverdueDeals } from "./expiry-flow.js";
import { pollOpenPayments, settlePayment, startPayment } from "./funding-flow.js";

/**
 * Deals that run out of time (R2 step 4; docs/03, section 4.4). A proposal nobody accepted, and an agreed deal
 * nobody paid, expire. A buyer who paid in time keeps the deal, and money paid after the deal expired goes back.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, proposed, agreed, providerLike } = kit;
const MINUTE = 60_000;
const ETB = (amount: bigint) => ({ amount, currency: "ETB" as const });
/** The placeholder rule set: 72 hours to accept, 48 hours to pay, 30 minutes of grace for a payment in progress. */
const ACCEPT = 72 * HOUR;
const PAY = 48 * HOUR;
const GRACE = 30 * MINUTE;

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
const dealState = async (dealId: string) => (await one("SELECT state FROM app.deals WHERE id = $1", [dealId])).state as string;

describe("a proposal nobody accepted", () => {
  it("expires once its time has passed, with its reason on record, and both people are to be told", async () => {
    const { deal, buyer } = await proposed();
    clock.now = START + ACCEPT;
    expect(await expireIfOverdue(context(), deal.id)).toBe("skipped");
    clock.now = START + ACCEPT + 1;
    expect(await expireIfOverdue(context(), deal.id)).toBe("expired");
    expect(value(await getDeal(context(), { userId: buyer }, deal.id)).state).toBe("EXPIRED");
    expect(await one("SELECT event, from_state, to_state, actor FROM app.deal_events WHERE deal_id = $1 ORDER BY id DESC LIMIT 1", [deal.id])).toEqual({
      event: "acceptance_elapsed",
      from_state: "PROPOSED",
      to_state: "EXPIRED",
      actor: "system",
    });
    expect(await one("SELECT outcome, record -> 'event' AS event FROM app.decisions WHERE deal_id = $1 AND kind = 'deal_expiry'", [deal.id])).toEqual({
      outcome: "allow",
      event: "acceptance_elapsed",
    });
    expect((await db.app.query("SELECT payload FROM app.outbox WHERE topic = 'deal.expired' AND payload ->> 'dealId' = $1", [deal.id])).rows).toEqual([
      { payload: { dealId: deal.id, reason: "acceptance_elapsed" } },
    ]);
    // Done once: looking again changes nothing.
    expect(await expireIfOverdue(context(), deal.id)).toBe("skipped");
  });
});

describe("an agreed deal nobody paid", () => {
  it("expires once the time to pay has passed, and its empty holding closes", async () => {
    const { deal, holdingId } = await agreed();
    clock.now = START + PAY + 1;
    expect(await expireIfOverdue(context(), deal.id)).toBe("expired");
    expect(await dealState(deal.id)).toBe("EXPIRED");
    expect((await one("SELECT state FROM app.holdings WHERE id = $1", [holdingId])).state).toBe("CLOSED");
    expect((await one("SELECT record -> 'event' AS event FROM app.decisions WHERE deal_id = $1 AND kind = 'deal_expiry'", [deal.id])).event).toBe(
      "funding_elapsed",
    );
  });

  it("a buyer who paid in time keeps the deal, even when the provider's message was lost", async () => {
    const { deal, buyer } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    sim.faults.callback = "lost";
    clock.now = START + PAY - MINUTE;
    sim.customerPays(payment.paymentId);
    clock.now = START + PAY + 1;
    expect(await expireIfOverdue(context(), deal.id)).toBe("funded");
    expect(await dealState(deal.id)).toBe("ACTIVE");
  });

  /**
   * A provider whose status for one payment still says "in progress" after the time to pay has ended (a status can
   * lag behind), until the test changes the answer. Every other payment is answered by the simulator.
   */
  async function lagging(paymentId: string) {
    let answer: Awaited<ReturnType<typeof sim.verifyCollection>> = ok(value(await sim.verifyCollection(paymentId)));
    let asked = 0;
    const ctx = context({
      provider: providerLike({
        verifyCollection: (reference) => {
          if (reference !== paymentId) return sim.verifyCollection(reference);
          asked += 1;
          return Promise.resolve(answer);
        },
      }),
    });
    return {
      ctx,
      asked: () => asked,
      paidAfterAll: () => {
        const status = value(answer);
        answer = ok({ ...status, state: "succeeded", paid: status.requested, charge: ETB(1_500n) });
      },
    };
  }

  it("a payment still in progress gets the grace time; after it the deal expires, and money paid later goes back", async () => {
    const { deal, buyer } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    const provider = await lagging(payment.paymentId);
    clock.now = START + PAY + GRACE;
    expect(await expireIfOverdue(provider.ctx, deal.id)).toBe("postponed");
    expect(await dealState(deal.id)).toBe("AGREED");
    // Left alone for a minute, so it does not crowd out the others.
    expect((await expireOverdueDeals(provider.ctx, 100)).postponed).toBe(0);
    expect((await one("SELECT expiry_next_at IS NOT NULL AS later FROM app.deals WHERE id = $1", [deal.id])).later).toBe(true);

    clock.now = START + PAY + GRACE + MINUTE + 1;
    expect(await expireIfOverdue(provider.ctx, deal.id)).toBe("expired");
    expect(await one("SELECT state, reason FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({ state: "EXPIRED", reason: "DEAL_EXPIRED" });
    expect((await one("SELECT expiry_next_at FROM app.deals WHERE id = $1", [deal.id])).expiry_next_at).toBeNull();

    // The payment completes after all, and the provider's message is lost: the poll still finds it.
    provider.paidAfterAll();
    expect((await pollOpenPayments(provider.ctx, 100)).unmatched).toBe(1);
    expect(await one("SELECT state, result, reason FROM app.payments WHERE id = $1", [payment.paymentId])).toEqual({
      state: "SUCCEEDED",
      result: "unmatched",
      reason: "LATE_SUCCESS",
    });
    expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(100_000n);
    expect((await one("SELECT state FROM app.refunds WHERE payment_id = $1", [payment.paymentId])).state).toBe("QUEUED");
    expect(await dealState(deal.id)).toBe("EXPIRED");
    expect((await checkLedger(db.app)).ok).toBe(true);
  });

  it("a payment closed because its deal expired is asked about for a few days, then left to reconciliation", async () => {
    const { deal, buyer } = await agreed();
    const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
    const provider = await lagging(payment.paymentId);
    clock.now = START + PAY + GRACE + 1;
    expect(await expireIfOverdue(provider.ctx, deal.id)).toBe("expired");
    const before = provider.asked();
    await pollOpenPayments(provider.ctx, 1_000);
    expect(provider.asked()).toBe(before + 1);
    clock.now = START + PAY + 4 * 24 * HOUR;
    await pollOpenPayments(provider.ctx, 1_000);
    expect(provider.asked()).toBe(before + 1);
  });

  it("never expires while the provider cannot say whether the buyer paid; a payment given up on does not hold it open", async () => {
    const { deal, buyer } = await agreed();
    value(await startPayment(context(), { userId: buyer }, deal.id));
    const { deal: other, buyer: otherBuyer } = await agreed();
    const given = value(await startPayment(context(), { userId: otherBuyer }, other.id));
    sim.customerFails(given.paymentId);

    clock.now = START + PAY + 10 * GRACE;
    const silent = context({ provider: providerLike({ verifyCollection: () => Promise.resolve({ ok: false, error: { code: "UNAVAILABLE" } }) }) });
    expect(await expireIfOverdue(silent, deal.id)).toBe("postponed");
    expect(await dealState(deal.id)).toBe("AGREED");
    expect(await expireIfOverdue(context(), other.id)).toBe("expired");
  });

  it("paying and expiring at the same instant: the deal is never both, and a buyer who paid in time keeps it", async () => {
    for (let n = 0; n < 6; n += 1) {
      clock.now = START;
      const { deal, buyer, holdingId } = await agreed();
      const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
      clock.now = START + PAY - MINUTE;
      sim.customerPays(payment.paymentId);
      // Settled by its message just as the deal is checked for expiry.
      clock.now = START + PAY + GRACE + 1;
      const [, expiry] = await Promise.all([settlePayment(context(), payment.paymentId), expireIfOverdue(context(), deal.id)]);
      expect(await dealState(deal.id)).toBe("ACTIVE");
      expect(["funded", "skipped"]).toContain(expiry);
      expect(await balanceOf(db.app, accounts.dealHeld(holdingId))).toBe(100_000n);
      expect(await balanceOf(db.app, accounts.owedBack(payment.paymentId))).toBe(0n);
      sim.takeDueCallbacks();
    }
    expect((await checkLedger(db.app)).ok).toBe(true);
  });
});

describe("what expiry leaves alone", () => {
  it("deals not yet due, no longer waiting, of the other mode, or under a rule set that cannot be read", async () => {
    const { deal } = await proposed();
    clock.now = START + ACCEPT + 1;
    expect(await expireIfOverdue(context({ mode: "live" }), deal.id)).toBe("skipped");
    expect(await expireIfOverdue(context({ ruleSets: [] }), deal.id)).toBe("skipped");
    expect(await expireIfOverdue(context(), "not-a-deal")).toBe("skipped");
    expect(await dealState(deal.id)).toBe("PROPOSED");

    // An agreed deal that somehow has no time to pay is never "due".
    const { deal: odd } = await agreed();
    await db.owner.query("UPDATE app.deals SET funding_deadline = NULL WHERE id = $1", [odd.id]);
    expect(await expireIfOverdue(context(), odd.id)).toBe("skipped");
  });

  it("a deal that moved on between being read and being locked is left as it is", async () => {
    const { deal } = await proposed();
    clock.now = START + ACCEPT + 1;
    const pool = new pg.Pool({ connectionString: db.appUri, max: 3 });
    let moved = false;
    const moving = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!moved && sql.includes("FROM app.deals")) {
            moved = true;
            await db.owner.query("UPDATE app.deals SET state = 'CANCELLED' WHERE id = $1", [deal.id]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    expect(await expireIfOverdue(context({ pool: moving }), deal.id)).toBe("skipped");
    expect(await dealState(deal.id)).toBe("CANCELLED");

    // Or it is no longer this mode's by the time it is locked.
    const { deal: other } = await proposed();
    clock.now = START + ACCEPT + 1;
    moved = false;
    const leaving = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql, params);
          if (!moved && sql.includes("FROM app.deals")) {
            moved = true;
            await db.owner.query("UPDATE app.deals SET mode = 'live' WHERE id = $1", [other.id]);
          }
          return result;
        };
      },
    }) as unknown as pg.Pool;
    expect(await expireIfOverdue(context({ pool: leaving }), other.id)).toBe("skipped");
    await pool.end();
  });

  it("the scheduled pass expires every overdue deal of its mode, and one that fails does not stop the others", async () => {
    clock.now = START + 300 * 24 * HOUR;
    const later = { delivery: { method: "shipped" as const, deadline: clock.now + 30 * 24 * HOUR } };
    const first = await proposed(later);
    const second = await proposed(later);
    clock.now += ACCEPT + 1;
    const errors: unknown[] = [];
    let broken = false;
    const breaking = context({
      ruleSets: new Proxy(context().ruleSets as unknown[], {
        get(target, property, receiver) {
          // Reading the rule sets fails once, for the first deal looked at.
          if (property === "find" && !broken) {
            broken = true;
            throw new Error("rules broke");
          }
          return Reflect.get(target, property, receiver);
        },
      }) as never,
    });
    const tally = await expireOverdueDeals(breaking, 100, (error) => errors.push(error));
    expect(tally.error).toBe(1);
    expect(tally.expired).toBeGreaterThanOrEqual(1);
    expect(errors).toHaveLength(1);
    // The next pass picks up the one that failed, whichever it was.
    expect((await expireOverdueDeals(context(), 100)).error).toBe(0);
    expect([await dealState(first.deal.id), await dealState(second.deal.id)]).toEqual(["EXPIRED", "EXPIRED"]);
  });
});
