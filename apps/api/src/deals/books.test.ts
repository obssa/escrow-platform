import { randomUUID } from "node:crypto";
import { err, ok } from "@escrow/domain";
import { bufferToppedUp, customerLiabilities, post } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { BOOKS_PAUSE_BY, BOOKS_STATEMENT, checkBooks, newBooksWatch, watchBooks, withLongReads } from "./books.js";
import { acceptDelivery, markDelivered, payoutsPaused, requeuePayout, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";

/** The books' standing checks, and the pause they switch on (docs/03, section 2.3; security review, 1 Dec 2026). */

let db: TestDatabase;
const kit = createKit(() => db);
const { sim, clock, context, active, key } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  // Our own operating buffer at the provider, as the sandbox and live operations keep: it covers the provider's
  // charges, which it keeps out of what it collects (without it the books are, rightly, short).
  const buffer = { amount: 100_000_000n, currency: "ETB" as const };
  value(await post(db.app, value(bufferToppedUp({ transferId: randomUUID(), provider: sim.code, amount: buffer }))));
  sim.topUp(buffer);
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  clock.now = START;
  await setPayoutsPaused(context(), "test", false);
});

/** One whole deal: paid, delivered, accepted, paid out and settled. */
async function paidOut(): Promise<void> {
  const deal = await active();
  value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
  value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
  const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0]?.id as string;
  expect(await sendPayout(context(), payoutId)).toBe("submitted");
  sim.processOutgoing();
  expect(await settlePayout(context(), payoutId)).toBe("confirmed");
}

const problems = () => {
  const said: string[] = [];
  return { said, tell: { problem: (error: Error) => said.push(`${error.name}: ${error.message}`) } };
};

describe("the books' checks", () => {
  it("read the whole journal on a connection of their own with 10 minutes a statement, then give it back as it was (review of #199)", async () => {
    const pool = new pg.Pool({ connectionString: db.appUri, max: 1 });
    try {
      // The login's own limit, as infra/local/init.sql sets it.
      expect((await pool.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("30s");
      const inside = await withLongReads(pool, async (one) => (await one.query("SHOW statement_timeout")).rows[0] as { statement_timeout: string });
      expect(inside.statement_timeout).toBe(BOOKS_STATEMENT);
      expect((await pool.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("30s");
      // A failure inside is passed on, and the connection is still given back with the login's limit.
      await expect(withLongReads(pool, (one) => one.query("SELECT 1/0"))).rejects.toThrow(/division by zero/);
      expect((await pool.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("30s");
    } finally {
      await pool.end();
    }
  });

  it("find nothing wrong after whole deals, money held and paid out", async () => {
    await paidOut();
    await active();
    expect(await checkBooks(context())).toEqual({ broken: [], found: { items: [], trialBalance: 0n, shortfall: 0n }, unchecked: [] });
    const { said, tell } = problems();
    await watchBooks(context(), tell);
    expect(said).toEqual([]);
    expect(await payoutsPaused(context())).toBe(false);
  });

  it("pause payouts at once when the provider's balance does not cover what is owed to customers, and say why", async () => {
    await active();
    const short = context({ provider: kit.providerLike({ getBalance: () => Promise.resolve(ok({ available: { amount: 1n, currency: "ETB" as const } })) }) });
    const found = await checkBooks(short);
    expect(found.broken).toHaveLength(1);
    expect(found.broken[0]).toMatch(
      /^the provider's balance \(1 santim, and \d+ in transfers in hand\) does not cover what is owed to customers \(\d+\): short by \d+$/,
    );
    const { said, tell } = problems();
    await watchBooks(short, tell);
    expect(await payoutsPaused(context())).toBe(true);
    const switched = await db.app.query("SELECT is_on, changed_by FROM app.switch_events WHERE name = 'payouts_paused' ORDER BY at DESC, id DESC LIMIT 1");
    expect(switched.rows[0]).toEqual({ is_on: true, changed_by: BOOKS_PAUSE_BY });
    expect(said).toEqual([`LoggableError: books: payouts paused: ${found.broken[0]}`]);
    // Still wrong next time: it stays paused, and is said again. Only a person switches payouts on.
    await watchBooks(short, tell);
    expect(said[1]).toMatch(/^LoggableError: books: payouts stay paused: /);
  });

  it("pause payouts when an entry was changed after it was written", async () => {
    await paidOut();
    const posting = (await db.owner.query("SELECT entry_id, line FROM ledger.postings ORDER BY entry_id DESC, line LIMIT 1")).rows[0] as {
      entry_id: string;
      line: number;
    };
    await db.owner.query("BEGIN");
    await db.owner.query("SET LOCAL session_replication_role = replica");
    await db.owner.query("UPDATE ledger.postings SET amount = amount + 1 WHERE entry_id = $1 AND line = $2", [posting.entry_id, posting.line]);
    await db.owner.query("COMMIT");
    try {
      const { said, tell } = problems();
      const found = await watchBooks(context(), tell);
      expect(found.broken.join("; ")).toContain(`entries changed after they were written: ${posting.entry_id}`);
      expect(found.broken.join("; ")).toContain("entries that do not balance");
      expect(await payoutsPaused(context())).toBe(true);
      expect(said[0]).toMatch(/^LoggableError: books: payouts paused: /);
    } finally {
      await db.owner.query("BEGIN");
      await db.owner.query("SET LOCAL session_replication_role = replica");
      await db.owner.query("UPDATE ledger.postings SET amount = amount - 1 WHERE entry_id = $1 AND line = $2", [posting.entry_id, posting.line]);
      await db.owner.query("COMMIT");
    }
    expect((await checkBooks(context())).broken).toEqual([]);
  });

  it("say when coverage could not be checked, without pausing anything", async () => {
    const down = context({ provider: kit.providerLike({ getBalance: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    const { said, tell } = problems();
    const found = await watchBooks(down, tell);
    expect(found).toEqual({
      broken: [],
      found: { items: [], trialBalance: 0n, shortfall: 0n },
      unchecked: ["coverage not checked: the provider's balance could not be read (UNAVAILABLE)"],
    });
    expect(said).toEqual(["LoggableError: books: coverage not checked: the provider's balance could not be read (UNAVAILABLE)"]);
    expect(await payoutsPaused(context())).toBe(false);
  });
});

describe("review of the security fixes: the books' coverage and a person's decision", () => {
  const inTransit = async (): Promise<bigint> =>
    BigInt(
      (
        await db.app.query(
          "SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0)::text AS n FROM ledger.postings WHERE account_kind IN ('payout_in_transit', 'refund_in_transit')",
        )
      ).rows[0]?.n as string,
    );
  const reporting = (amount: bigint) =>
    context({ provider: kit.providerLike({ getBalance: () => Promise.resolve(ok({ available: { amount, currency: "ETB" as const } })) }) });

  it("counts a payout in hand at the provider towards what is owed, so a payout on its way is not a shortfall", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0]?.id as string;
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const owed = await customerLiabilities(db.app);
    const inHand = await inTransit();
    expect(inHand).toBeGreaterThan(0n);
    // The provider shows what it holds without the payouts it has taken in hand: exactly enough is covered.
    expect((await checkBooks(reporting(owed - inHand))).broken).toEqual([]);
    expect((await checkBooks(reporting(owed - inHand - 1n))).broken[0]).toMatch(/short by 1$/);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("does not pause again for what a person looked at and allowed payouts despite; something new pauses", async () => {
    const owed = await customerLiabilities(db.app);
    const watch = newBooksWatch();
    const { said, tell } = problems();
    await watchBooks(reporting(1n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
    // A person looks, and allows payouts again.
    await setPayoutsPaused(context(), "finance_1", false);
    await watchBooks(reporting(1n), tell, watch);
    expect(await payoutsPaused(context())).toBe(false);
    expect(said.at(-1)).toMatch(/^LoggableError: books: payouts allowed by a person while still: /);
    // Money moves, so the figures change, but the shortfall is no larger: the decision stands (review of #113).
    await watchBooks(reporting(2n), tell, watch);
    expect(await payoutsPaused(context())).toBe(false);
    // A larger shortfall is new: paused again.
    await watchBooks(reporting(0n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
    // Once the books are right, a later problem pauses even if it reads the same as before.
    await setPayoutsPaused(context(), "finance_1", false);
    await watchBooks(reporting(owed + 100_000_000_000n), tell, watch);
    await watchBooks(reporting(2n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
  });

  it("keeps what the ledger found when the provider's answer fails outright", async () => {
    const throwing = context({ provider: kit.providerLike({ getBalance: () => Promise.reject(new Error("socket hang up")) }) });
    expect(await checkBooks(throwing)).toEqual({
      broken: [],
      found: { items: [], trialBalance: 0n, shortfall: 0n },
      unchecked: ["coverage not checked: the provider's balance could not be read (UNAVAILABLE)"],
    });
  });
});

describe("review of #113: what is in the provider's hands, and whose decision a pause is", () => {
  const reporting = (amount: bigint) =>
    context({ provider: kit.providerLike({ getBalance: () => Promise.resolve(ok({ available: { amount, currency: "ETB" as const } })) }) });

  it("does not take a person's own pause for a look at the books: once they switch payouts on, the books pause", async () => {
    const watch = newBooksWatch();
    const { said, tell } = problems();
    await setPayoutsPaused(context(), "finance_1", true);
    await watchBooks(reporting(1n), tell, watch);
    expect(said.at(-1)).toMatch(/^LoggableError: books: payouts stay paused: /);
    await setPayoutsPaused(context(), "finance_1", false);
    await watchBooks(reporting(1n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
    expect(said.at(-1)).toMatch(/^LoggableError: books: payouts paused: /);
  });

  it("says when the coverage check itself fails, naming only the error's code", async () => {
    // The coverage query fails, on the pool and on a connection taken from it (the checks run on their own, #199).
    const breaking = <T extends object>(on: T): T =>
      new Proxy(on, {
        get(target, property) {
          if (property === "query")
            return (text: string, values?: unknown[]) =>
              text.includes("app.payouts o")
                ? Promise.reject(Object.assign(new Error("relation app.payouts is gone"), { code: "42P01" }))
                : (target as unknown as pg.Pool).query(text, values);
          if (property === "connect") return async () => breaking(await (target as unknown as pg.Pool).connect());
          const member: unknown = Reflect.get(target, property, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    const failing = breaking(db.app);
    expect(await checkBooks({ ...reporting(1n), pool: failing })).toEqual({
      broken: [],
      found: { items: [], trialBalance: 0n, shortfall: 0n },
      unchecked: ["coverage not checked: Error 42P01"],
    });
  });

  it("does not count an earlier attempt's answer for a requeued payout the provider has not taken (review of #116)", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0]?.id as string;
    // Taken by the provider, then failed by it, then requeued by a person.
    sim.faults.transfers = "fail";
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("failed");
    sim.faults.transfers = "succeed";
    value(await requeuePayout(context(), "finance_1", { idempotencyKey: key(), payoutId, reason: "PROVIDER_ISSUE_RESOLVED" }));
    // The new attempt gets no answer: the provider does not hold it, so it is still in its balance.
    const silent = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    expect(await sendPayout(silent, payoutId)).toBe("retry");
    const owed = await customerLiabilities(db.app);
    expect((await checkBooks(reporting(owed - 1n))).broken[0]).toMatch(/and 0 in transfers in hand.*short by 1$/);
    // Taken this time: now it is in the provider's hands.
    clock.now += 3_600_000;
    expect(await sendPayout(context(), payoutId)).toBe("submitted");
    const amount = BigInt((await db.app.query("SELECT amount::text AS a FROM app.payouts WHERE id = $1", [payoutId])).rows[0]?.a as string);
    expect((await checkBooks(reporting(owed - amount))).broken).toEqual([]);
    sim.processOutgoing();
    // Settled under its current reference: its first, given up, is asked about as itself.
    const current = (await db.app.query("SELECT retry_reference::text AS r FROM app.payouts WHERE id = $1", [payoutId])).rows[0]?.r as string;
    expect(await settlePayout(context(), current)).toBe("confirmed");
    expect((await db.app.query("SELECT state FROM app.payouts WHERE id = $1", [payoutId])).rows[0]?.state).toBe("CONFIRMED");
  });

  it("counts a transfer the provider says it has, though its answer to the request was lost (review of #116)", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0]?.id as string;
    // The provider takes it, but its answer is a refusal for a reference it already has.
    const lost = context({
      provider: kit.providerLike({
        createTransfer: async (input) => {
          await sim.createTransfer(input);
          return err({ code: "REFERENCE_REUSED" as const });
        },
      }),
    });
    expect(await sendPayout(lost, payoutId)).toBe("submitted");
    const owed = await customerLiabilities(db.app);
    const amount = BigInt((await db.app.query("SELECT amount::text AS a FROM app.payouts WHERE id = $1", [payoutId])).rows[0]?.a as string);
    expect((await checkBooks(reporting(owed - amount))).broken).toEqual([]);
    sim.processOutgoing();
    expect(await settlePayout(context(), payoutId)).toBe("confirmed");
  });

  it("pauses again when a person allowed it while the books were short by less than they became (review of #116)", async () => {
    const owed = await customerLiabilities(db.app);
    const watch = newBooksWatch();
    const { said, tell } = problems();
    await watchBooks(reporting(owed - 10n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
    // While paused, it grows; that is said, but is not what the person read when the books paused.
    await watchBooks(reporting(owed - 1000n), tell, watch);
    expect(said.at(-1)).toMatch(/^LoggableError: books: payouts stay paused: .*short by 1000$/);
    await setPayoutsPaused(context(), "finance_1", false);
    await watchBooks(reporting(owed - 10n), tell, watch);
    expect(await payoutsPaused(context())).toBe(false);
    await watchBooks(reporting(owed - 1000n), tell, watch);
    expect(await payoutsPaused(context())).toBe(true);
  });

  it("pauses again for another changed entry, though a person allowed payouts despite the first (review of #116)", async () => {
    await paidOut();
    const entries = (await db.owner.query("SELECT DISTINCT entry_id FROM ledger.postings ORDER BY entry_id DESC LIMIT 2")).rows.map(
      (row) => row.entry_id as string,
    );
    const change = async (entry: string, by: number) => {
      await db.owner.query("BEGIN");
      await db.owner.query("SET LOCAL session_replication_role = replica");
      await db.owner.query(
        "UPDATE ledger.postings SET amount = amount + $2 WHERE entry_id = $1 AND line = (SELECT min(line) FROM ledger.postings WHERE entry_id = $1)",
        [entry, by],
      );
      await db.owner.query("COMMIT");
    };
    const [first, second] = entries as [string, string];
    const watch = newBooksWatch();
    const { tell } = problems();
    await change(first, 1);
    try {
      await watchBooks(context(), tell, watch);
      expect(await payoutsPaused(context())).toBe(true);
      await setPayoutsPaused(context(), "finance_1", false);
      await watchBooks(context(), tell, watch);
      expect(await payoutsPaused(context())).toBe(false);
      // Another entry, changed by the same amount: the kind of problem is the same, but the entry is new.
      await change(second, -1);
      try {
        const found = await watchBooks(context(), tell, watch);
        expect(found.found.items).toContain(`tampered:${second}`);
        expect(await payoutsPaused(context())).toBe(true);
      } finally {
        await change(second, 1);
      }
    } finally {
      await change(first, -1);
    }
    expect((await checkBooks(context())).broken).toEqual([]);
  });

  // Last: it leaves a payout the provider never answered for.
  it("counts only transfers the provider has taken: one it never answered for is still in its balance", async () => {
    const deal = await active();
    value(await markDelivered(context(), { userId: deal.seller }, { idempotencyKey: key(), dealId: deal.deal.id }));
    value(await acceptDelivery(context(), { userId: deal.buyer }, { idempotencyKey: key(), dealId: deal.deal.id }));
    const payoutId = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [deal.deal.id])).rows[0]?.id as string;
    const silent = context({ provider: kit.providerLike({ createTransfer: () => Promise.resolve(err({ code: "UNAVAILABLE" as const })) }) });
    expect(await sendPayout(silent, payoutId)).toBe("retry");
    // Booked as on its way, but the provider holds it still: a balance one santim short of what is owed is short.
    const booked = (await db.app.query("SELECT amount::text AS amount FROM app.payouts WHERE id = $1", [payoutId])).rows[0]?.amount as string;
    expect(BigInt(booked)).toBeGreaterThan(0n);
    const owed = await customerLiabilities(db.app);
    expect((await checkBooks(reporting(owed - 1n))).broken[0]).toMatch(/and 0 in transfers in hand.*short by 1$/);
    expect((await checkBooks(reporting(owed))).broken).toEqual([]);
  });
});
