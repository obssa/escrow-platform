import { err, ok, type Result } from "@escrow/domain";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isRetryable, type Pool, transact } from "./db.js";
import { canonicalJson, idempotent, type Json, requestHash } from "./idempotency.js";
import { allMigrations } from "./migrations.js";
import {
  backoffSeconds,
  failedOnce,
  finish,
  forgetCallbackBodies,
  KEEP_CALLBACK_BODIES_DAYS,
  type OutboxMessage,
  publish,
  retryLater,
  setAside,
  setAsideCount,
  storeCallback,
  takeInbox,
  takeOutbox,
  waiting,
} from "./queue.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  await db.owner.query("CREATE TABLE public.notes (id integer PRIMARY KEY, body text NOT NULL)");
  await db.owner.query("GRANT SELECT, INSERT, UPDATE ON public.notes TO escrow_app");
});
afterAll(async () => {
  await db.close();
});

const notes = async (): Promise<number[]> => {
  const result = await db.app.query("SELECT id FROM public.notes ORDER BY id");
  return result.rows.map((r) => r.id);
};

describe("transactions", () => {
  it("commits when the work succeeds", async () => {
    const result = await transact(db.app, async (tx) => {
      await tx.query("INSERT INTO public.notes VALUES (1, 'kept')");
      return ok("done");
    });
    expect(result).toEqual({ ok: true, value: "done" });
    expect(await notes()).toContain(1);
  });

  it("rolls back when the work returns a failure", async () => {
    const result = await transact(db.app, async (tx): Promise<Result<never, string>> => {
      await tx.query("INSERT INTO public.notes VALUES (2, 'dropped')");
      return err("not allowed");
    });
    expect(result).toEqual({ ok: false, error: "not allowed" });
    expect(await notes()).not.toContain(2);
  });

  it("rolls back and passes the error on when the work throws", async () => {
    const attempt = transact(db.app, async (tx) => {
      await tx.query("INSERT INTO public.notes VALUES (3, 'dropped')");
      throw new Error("bug");
    });
    await expect(attempt).rejects.toThrow("bug");
    expect(await notes()).not.toContain(3);
  });

  it("runs the work again when PostgreSQL reports a conflict with another transaction", async () => {
    let runs = 0;
    const result = await transact(db.app, async (tx) => {
      runs += 1;
      await tx.query("INSERT INTO public.notes VALUES ($1, 'tried')", [100 + runs]);
      if (runs < 3) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      return ok(runs);
    });
    expect(result).toEqual({ ok: true, value: 3 });
    // The first two tries left nothing behind.
    expect((await notes()).filter((id) => id > 100)).toEqual([103]);
  });

  it("gives up after the allowed number of tries", async () => {
    let runs = 0;
    const attempt = transact(
      db.app,
      async () => {
        runs += 1;
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      },
      2,
    );
    await expect(attempt).rejects.toThrow("deadlock detected");
    expect(runs).toBe(2);
  });

  it("knows which errors are worth another try", () => {
    expect(isRetryable({ code: "40001" })).toBe(true);
    expect(isRetryable({ code: "40P01" })).toBe(true);
    expect(isRetryable({ code: "23505" })).toBe(false);
    expect(isRetryable({ code: 40001 })).toBe(false);
    expect(isRetryable(new Error("x"))).toBe(false);
    expect(isRetryable("40001")).toBe(false);
    expect(isRetryable(null)).toBe(false);
  });

  it("always gives the connection back, even when the connection itself is broken", async () => {
    for (let n = 0; n < 30; n += 1) {
      await expect(transact(db.app, () => Promise.reject(new Error("again")))).rejects.toThrow("again");
    }
    let released = 0;
    const broken: Pool = {
      query: () => Promise.reject(new Error("unused")),
      connect: () =>
        Promise.resolve({
          query: () => Promise.reject(new Error("connection lost")),
          release: () => {
            released += 1;
          },
          on: () => undefined,
          removeListener: () => undefined,
        }),
    };
    await expect(transact(broken, () => Promise.resolve(ok(1)))).rejects.toThrow("connection lost");
    expect(released).toBe(1);
  });

  it("throws away a connection whose transaction could not be rolled back, so nothing it set reaches the next borrower (review of #115)", async () => {
    const given: (Error | boolean | undefined)[] = [];
    const stuck: Pool = {
      query: () => Promise.reject(new Error("unused")),
      connect: () =>
        Promise.resolve({
          query: (sql: string) => (sql.startsWith("BEGIN") ? Promise.resolve({ rows: [], rowCount: 0 }) : Promise.reject(new Error("refused"))),
          release: (destroy?: Error | boolean) => {
            given.push(destroy);
          },
          on: () => undefined,
          removeListener: () => undefined,
        }),
    };
    await expect(transact(stuck, () => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed");
    expect(given).toHaveLength(1);
    expect(given[0]).toBeInstanceOf(Error);
  });

  it("passes on the server's own error as it is, and replaces only a bare one with the server's first reason", async () => {
    let listener: ((error: Error) => void) | undefined;
    const ended = (thrown: Error): Pool => ({
      query: () => Promise.reject(new Error("unused")),
      connect: () =>
        Promise.resolve({
          query: (sql: string) => {
            if (sql.startsWith("BEGIN")) return Promise.resolve({ rows: [], rowCount: 0 });
            listener?.(new Error("terminating connection due to administrator command"));
            listener?.(new Error("Connection terminated unexpectedly"));
            return Promise.reject(thrown);
          },
          release: () => undefined,
          on: (_event: "error", on: (error: Error) => void) => {
            listener = on;
          },
          removeListener: () => undefined,
        }),
    });
    const coded = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    await expect(transact(ended(coded), async (tx) => ok(await tx.query("SELECT 1")))).rejects.toBe(coded);
    const bare = new Error("Client has encountered a connection error and is not queryable");
    await expect(transact(ended(bare), async (tx) => ok(await tx.query("SELECT 1")))).rejects.toThrow(
      "the database ended the session: terminating connection due to administrator command",
    );
  });
});

describe("idempotency keys", () => {
  const request = (key: string, body: Json = { price: "5800000" }) => ({ scope: "user_1 POST /v1/deals", key, request: body });
  let made = 0;
  const makeDeal = async (): Promise<Result<{ dealId: string }, "LIMIT">> => {
    made += 1;
    return ok({ dealId: `deal_${made}` });
  };
  const run = (key: string, body?: Json) => transact(db.app, (tx) => idempotent(tx, request(key, body), makeDeal));

  it("carries out a request once and gives every repeat the same answer", async () => {
    const first = await run("key-1");
    const again = await run("key-1");
    expect(first).toEqual({ ok: true, value: { response: { dealId: "deal_1" }, replayed: false } });
    expect(again).toEqual({ ok: true, value: { response: { dealId: "deal_1" }, replayed: true } });
    expect(made).toBe(1);
  });

  it("treats the same request written in a different key order as the same request", async () => {
    await run("key-order", { a: "1", b: ["x", { d: null, c: true }] });
    const again = await run("key-order", { b: ["x", { c: true, d: null }], a: "1" });
    expect(again).toMatchObject({ ok: true, value: { replayed: true } });
  });

  it("refuses a key that was already used for a different request", async () => {
    const before = made;
    expect(await run("key-1", { price: "5800001" })).toEqual({ ok: false, error: { code: "IDEMPOTENCY_KEY_REUSED" } });
    expect(made).toBe(before);
  });

  it("keeps keys apart by scope", async () => {
    const other = await transact(db.app, (tx) => idempotent(tx, { scope: "user_2 POST /v1/deals", key: "key-1", request: { price: "1" } }, makeDeal));
    expect(other).toMatchObject({ ok: true, value: { replayed: false } });
  });

  it("stores nothing when the work fails, so the same key can be tried again", async () => {
    const failing = await transact(db.app, (tx) => idempotent(tx, request("key-fail"), async (): Promise<Result<{ dealId: string }, "LIMIT">> => err("LIMIT")));
    expect(failing).toEqual({ ok: false, error: "LIMIT" });
    expect(await run("key-fail")).toMatchObject({ ok: true, value: { replayed: false } });
  });

  it("refuses a missing, overlong or unprintable key", async () => {
    for (const key of ["", "k".repeat(201), "has space", "tab\there", "ክፍያ"]) {
      expect(await run(key)).toEqual({ ok: false, error: { code: "IDEMPOTENCY_KEY_INVALID" } });
    }
    const noScope = await transact(db.app, (tx) => idempotent(tx, { scope: "", key: "k", request: null }, makeDeal));
    expect(noScope).toEqual({ ok: false, error: { code: "IDEMPOTENCY_KEY_INVALID" } });
  });

  it("ten copies of one request arriving together are carried out once", async () => {
    const before = made;
    const results = await Promise.all(Array.from({ length: 10 }, () => run("key-burst")));
    const answers = results.map((r) => (r.ok ? r.value : null));
    expect(made).toBe(before + 1);
    expect(answers.filter((a) => a?.replayed === false)).toHaveLength(1);
    expect(new Set(answers.map((a) => a?.response.dealId)).size).toBe(1);
  });

  it("asks for another try when it cannot yet see a copy that is running elsewhere", async () => {
    // A transaction that took its snapshot before another copy committed, and so cannot see it.
    const early = await db.app.connect();
    try {
      await early.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await early.query("SELECT 1 FROM app.idempotency_keys LIMIT 1");
      await run("key-unseen");
      expect(await sqlStateOf(idempotent(early, request("key-unseen"), makeDeal))).toBe("40001");
    } finally {
      await early.query("ROLLBACK");
      early.release();
    }
  });

  it("asks for another try, rather than guessing, if the key is taken but its row cannot be read", async () => {
    // PostgreSQL normally reports this conflict itself (the test above). This is the guard for the case where it does not.
    const seesNothing = { query: () => Promise.resolve({ rows: [] }) };
    const attempt = idempotent(seesNothing, request("key-ghost"), makeDeal);
    await expect(attempt).rejects.toThrow("in use by a concurrent request");
    expect(isRetryable(await attempt.catch((error: unknown) => error))).toBe(true);
  });

  it("writes canonical text and a stable fingerprint", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson(null)).toBe("null");
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
    expect(requestHash({ a: 1 })).not.toBe(requestHash({ a: 2 }));
    expect(requestHash({})).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the outbox", () => {
  const drain = async (): Promise<void> => {
    for (const message of await takeOutbox(db.app, "test", 1_000, 60)) await finish(db.app, "outbox", message);
  };
  const only = async (lease: number): Promise<OutboxMessage> => {
    const taken = await takeOutbox(db.app, "test", 10, lease);
    expect(taken).toHaveLength(1);
    return taken[0] as OutboxMessage;
  };

  it("work published in a transaction that rolls back is never seen", async () => {
    await transact(db.app, async (tx): Promise<Result<never, string>> => {
      await publish(tx, "test", "payout.send", { payoutId: "po_never" });
      return err("changed my mind");
    });
    expect(await waiting(db.app, "outbox")).toBe(0);
    expect(await takeOutbox(db.app, "test", 10, 60)).toEqual([]);
  });

  it("work published in a transaction that commits is handed to exactly one worker", async () => {
    const id = unwrapOk(await transact(db.app, async (tx) => ok(await publish(tx, "test", "payout.send", { payoutId: "po_1" }))));
    const taken = await takeOutbox(db.app, "test", 10, 60);
    expect(taken).toEqual([
      { id, lease: expect.stringMatching(/^[0-9a-f-]{36}$/), topic: "payout.send", payload: { payoutId: "po_1" }, attempts: 1, failures: 0, trace: null },
    ]);
    // Held by the first worker, so a second worker gets nothing.
    expect(await takeOutbox(db.app, "test", 10, 60)).toEqual([]);
    expect(await finish(db.app, "outbox", taken[0] as OutboxMessage)).toBe(true);
    expect(await waiting(db.app, "outbox")).toBe(0);
    expect(await takeOutbox(db.app, "test", 10, 0)).toEqual([]);
  });

  it("a message whose worker died is taken again when the lease runs out", async () => {
    const id = await publish(db.app, "test", "payout.send", { payoutId: "po_2" });
    expect((await takeOutbox(db.app, "test", 10, 0)).map((m) => m.attempts)).toEqual([1]);
    const second = await takeOutbox(db.app, "test", 10, 60);
    expect(second.map((m) => [m.id, m.attempts])).toEqual([[id, 2]]);
    await finish(db.app, "outbox", second[0] as OutboxMessage);
  });

  it("a worker whose lease ran out can no longer finish, retry or set aside the row another worker now holds (review of #22)", async () => {
    const id = await publish(db.app, "test", "payout.send", { payoutId: "po_stale" });
    const slow = await only(0);
    const current = await only(60);
    expect(current.lease).not.toBe(slow.lease);
    expect(await finish(db.app, "outbox", slow)).toBe(false);
    expect(await retryLater(db.app, "outbox", slow, "X", 0)).toBe(false);
    expect(await failedOnce(db.app, "outbox", slow, "X", 0)).toBe(false);
    expect(await setAside(db.app, "outbox", slow, "X")).toBe(false);
    const row = await db.app.query("SELECT done_at, dead_at, failures, claimed_until IS NOT NULL AS held FROM app.outbox WHERE id = $1", [id]);
    expect(row.rows[0]).toEqual({ done_at: null, dead_at: null, failures: 0, held: true });
    expect(await finish(db.app, "outbox", current)).toBe(true);
    // Once finished, the token is spent too.
    expect(await finish(db.app, "outbox", current)).toBe(false);
  });

  it("a failed message waits before it is tried again, and keeps the error code", async () => {
    const id = await publish(db.app, "test", "payout.send", { payoutId: "po_3" });
    const first = await only(60);
    expect(await retryLater(db.app, "outbox", first, "PROVIDER_UNAVAILABLE", 3_600)).toBe(true);
    expect(await takeOutbox(db.app, "test", 10, 60)).toEqual([]);
    expect(await waiting(db.app, "outbox")).toBe(1);

    await db.owner.query("UPDATE app.outbox SET available_at = now() WHERE id = $1", [id]);
    const second = await only(60);
    expect(await retryLater(db.app, "outbox", second, "X".repeat(900), 0)).toBe(true);
    const again = await takeOutbox(db.app, "test", 10, 60);
    expect(again.map((m) => m.attempts)).toEqual([3]);
    const stored = await db.app.query("SELECT length(last_error) AS n FROM app.outbox WHERE id = $1", [id]);
    expect(stored.rows[0].n).toBe(500);
    await finish(db.app, "outbox", again[0] as OutboxMessage);
  });

  it("five workers taking at the same moment never get the same message, and get them oldest first", async () => {
    await drain();
    const ids: string[] = [];
    for (let n = 0; n < 50; n += 1) ids.push(await publish(db.app, "test", "note", { n }));
    const batches = await Promise.all(Array.from({ length: 5 }, () => takeOutbox(db.app, "test", 20, 60)));
    const taken = batches.flat();
    expect(taken).toHaveLength(50);
    expect(new Set(taken.map((m) => m.id)).size).toBe(50);
    expect(taken.map((m) => m.id).sort()).toEqual([...ids].sort());
    for (const batch of batches) expect(batch.map((m) => m.id)).toEqual(batch.map((m) => m.id).sort());
    await Promise.all(taken.map((message) => finish(db.app, "outbox", message)));
    expect(await waiting(db.app, "outbox")).toBe(0);
  });
});

describe("work belongs to one mode, and a row that keeps failing goes to a person (independent review, 29 Nov 2026)", () => {
  it("a live worker never takes test work, nor the reverse", async () => {
    const testId = await publish(db.app, "test", "payout.send", { payoutId: "po_test" });
    const liveId = await publish(db.app, "live", "payout.send", { payoutId: "po_live" });
    const live = await takeOutbox(db.app, "live", 10, 60);
    const test = await takeOutbox(db.app, "test", 10, 60);
    expect(live.map((m) => m.id)).toEqual([liveId]);
    expect(test.map((m) => m.id)).toEqual([testId]);
    for (const message of [...live, ...test]) await finish(db.app, "outbox", message);
  });

  it("the wait after a failure doubles each time, up to an hour", () => {
    expect([0, 1, 2, 3].map((n) => backoffSeconds(n, 5))).toEqual([5, 10, 20, 40]);
    expect(backoffSeconds(20, 5)).toBe(3_600);
  });

  it("a failure is counted and the row comes back later; a row set aside never comes back", async () => {
    const id = await publish(db.app, "test", "payout.send", { payoutId: "po_failing" });
    const first = await takeOutbox(db.app, "test", 10, 60);
    expect(await failedOnce(db.app, "outbox", first[0] as OutboxMessage, "ERROR_X", 0)).toBe(true);
    const again = await takeOutbox(db.app, "test", 10, 60);
    expect(again.map((m) => [m.id, m.failures])).toEqual([[id, 1]]);
    expect(await setAside(db.app, "outbox", again[0] as OutboxMessage, "ERROR_X")).toBe(true);
    expect(await takeOutbox(db.app, "test", 10, 0)).toEqual([]);
    expect(await setAsideCount(db.app, "outbox")).toBe(1);
    expect(await waiting(db.app, "outbox")).toBe(0);
  });
});

describe("the callback inbox", () => {
  const body = new TextEncoder().encode('{"event_id":"evt_1","kind":"collection","reference":"pay_1"}');
  const callback = { eventId: "evt_1", kind: "collection", reference: "pay_1" } as const;

  it("stores a callback once, however many times it arrives", async () => {
    expect(await storeCallback(db.app, "sim", callback, body)).toBe(true);
    expect(await storeCallback(db.app, "sim", callback, body)).toBe(false);
    expect(await storeCallback(db.app, "sim", callback, body)).toBe(false);
    expect(await waiting(db.app, "inbox")).toBe(1);
  });

  it("keeps the raw bytes exactly as they arrived", async () => {
    const stored = await db.app.query("SELECT raw_body FROM app.inbox WHERE event_id = 'evt_1'");
    expect(new Uint8Array(stored.rows[0].raw_body)).toEqual(body);
  });

  it("forgets the bytes 30 days after a callback was handled, never before it is handled nor while set aside (audit S6)", async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    const add = async (eventId: string, doneDaysAgo: number | null, setAside = false) => {
      await storeCallback(db.app, "forget", { eventId, kind: "collection", reference: `ref_${eventId}` }, body);
      // Set aside as setAside() does it: done and dead at once (review of #200).
      await db.owner.query("UPDATE app.inbox SET done_at = $2, dead_at = $3 WHERE provider = 'forget' AND event_id = $1", [
        eventId,
        doneDaysAgo === null ? null : daysAgo(doneDaysAgo),
        setAside && doneDaysAgo !== null ? daysAgo(doneDaysAgo) : null,
      ]);
    };
    await add("old", KEEP_CALLBACK_BODIES_DAYS + 1);
    await add("recent", KEEP_CALLBACK_BODIES_DAYS - 1);
    await add("waiting", null);
    await add("set_aside", KEEP_CALLBACK_BODIES_DAYS + 10, true);
    expect(await forgetCallbackBodies(db.app, Date.now(), 1_000)).toBe(1);
    expect(await forgetCallbackBodies(db.app, Date.now(), 1_000)).toBe(0);
    const kept = await db.owner.query("SELECT event_id, raw_body IS NOT NULL AS kept, reference FROM app.inbox WHERE provider = 'forget' ORDER BY event_id");
    expect(kept.rows).toEqual([
      { event_id: "old", kept: false, reference: "ref_old" },
      { event_id: "recent", kept: true, reference: "ref_recent" },
      { event_id: "set_aside", kept: true, reference: "ref_set_aside" },
      { event_id: "waiting", kept: true, reference: "ref_waiting" },
    ]);
    // A callback not yet handled, or set aside, keeps its bytes, whoever asks.
    for (const eventId of ["waiting", "set_aside"])
      await expect(db.owner.query("UPDATE app.inbox SET raw_body = NULL WHERE provider = 'forget' AND event_id = $1", [eventId])).rejects.toThrow(
        /inbox_body_kept_until_done/,
      );
    await db.owner.query("DELETE FROM app.inbox WHERE provider = 'forget'");
  });

  it("treats the same event id from another provider as a different callback", async () => {
    expect(await storeCallback(db.app, "other", callback, body)).toBe(true);
  });

  it("hands each stored callback to one worker, which marks it done", async () => {
    // Each worker takes only its own provider's callbacks.
    const sim = await takeInbox(db.app, "sim", 10, 60);
    const other = await takeInbox(db.app, "other", 10, 60);
    expect(sim.map((m) => ({ ...m, id: "", lease: "" }))).toEqual([
      { id: "", lease: "", provider: "sim", eventId: "evt_1", kind: "collection", reference: "pay_1", attempts: 1, failures: 0, trace: null },
    ]);
    expect(other.map((m) => m.provider)).toEqual(["other"]);
    const taken = [...sim, ...other];
    expect(await takeInbox(db.app, "sim", 10, 60)).toEqual([]);
    for (const message of taken) await finish(db.app, "inbox", message);
    expect(await waiting(db.app, "inbox")).toBe(0);
    // Done, but still on record: a repeat is still recognised.
    expect(await storeCallback(db.app, "sim", callback, body)).toBe(false);
  });

  it("refuses a kind it does not know", async () => {
    const odd = { eventId: "evt_2", kind: "gift", reference: "pay_1" } as unknown as typeof callback;
    expect(await sqlStateOf(storeCallback(db.app, "sim", odd, body))).toBe("23514");
  });
});

describe("what the application may not do", () => {
  it("cannot delete from these tables", async () => {
    for (const table of ["app.idempotency_keys", "app.outbox", "app.inbox"]) {
      expect(await sqlStateOf(db.app.query(`DELETE FROM ${table}`))).toBe("42501");
      expect(await sqlStateOf(db.app.query(`TRUNCATE ${table}`))).toBe("42501");
    }
  });
});

function unwrapOk<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error("expected a success");
  return result.value;
}
