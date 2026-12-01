import { randomUUID } from "node:crypto";
import { err, ok } from "@escrow/domain";
import { bufferToppedUp, post } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, value } from "../../test/kit.js";
import { allMigrations } from "../platform/migrations.js";
import { BOOKS_PAUSE_BY, checkBooks, watchBooks } from "./books.js";
import { acceptDelivery, markDelivered, payoutsPaused, sendPayout, setPayoutsPaused, settlePayout } from "./release-flow.js";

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
  it("find nothing wrong after whole deals, money held and paid out", async () => {
    await paidOut();
    await active();
    expect(await checkBooks(context())).toEqual({ broken: [], unchecked: [] });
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
    expect(found.broken[0]).toMatch(/^the provider's balance \(1 santim\) does not cover what is owed to customers \(\d+\): short by \d+$/);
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
    expect(found).toEqual({ broken: [], unchecked: ["coverage not checked: the provider's balance could not be read (UNAVAILABLE)"] });
    expect(said).toEqual(["LoggableError: books: coverage not checked: the provider's balance could not be read (UNAVAILABLE)"]);
    expect(await payoutsPaused(context())).toBe(false);
  });
});
