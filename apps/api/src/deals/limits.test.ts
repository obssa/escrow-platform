import { KEY_POINTS, PLACEHOLDER_RULE_SET, type RuleSet } from "@escrow/domain";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, DAY, START, terms } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { publish, takeOutbox } from "../platform/queue.js";
import { workerConcurrency } from "../runtime/start.js";
import { acceptTerms, type Context, confirmKeyPoint, dayStart, getDeal, proposeDeal, requestTermsChange } from "./agreement-flow.js";
import { MAX_FAILURES, processOutbox } from "./worker.js";

/**
 * Each test runs on later days than the one before it: limits count everything since the start of a day or month.
 *
 * Replays of the independent review of #21 (29 Nov 2026), and the fixes. See docs/money-review.md.
 * Each test failed before its fix. Since the security audit's S2, only agreed deals count: the check that decides runs
 * when the other side accepts, so these replays agree each deal (a proposal, or changed terms, count for nothing).
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

/** Room for three deals of 1,000.00 a day on the platform, and for one person. */
const tight: RuleSet = {
  ...PLACEHOLDER_RULE_SET,
  launchCaps: { perDeal: 200_000n, perDay: 300_000n },
  limits: {
    ...PLACEHOLDER_RULE_SET.limits,
    byLevel: { ...PLACEHOLDER_RULE_SET.limits.byLevel, L2: { maxDeal: 200_000n, daily: 300_000n, monthly: 10_000_000n } },
  },
};

const priced = (amount: string) => terms({ price: { amount, currency: "ETB" }, delivery: { method: "shipped", deadline: clock.now + 60 * DAY } });

/**
 * The seller confirms every key point of the version they see now, then accepts it: the answer, refused or not. The
 * acceptance alone may run on another context (one whose directory gathers callers, below).
 */
async function accept(ctx: Context, seller: string, dealId: string, accepting: Context = ctx) {
  const seen = await getDeal(ctx, { userId: seller }, dealId);
  if (!seen.ok) throw new Error(JSON.stringify(seen.error));
  const version = seen.value.terms.version;
  for (const point of KEY_POINTS) {
    const confirmed = await confirmKeyPoint(ctx, { userId: seller }, { idempotencyKey: key(), dealId, point, version });
    if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.error));
  }
  return acceptTerms(accepting, { userId: seller }, { idempotencyKey: key(), dealId, version });
}

/** A buyer's deal, proposed and agreed by its seller. */
async function propose(ctx: Context, buyer: string, amount: string): Promise<{ id: string; seller: string }> {
  const seller = person();
  const made = await proposeDeal(ctx, { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: priced(amount) });
  if (!made.ok) throw new Error(JSON.stringify(made.error));
  const agreed = await accept(ctx, seller, made.value.response.id);
  if (!agreed.ok) throw new Error(JSON.stringify(agreed.error));
  return { id: made.value.response.id, seller };
}

/** The buyer raises the price, and the seller agrees again: the agreement is what is checked. */
async function raise(ctx: Context, buyer: string, deal: { id: string; seller: string }, amount: string) {
  const changed = await requestTermsChange(ctx, { userId: buyer }, { idempotencyKey: key(), dealId: deal.id, terms: priced(amount), reason: "more" });
  if (!changed.ok) return changed;
  return accept(ctx, deal.seller, deal.id);
}

/**
 * A directory of people whose second lookup waits until `count` of them have arrived, then runs `then` and lets them
 * all go on together. In an acceptance, the seller is looked up for the evidence, then again in the limits check,
 * just before the locks and the final cap check.
 */
function gathering(count: number, then: () => void): Context["parties"] {
  const seen = new Map<string, number>();
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    levelOf: async (id) => {
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      if (n === 2) {
        arrived += 1;
        if (arrived === count) {
          then();
          release();
        }
        await gate;
      }
      return levels.get(id) ?? null;
    },
  };
}

describe("finding 1: a change of terms counts on the day of the change", () => {
  it("raising yesterday's deals is checked against today's limits and the platform's cap", async () => {
    clock.now = START + 20 * DAY;
    const ctx = context({ ruleSets: [tight] });
    const buyer = person();
    const ids = [await propose(ctx, buyer, "10000"), await propose(ctx, buyer, "10000"), await propose(ctx, buyer, "10000")];

    clock.now = START + 21 * DAY;
    expect((await raise(ctx, buyer, ids[0] as { id: string; seller: string }, "200000")).ok).toBe(true);
    // Before the fix both of these were allowed: the raised deals counted on no day at all.
    for (const deal of ids.slice(1)) {
      expect(await raise(ctx, buyer, deal, "200000")).toEqual({
        ok: false,
        error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_DAILY_LIMIT", side: "buyer" }, { code: "OVER_LAUNCH_CAP_DAY" }] },
      });
    }
    // The platform's day is counted with the raised deal in it.
    const fresh = await proposeDeal(ctx, { userId: person() }, { idempotencyKey: key(), side: "buyer", counterpartyId: person(), terms: priced("200000") });
    expect(fresh).toEqual({ ok: false, error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] } });
  });

  it("raising last month's deals is checked against this month's limit", async () => {
    // 28 Feb 2027 and 1 Mar 2027, Addis time.
    clock.now = Date.UTC(2027, 1, 28, 9);
    const monthly: RuleSet = {
      ...tight,
      launchCaps: { perDeal: 200_000n, perDay: 10_000_000n },
      limits: { ...tight.limits, byLevel: { ...tight.limits.byLevel, L2: { maxDeal: 200_000n, daily: 300_000n, monthly: 400_000n } } },
      // The deals are agreed on the 28th and raised over the next days, so their time to pay is long enough for that.
      timers: { ...tight.timers, fundingHours: 24 * 7 },
    };
    const ctx = context({ ruleSets: [monthly] });
    const buyer = person();
    const ids = [await propose(ctx, buyer, "10000"), await propose(ctx, buyer, "10000"), await propose(ctx, buyer, "10000")];
    const [a, b, c] = ids as [{ id: string; seller: string }, { id: string; seller: string }, { id: string; seller: string }];
    clock.now = Date.UTC(2027, 2, 1, 9);
    expect((await raise(ctx, buyer, a, "200000")).ok).toBe(true);
    clock.now = Date.UTC(2027, 2, 2, 9);
    expect((await raise(ctx, buyer, b, "200000")).ok).toBe(true);
    clock.now = Date.UTC(2027, 2, 3, 9);
    expect(await raise(ctx, buyer, c, "200000")).toEqual({
      ok: false,
      error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_MONTHLY_LIMIT", side: "buyer" }] },
    });
  });

  it("changes of terms racing for the last room under the cap: only those that fit are kept", async () => {
    clock.now = START + 100 * DAY;
    const ctx = context({ ruleSets: [tight] });
    const buyers = [person(), person(), person()];
    const ids: { id: string; seller: string }[] = [];
    for (const buyer of buyers) ids.push(await propose(ctx, buyer, "10000"));
    clock.now = START + 101 * DAY;
    // Each change is made (a proposal again, counting for nothing); then the sellers accept at once, each passing the
    // early look and waiting, until all reach the exact check together.
    for (const [n, buyer] of buyers.entries())
      expect(
        (
          await requestTermsChange(
            ctx,
            { userId: buyer },
            { idempotencyKey: key(), dealId: (ids[n] as { id: string }).id, terms: priced("150000"), reason: "more" },
          )
        ).ok,
      ).toBe(true);
    const racing = context({ ruleSets: [tight], parties: gathering(3, () => {}) });
    const results = await Promise.all(ids.map((deal) => accept(ctx, deal.seller, deal.id, racing)));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] } }]);
  });
});

describe("finding 2: a deal is counted on its own day, even if the clock passes midnight while it waits", () => {
  it("six acceptances that reach the final check just after midnight still fit only three", async () => {
    const midnight = dayStart(START + 110 * DAY) + DAY;
    clock.now = midnight - 1_000;
    const plain = context({ ruleSets: [tight] });
    const deals: { id: string; seller: string }[] = [];
    for (let n = 0; n < 6; n += 1) {
      const seller = person();
      const made = await proposeDeal(plain, { userId: person() }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: priced("100000") });
      if (!made.ok) throw new Error(JSON.stringify(made.error));
      deals.push({ id: made.value.response.id, seller });
    }
    const ctx = context({
      ruleSets: [tight],
      parties: gathering(6, () => {
        clock.now = midnight + 1_000;
      }),
    });
    const results = await Promise.all(deals.map((deal) => accept(plain, deal.seller, deal.id, ctx)));
    // Before the fix all six were accepted: 6,000.00 on a day capped at 3,000.00.
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    const day = await db.app.query(
      "SELECT count(*)::int AS n FROM app.deals WHERE state = 'AGREED' AND terms_set_at >= to_timestamp($1 / 1000.0) AND terms_set_at < to_timestamp($2 / 1000.0)",
      [midnight - DAY, midnight],
    );
    expect(day.rows[0].n).toBe(3);
  });
});

describe("finding 3: the check that decides is in the decision records", () => {
  it("a deal keeps the exact count of the platform's day it was accepted under", async () => {
    clock.now = START + 120 * DAY;
    const ctx = context({ ruleSets: [tight] });
    const first = (await propose(ctx, person(), "100000")).id;
    const second = (await propose(ctx, person(), "50000")).id;
    const record = async (dealId: string) =>
      (await db.app.query("SELECT outcome, record -> 'inputs' AS inputs FROM app.decisions WHERE deal_id = $1 AND kind = 'platform_daily_cap'", [dealId])).rows;
    expect(await record(first)).toEqual([{ outcome: "allow", inputs: { todayWithThisDeal: { amount: "100000", currency: "ETB" } } }]);
    expect(await record(second)).toEqual([{ outcome: "allow", inputs: { todayWithThisDeal: { amount: "150000", currency: "ETB" } } }]);
  });
});

describe("findings 4 and 5: the worker's lanes", () => {
  it("a pass whose failure cannot be recorded still waits for the other lanes before it reports", async () => {
    clock.now = START + 130 * DAY;
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
    const broken = "019ad000-0000-7000-8000-00000000000a";
    const fine = "019ad000-0000-7000-8000-00000000000b";
    await publish(db.app, "test", "refund.send", { refundId: broken });
    await publish(db.app, "test", "refund.send", { refundId: fine });

    // A pool on which the first refund's handler throws, and recording that failure fails too, as when the
    // database goes away mid-pass. The second refund is handled normally (it is unknown, so it is done).
    const pool = new pg.Pool({ connectionString: db.appUri, max: 4 });
    let finished = 0;
    const failing = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes("FROM app.refunds r") && params?.[0] === broken) throw new Error("handler broke");
          if (sql.includes("failures = failures + 1")) throw new Error("database gone");
          const result = await target.query(sql, params);
          if (sql.includes("SET done_at = now()")) finished += 1;
          return result;
        };
      },
    }) as unknown as pg.Pool;
    await expect(processOutbox(context({ pool: failing }), { limit: 10, leaseSeconds: 60, retrySeconds: 0, concurrency: 2 })).rejects.toThrow("database gone");
    // By the time the pass reported, the other lane had finished its row.
    expect(finished).toBe(1);
    expect((await db.app.query("SELECT done_at IS NOT NULL AS done FROM app.outbox WHERE payload ->> 'refundId' = $1", [fine])).rows).toEqual([{ done: true }]);
    await pool.end();
  });

  it("a worker whose lease ran out while its handler failed for the last time neither sets the row aside nor raises the alert (review of #22)", async () => {
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
    const refundId = "019ad000-0000-7000-8000-00000000000d";
    const id = await publish(db.app, "test", "refund.send", { refundId });
    await db.owner.query("UPDATE app.outbox SET failures = $2 WHERE id = $1", [id, MAX_FAILURES - 1]);
    const pool = new pg.Pool({ connectionString: db.appUri, max: 2 });
    const overtaken = new Proxy(pool, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property, target);
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes("FROM app.refunds r")) {
            // While the handler runs, its lease runs out and another worker takes the row.
            await db.owner.query("UPDATE app.outbox SET lease = uuidv7() WHERE id = $1", [id]);
            throw new Error("handler broke");
          }
          return target.query(sql, params);
        };
      },
    }) as unknown as pg.Pool;
    expect(await processOutbox(context({ pool: overtaken }), { limit: 10, leaseSeconds: 60, retrySeconds: 0 })).toEqual({ handled: 0, deferred: 0, failed: 1 });
    expect((await db.app.query("SELECT dead_at FROM app.outbox WHERE id = $1", [id])).rows).toEqual([{ dead_at: null }]);
    expect((await db.app.query("SELECT 1 FROM app.outbox WHERE topic = 'worker.set_aside' AND payload ->> 'rowId' = $1", [id])).rows).toEqual([]);
    await pool.end();
  });

  it("a concurrency that is not a whole number above zero means one lane, and the worker uses at most half the pool", async () => {
    await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE done_at IS NULL");
    await publish(db.app, "test", "refund.send", { refundId: "019ad000-0000-7000-8000-00000000000c" });
    expect(await processOutbox(context(), { limit: 10, leaseSeconds: 60, retrySeconds: 0, concurrency: Number.NaN })).toEqual({
      handled: 1,
      deferred: 0,
      failed: 0,
    });
    expect(await takeOutbox(db.app, "test", 10, 60)).toEqual([]);
    expect([1, 2, 3, 10, 16, 100].map(workerConcurrency)).toEqual([1, 1, 1, 5, 8, 8]);
  });
});

describe("review of #196: what counts is the day and the rules of the agreement", () => {
  /** Room for one person's 3,000.00 a day, with the platform's day out of the way. */
  const roomy: RuleSet = { ...tight, launchCaps: { perDeal: 200_000n, perDay: 10_000_000n } };

  async function proposed(ctx: Context, buyer: string, amount: string): Promise<{ id: string; seller: string }> {
    const seller = person();
    const made = await proposeDeal(ctx, { userId: buyer }, { idempotencyKey: key(), side: "buyer", counterpartyId: seller, terms: priced(amount) });
    if (!made.ok) throw new Error(JSON.stringify(made.error));
    return { id: made.value.response.id, seller };
  }

  it("a deal proposed yesterday and accepted today counts on today, against today's room", async () => {
    clock.now = START + 130 * DAY;
    const ctx = context({ ruleSets: [tight] });
    const waiting = await proposed(ctx, person(), "150000");
    clock.now = START + 131 * DAY;
    expect((await accept(ctx, waiting.seller, waiting.id)).ok).toBe(true);
    const set = await db.app.query("SELECT terms_set_at >= to_timestamp($2 / 1000.0) AS today FROM app.deals WHERE id = $1", [waiting.id, dayStart(clock.now)]);
    expect(set.rows[0].today).toBe(true);
    // Had it counted on the day it was proposed, today would still have room for this one.
    const fresh = await proposeDeal(ctx, { userId: person() }, { idempotencyKey: key(), side: "buyer", counterpartyId: person(), terms: priced("200000") });
    expect(fresh).toEqual({ ok: false, error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] } });
  });

  it("two proposals that each fit alone: the second acceptance is refused, stays a proposal, and goes through the next day", async () => {
    clock.now = START + 140 * DAY;
    const ctx = context({ ruleSets: [roomy] });
    const buyer = person();
    const first = await proposed(ctx, buyer, "200000");
    const second = await proposed(ctx, buyer, "200000");
    expect((await accept(ctx, first.seller, first.id)).ok).toBe(true);
    expect(await accept(ctx, second.seller, second.id)).toEqual({
      ok: false,
      error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_DAILY_LIMIT", side: "buyer" }] },
    });
    expect((await getDeal(ctx, { userId: buyer }, second.id)).ok && (await getDeal(ctx, { userId: buyer }, second.id))).toMatchObject({
      value: { state: "PROPOSED" },
    });
    // The check that decided is kept for the deal that was agreed: an early answer at the proposal, the binding one at acceptance.
    const kept = await db.app.query("SELECT count(*)::int AS n FROM app.decisions WHERE deal_id = $1 AND kind = 'deal_limits' AND outcome = 'allow'", [
      first.id,
    ]);
    expect(kept.rows[0].n).toBe(2);
    clock.now = START + 141 * DAY;
    const later = await acceptTerms(ctx, { userId: second.seller }, { idempotencyKey: key(), dealId: second.id, version: 1 });
    expect(later.ok, JSON.stringify(later)).toBe(true);
  });

  it("proposals made under an older rule set are held to the limits in force on the day they are agreed", async () => {
    const monday = dayStart(START + 150 * DAY) + DAY;
    const older: RuleSet = { ...roomy, version: 1, effectiveFrom: 0 };
    const lowered: RuleSet = { ...tight, version: 2, effectiveFrom: monday };
    clock.now = monday - 3 * 3_600_000;
    const sunday = context({ ruleSets: [older] });
    const deals = [await proposed(sunday, person(), "150000"), await proposed(sunday, person(), "150000"), await proposed(sunday, person(), "150000")];
    clock.now = monday + 3_600_000;
    const ctx = context({ ruleSets: [older, lowered] });
    const [a, b, c] = deals as [{ id: string; seller: string }, { id: string; seller: string }, { id: string; seller: string }];
    expect((await accept(ctx, a.seller, a.id)).ok).toBe(true);
    expect((await accept(ctx, b.seller, b.id)).ok).toBe(true);
    // Under its own version the platform's day had room; under the one in force today it has none.
    expect(await accept(ctx, c.seller, c.id)).toEqual({ ok: false, error: { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] } });
    // The deal keeps its own version for everything else.
    const version = await db.app.query("SELECT rule_set_version FROM app.deals WHERE id = $1", [a.id]);
    expect(version.rows[0].rule_set_version).toBe(1);
  });
});
