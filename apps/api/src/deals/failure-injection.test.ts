import { accounts, balanceOf, checkLedger } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { RefundInput, TransferInput } from "@escrow/payments";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { answerCancelRequest, askToCancel } from "./cancel-agreement-flow.js";
import { receiveProviderCallback, settlePayment, startPayment } from "./funding-flow.js";
import { sendRefund, settleRefund } from "./refund-flow.js";
import { acceptDelivery, markDelivered, sendPayout, settlePayout } from "./release-flow.js";
import { processInbox } from "./worker.js";

/**
 * Failure injection (R6 step 3; docs/07): the database is lost in the middle of a step that moves money, at each of its
 * statements in turn, either before the statement runs or after it ran with its answer lost (a commit that was made but
 * never confirmed among them). The process is taken to have died there; a healthy worker then carries on. Whatever the
 * point, the money moves once: a payment is held once, whether settled by asking the provider or from its callback; a
 * payout or a refund reaches the provider under one reference and leaves our balance once; and the books pass every
 * check. A request sent again under the same reference after its answer was lost relies on the provider refusing or
 * answering a reused reference with the first (claims register C5 for payouts; C15 for refunds, still to verify). The
 * provider's own failures are tried in the step's own tests and in attempts.test.ts.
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

beforeEach(async () => {
  clock.now = START;
  Object.assign(sim.faults, { callback: "normal", transfers: "succeed", outages: 0, outageAfterEffect: false });
  sim.takeDueCallbacks();
  await db.owner.query("UPDATE app.inbox SET done_at = now() WHERE done_at IS NULL");
});

const pass = { limit: 50, leaseSeconds: 60, retrySeconds: 0 };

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

  it("is held once from the provider's callback too, whatever point of the inbox the worker dies at", async () => {
    const control = await active();
    const held = await balanceOf(db.app, accounts.dealHeld(control.holdingId));

    const points = await everyPoint(async (failAt, after) => {
      const made = await agreed();
      const payment = value(await startPayment(context(), { userId: made.buyer }, made.deal.id));
      sim.customerPays(payment.paymentId);
      for (const callback of sim.takeDueCallbacks()) await receiveProviderCallback(context(), callback.rawBody, callback.headers);
      const reached = await diesAt(failAt, after, (pool) => processInbox(context({ pool }), pass));
      // The dead worker's claim runs out; a healthy one takes the callback again.
      await db.owner.query("UPDATE app.inbox SET claimed_until = NULL, available_at = now() WHERE done_at IS NULL");
      await processInbox(context(), pass);
      expect(await settlePayment(context(), payment.paymentId)).toBe("already_settled");
      expect([failAt, after, await balanceOf(db.app, accounts.dealHeld(made.holdingId))]).toEqual([failAt, after, held]);
      return reached;
    });
    expect(points).toBeGreaterThan(4);
    expect((await checkLedger(db.app)).ok).toBe(true);
  }, 600_000);
});

/** A payout or a refund: how one is made ready, sent, settled, and how much of our balance it should take. */
interface Outgoing {
  readonly table: "payouts" | "refunds";
  /** A deal brought to the point where this money is queued to go out; its id. */
  ready(): Promise<string>;
  send(ctx: ReturnType<typeof context>, id: string): Promise<unknown>;
  settle(ctx: ReturnType<typeof context>, id: string): Promise<string>;
}

const PAYOUT: Outgoing = {
  table: "payouts",
  async ready() {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: kit.key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: kit.key(), dealId: deal.deal.id }));
    return ((await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0] as { id: string }).id;
  },
  send: sendPayout,
  settle: settlePayout,
};

const REFUND: Outgoing = {
  table: "refunds",
  async ready() {
    // Paid, then cancelled by both sides: everything held goes back to the buyer.
    const { deal, buyer, seller, holdingId } = await active();
    const asked = value(await askToCancel(context(), { userId: seller }, { idempotencyKey: kit.key(), dealId: deal.id })).response;
    const requestId = asked.cancelRequest?.id as string;
    value(await answerCancelRequest(context(), { userId: buyer }, { idempotencyKey: kit.key(), dealId: deal.id, requestId, agree: true }));
    return ((await db.app.query("SELECT id FROM app.refunds WHERE holding_id = $1", [holdingId])).rows[0] as { id: string }).id;
  },
  send: sendRefund,
  settle: settleRefund,
};

describe.each([
  ["a payout", PAYOUT],
  ["a refund", REFUND],
])("%s, with the database lost at each point of sending and settling it", (_name, kind) => {
  /** What the provider holds of ours. */
  const balance = async () => value(await sim.getBalance()).available.amount;

  /** Every reference the money was sent to the provider under, and whether it was sent at all yet. */
  const sending = () => {
    const references = new Set<string>();
    const provider = providerLike({
      createTransfer: (input: TransferInput) => {
        references.add(input.reference);
        return sim.createTransfer(input);
      },
      createRefund: (input: RefundInput) => {
        references.add(input.reference);
        return sim.createRefund(input);
      },
    });
    return { references, provider };
  };

  /** Sends it, lets the provider carry it out, and asks how it went: the worker's steps for it. */
  async function goOut(ctx: ReturnType<typeof context>, id: string) {
    await kind.send(ctx, id);
    sim.processOutgoing();
    return kind.settle(ctx, id);
  }

  /**
   * A healthy worker carries on: a claim the dead one held, and the wait after a request it never heard back from, run
   * out as time passes, and it sends and asks again until the money is confirmed.
   */
  async function carryOn(ctx: ReturnType<typeof context>, id: string) {
    for (let round = 0; round < 6; round += 1) {
      await db.owner.query(
        `UPDATE app.${kind.table} SET sender_until = CASE WHEN sender_until IS NULL THEN NULL ELSE now() - interval '1 second' END,
                unanswered_at = unanswered_at - interval '1 hour' WHERE id = $1`,
        [id],
      );
      const settled = await goOut(ctx, id);
      if (settled === "confirmed" || settled === "already_settled") return;
    }
    throw new Error("it was never confirmed");
  }

  it("reaches the provider under one reference and leaves our balance once, whatever the point", async () => {
    // What it takes from our balance when nothing goes wrong.
    const control = await kind.ready();
    const start = await balance();
    const healthy = sending();
    await carryOn(context({ provider: healthy.provider }), control);
    const taken = start - (await balance());
    expect(healthy.references.size).toBe(1);

    /** Points where the step died after the provider had been asked: the ones where money could go twice. */
    let afterTheProvider = 0;
    const points = await everyPoint(async (failAt, after) => {
      const id = await kind.ready();
      const before = await balance();
      const watched = sending();
      const reached = await diesAt(failAt, after, (pool) => goOut(context({ pool, provider: watched.provider }), id));
      if (reached && watched.references.size > 0) afterTheProvider += 1;
      await carryOn(context({ provider: watched.provider }), id);
      const state = (await db.app.query(`SELECT state FROM app.${kind.table} WHERE id = $1`, [id])).rows[0] as { state: string };
      expect([failAt, after, state.state, watched.references.size, before - (await balance())]).toEqual([failAt, after, "CONFIRMED", 1, taken]);
      return reached;
    });
    expect(points).toBeGreaterThan(4);
    expect(afterTheProvider).toBeGreaterThan(2);
    expect((await checkLedger(db.app)).ok).toBe(true);
  }, 600_000);
});
