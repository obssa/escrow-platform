import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { TransferInput } from "@escrow/payments";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { getDeal } from "./agreement-flow.js";
import { settlePayment, startPayment } from "./funding-flow.js";
import { acceptDelivery, markDelivered, sendPayout, settlePayout } from "./release-flow.js";

/**
 * Failure injection (R6 step 3; docs/07): the database is lost in the middle of a step that moves money, at each of its
 * statements in turn, either before the statement runs or after it ran with its answer lost (a commit that was made but
 * never confirmed among them). The process is taken to have died there; a healthy worker then carries on. Whatever the
 * point, the money moves once: a payment is held once, a payout reaches the provider under one reference and leaves our
 * balance once, and the books pass every check. The provider's own failures are tried in the step's own tests and in
 * attempts.test.ts.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, agreed, active, providerLike } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  sim.topUp({ amount: 1_000_000_000n, currency: "ETB" });
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
});

const LOST = "the connection to the database was lost (injected)";

/**
 * A pool whose `failAt`-th statement, counted across the pool and its connections, fails as a lost connection would:
 * before it runs, or (`after`) once it has run, its answer lost. A rollback always runs and is not counted: the server
 * ends a lost session's transaction itself.
 */
function losing(pool: Pool, failAt: number, after: boolean): { readonly pool: Pool; readonly reached: () => boolean } {
  let seen = 0;
  let reached = false;
  const counted = async (query: (...args: unknown[]) => Promise<unknown>, args: unknown[]): Promise<unknown> => {
    if (typeof args[0] === "string" && /^\s*ROLLBACK/i.test(args[0])) return query(...args);
    seen += 1;
    if (seen !== failAt) return query(...args);
    reached = true;
    if (after) await query(...args);
    throw new Error(LOST);
  };
  const wrap = <T extends object>(target: T, extra: Partial<Record<string | symbol, unknown>> = {}): T =>
    new Proxy(target, {
      get(inner, property) {
        if (property in extra) return extra[property];
        const member: unknown = Reflect.get(inner, property, inner);
        if (property === "query" && typeof member === "function")
          return (...args: unknown[]) => counted((member as (...a: unknown[]) => Promise<unknown>).bind(inner), args);
        return typeof member === "function" ? (member as (...a: unknown[]) => unknown).bind(inner) : member;
      },
    });
  const connect = async () => wrap(await pool.connect());
  return { pool: wrap(pool, { connect }), reached: () => reached };
}

/** Runs a step on a pool that is lost at one statement, as a process that died there. Says whether that point was reached. */
async function diesAt(failAt: number, after: boolean, step: (pool: Pool) => Promise<unknown>): Promise<boolean> {
  const lost = losing(db.app, failAt, after);
  try {
    await step(lost.pool);
  } catch (error) {
    // Only the lost connection: anything else is a failure of the step itself.
    if (!(error instanceof Error) || !error.message.includes(LOST)) throw error;
  }
  return lost.reached();
}

/** Every point in a step: each statement in turn, before it runs and after. Stops when a step finishes before the point. */
async function everyPoint(run: (failAt: number, after: boolean) => Promise<boolean>): Promise<number> {
  let points = 0;
  for (const after of [false, true])
    for (let failAt = 1; await run(failAt, after); failAt += 1) {
      points += 1;
      if (failAt > 400) throw new Error("a step with more than 400 statements: the loop is not ending");
    }
  return points;
}

describe("a payment, with the database lost at each point of settling it", () => {
  it("is held once, whatever the point, once a healthy worker carries on", async () => {
    // What a payment holds when nothing goes wrong.
    const control = await active();
    const held = await balanceOf(db.app, accounts.dealHeld(control.holdingId));

    const points = await everyPoint(async (failAt, after) => {
      const made = await agreed();
      const payment = value(await startPayment(context(), { userId: made.buyer }, made.deal.id));
      sim.customerPays(payment.paymentId);
      const reached = await diesAt(failAt, after, (pool) => settlePayment(context({ pool }), payment.paymentId));
      // A healthy worker asks again, as its next round would.
      expect(["funded", "already_settled"]).toContain(await settlePayment(context(), payment.paymentId));
      expect(await settlePayment(context(), payment.paymentId)).toBe("already_settled");
      sim.takeDueCallbacks();
      expect([failAt, after, await balanceOf(db.app, accounts.dealHeld(made.holdingId))]).toEqual([failAt, after, held]);
      return reached;
    });
    expect(points).toBeGreaterThan(4);
    expect((await checkLedger(db.app)).ok).toBe(true);
  }, 600_000);
});

describe("a payout, with the database lost at each point of sending and settling it", () => {
  /** A deal released to its seller, its payout queued. */
  async function released() {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: kit.key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: kit.key(), dealId: deal.deal.id }));
    const found = await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id]);
    return { ...deal, payoutId: (found.rows[0] as { id: string }).id };
  }

  /** What the provider holds of ours. */
  const balance = async () => value(await sim.getBalance()).available.amount;

  /** Every reference a payout was sent to the provider under. */
  const sending = () => {
    const references = new Set<string>();
    const provider = providerLike({
      createTransfer: (input: TransferInput) => {
        references.add(input.reference);
        return sim.createTransfer(input);
      },
    });
    return { references, provider };
  };

  /** Sends a payout, lets the provider pay it, and asks how it went: the worker's steps for it. */
  async function payOut(ctx: ReturnType<typeof context>, payoutId: string) {
    await sendPayout(ctx, payoutId);
    sim.processOutgoing();
    return settlePayout(ctx, payoutId);
  }

  /**
   * A healthy worker carries on: a claim the dead one held, and the wait after a request it never heard back from, run
   * out as time passes, and it sends and asks again until the payout is confirmed.
   */
  async function carryOn(ctx: ReturnType<typeof context>, payoutId: string) {
    for (let round = 0; round < 6; round += 1) {
      await db.owner.query(
        `UPDATE app.payouts SET sender_until = CASE WHEN sender_until IS NULL THEN NULL ELSE now() - interval '1 second' END,
                unanswered_at = unanswered_at - interval '1 hour' WHERE id = $1`,
        [payoutId],
      );
      const settled = await payOut(ctx, payoutId);
      if (settled === "confirmed" || settled === "already_settled") return;
    }
    throw new Error("the payout was never confirmed");
  }

  it("reaches the provider under one reference and leaves our balance once, whatever the point", async () => {
    // What a payout takes from our balance when nothing goes wrong.
    const control = await released();
    const start = await balance();
    const healthy = sending();
    await carryOn(context({ provider: healthy.provider }), control.payoutId);
    const paid = start - (await balance());
    expect(healthy.references.size).toBe(1);

    const points = await everyPoint(async (failAt, after) => {
      const deal = await released();
      const before = await balance();
      const watched = sending();
      const reached = await diesAt(failAt, after, (pool) => payOut(context({ pool, provider: watched.provider }), deal.payoutId));
      await carryOn(context({ provider: watched.provider }), deal.payoutId);
      const state = (await db.app.query("SELECT state FROM app.payouts WHERE id = $1", [deal.payoutId])).rows[0] as { state: string };
      expect([failAt, after, state.state, watched.references.size, before - (await balance())]).toEqual([failAt, after, "CONFIRMED", 1, paid]);
      // The seller sees it paid, once.
      expect(value(await getDeal(context(), { userId: deal.seller }, deal.deal.id)).payout?.state).toBe(
        value(await getDeal(context(), { userId: control.seller }, control.deal.id)).payout?.state,
      );
      return reached;
    });
    expect(points).toBeGreaterThan(4);
    expect((await checkLedger(db.app)).ok).toBe(true);
  }, 600_000);
});
