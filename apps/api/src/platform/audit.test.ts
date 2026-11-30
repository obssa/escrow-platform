import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AUDIT_STALL_MS, auditHead, checkAudit, newAuditWatch, pendingAudit, sealAudit, verifyAudit, watchAudit } from "./audit.js";
import { allMigrations } from "./migrations.js";

/** The hash-chained audit log (docs/02, section 3; docs/04, threat 7). */

let db: TestDatabase;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

const record = (db: pg.Pool | pg.Client, by: string) =>
  db.query("INSERT INTO app.switch_events (name, is_on, changed_by, at) VALUES ('payouts_paused', false, $1, now()) RETURNING id", [by]);

/**
 * Seals until `count` more records are sealed. Sealing waits for every older transaction on the database server to end,
 * and other test files run their own transactions at the same time, so it may take a few rounds.
 */
async function sealExpecting(count: number): Promise<number> {
  let sealed = 0;
  const until = Date.now() + 50_000;
  while (sealed < count && Date.now() < until) {
    sealed += (await sealAudit(db.app, 1_000)).sealed;
    if (sealed < count) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return sealed;
}

/** As the database's owner with the guards switched off: what only a tampering owner could do. */
async function unguarded(sql: string, params: unknown[] = []): Promise<void> {
  await db.owner.query("BEGIN");
  await db.owner.query("SET LOCAL session_replication_role = replica");
  await db.owner.query(sql, params);
  await db.owner.query("COMMIT");
}

/** Seals every record there is. */
async function sealAll(): Promise<void> {
  const left = async () =>
    Number(
      (await db.app.query("SELECT count(*) AS n FROM app.switch_events s WHERE NOT EXISTS (SELECT 1 FROM audit.seals x WHERE x.row_id = s.id)")).rows[0]?.n,
    );
  await sealExpecting(await left());
}

describe("the audit log", { timeout: 120_000 }, () => {
  beforeEach(async () => {
    await sealAll();
    expect(await verifyAudit(db.app)).toEqual([]);
  }, 120_000);

  it("seals every committed record once, in order, into one chain whose head is the last seal", async () => {
    const before = await auditHead(db.app);
    await record(db.app, "staff_a");
    await record(db.app, "staff_b");
    expect(await sealExpecting(2)).toBe(2);
    const head = await auditHead(db.app);
    expect(head.seals).toBe(before.seals + 2);
    const last = await db.app.query("SELECT hash, prev_hash FROM audit.seals ORDER BY id DESC LIMIT 2");
    expect(head.hash).toBe(last.rows[0]?.hash);
    expect(last.rows[0]?.prev_hash).toBe(last.rows[1]?.hash);
    expect((await sealAudit(db.app, 1_000)).sealed).toBe(0);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("shows a record changed or deleted afterwards, even by the database's owner", async () => {
    const changed = (await record(db.app, "staff_c")).rows[0]?.id as string;
    const gone = (await record(db.app, "staff_d")).rows[0]?.id as string;
    await sealAll();
    const saved = (await db.owner.query("SELECT to_jsonb(s) AS r FROM app.switch_events s WHERE id = $1", [gone])).rows[0]?.r;
    // The records refuse it, even for the owner; only with the guards switched off can it be done, and then it shows.
    await expect(db.owner.query("UPDATE app.switch_events SET changed_by = 'someone_else' WHERE id = $1", [changed])).rejects.toThrow(/only added/);
    await expect(db.owner.query("DELETE FROM app.switch_events WHERE id = $1", [gone])).rejects.toThrow(/only added/);
    await unguarded("UPDATE app.switch_events SET changed_by = 'someone_else' WHERE id = $1", [changed]);
    await unguarded("DELETE FROM app.switch_events WHERE id = $1", [gone]);
    const problems = await verifyAudit(db.app);
    expect(problems.some((p) => p.includes(changed) && p.includes("was changed"))).toBe(true);
    expect(problems.some((p) => p.includes(gone) && p.includes("is gone"))).toBe(true);
    // Put back exactly as they were, for the tests after: the log is whole again.
    await unguarded("UPDATE app.switch_events SET changed_by = 'staff_c' WHERE id = $1", [changed]);
    await unguarded("INSERT INTO app.switch_events SELECT * FROM jsonb_populate_record(NULL::app.switch_events, $1)", [saved]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("shows a record added afterwards behind the seal, and a chain rewritten in the database", async () => {
    await unguarded("INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'backdated', now(), '3'::xid8)");
    expect((await verifyAudit(db.app)).some((p) => p.includes("never sealed"))).toBe(true);
    await unguarded("DELETE FROM app.switch_events WHERE changed_by = 'backdated'");
    expect(await verifyAudit(db.app)).toEqual([]);

    const seal = (await db.app.query("SELECT id FROM audit.seals ORDER BY id DESC LIMIT 1")).rows[0]?.id as string;
    const head = await auditHead(db.app);
    await db.owner.query(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE audit.seals SET hash = repeat('a', 64) WHERE id = ${seal}; COMMIT;`);
    const problems = await verifyAudit(db.app);
    expect(problems.some((p) => p.includes("does not match"))).toBe(true);
    await db.owner.query(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE audit.seals SET hash = '${head.hash}' WHERE id = ${seal}; COMMIT;`);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("never passes over a record whose transaction was still running: it is sealed once committed, in order", async () => {
    const slow = new pg.Client({ connectionString: db.appUri });
    await slow.connect();
    try {
      await slow.query("BEGIN");
      const late = (await record(slow, "staff_slow")).rows[0]?.id as string;
      // A later transaction commits first: it is not sealed while the earlier one may still commit before it.
      const early = (await record(db.app, "staff_fast")).rows[0]?.id as string;
      expect((await sealAudit(db.app, 1_000)).sealed).toBe(0);
      await slow.query("COMMIT");
      expect(await sealExpecting(2)).toBe(2);
      const order = await db.app.query("SELECT row_id FROM audit.seals WHERE row_id = ANY($1) ORDER BY id", [[late, early]]);
      expect(order.rows.map((row) => row.row_id)).toEqual([late, early]);
    } finally {
      await slow.end();
    }
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("lets the application only ask to seal and to check, never write the chain", async () => {
    await expect(
      db.app.query(
        "INSERT INTO audit.seals (source, row_id, row_xid, row_hash, prev_hash, hash) VALUES ('app.switch_events', gen_random_uuid(), '1', repeat('a', 64), repeat('a', 64), repeat('a', 64))",
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(db.app.query("UPDATE audit.head SET hash = repeat('b', 64)")).rejects.toThrow(/permission denied/);
    await expect(db.app.query("UPDATE audit.marks SET last_id = gen_random_uuid()")).rejects.toThrow(/permission denied/);
    await expect(db.owner.query("DELETE FROM audit.seals")).rejects.toThrow(/only added/);
  });

  it("gives the same hash whatever the session's time zone and formats, the application's included", async () => {
    const odd = new pg.Client({ connectionString: db.appUri });
    await odd.connect();
    try {
      await odd.query("SET TimeZone = 'Pacific/Kiritimati'");
      await odd.query("SET DateStyle = 'SQL, DMY'");
      await record(odd, "staff_far_away");
      while ((await odd.query("SELECT audit.seal(1000) AS n")).rows[0]?.n === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await odd.query("SELECT audit.verify() AS p")).rows).toEqual([]);
    } finally {
      await odd.end();
    }
    const local = new pg.Client({ connectionString: db.appUri });
    await local.connect();
    try {
      await local.query("SET TimeZone = 'Africa/Addis_Ababa'");
      expect((await local.query("SELECT audit.verify() AS p")).rows).toEqual([]);
    } finally {
      await local.end();
    }
  });

  it("is told by the database which transaction wrote a record, so none is kept out of the chain", async () => {
    const id = (
      await db.app.query(
        "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', false, 'far_future', now(), '9000000000000000000'::xid8) RETURNING id",
      )
    ).rows[0]?.id as string;
    await sealAll();
    expect((await db.app.query("SELECT 1 FROM audit.seals WHERE row_id = $1", [id])).rows).toHaveLength(1);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("says when a record waits too long, and reports what the check finds, a little at a time, again until put right", async () => {
    const open = new pg.Client({ connectionString: db.appUri });
    await open.connect();
    const problems: string[] = [];
    const tell = { sealed: () => {}, problem: (error: Error) => problems.push(error.message) };
    try {
      await open.query("BEGIN");
      await open.query("SELECT pg_current_xact_id()");
      await record(db.app, "staff_waiting");
      const waiting = await pendingAudit(db.app);
      expect(waiting.waiting).toBeGreaterThan(0);
      expect(waiting.oldest).not.toBeNull();
      const watch = newAuditWatch();
      await watchAudit(db.app, watch, 1_000_000, tell);
      expect(problems).toEqual([]);
      await watchAudit(db.app, watch, 1_000_000 + AUDIT_STALL_MS, tell);
      expect(problems.some((p) => p.includes("holds sealing back"))).toBe(true);
      // Said again only after another ten minutes, not every round.
      await watchAudit(db.app, watch, 1_000_000 + AUDIT_STALL_MS + 1_000, tell);
      expect(problems).toHaveLength(1);
    } finally {
      await open.query("ROLLBACK");
      await open.end();
    }
    await sealAll();
    // The check catches up with every seal, then finds a record changed by the rolling re-hash, and again until put right.
    while ((await checkAudit(db.app, 10_000, 0)).length > 0);
    const target = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 1")).rows[0]?.row_id as string;
    const original = (await db.app.query("SELECT changed_by FROM app.switch_events WHERE id = $1", [target])).rows[0]?.changed_by as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'altered' WHERE id = $1", [target]);
    let found: readonly string[] = [];
    for (let round = 0; round < 1_000 && !found.some((p) => p.includes(target)); round += 1) found = await checkAudit(db.app, 0, 50);
    expect(found.some((p) => p.includes(target) && p.includes("was changed"))).toBe(true);
    problems.length = 0;
    const fresh = newAuditWatch();
    for (let round = 0; round < 1_000 && problems.length === 0; round += 1) await watchAudit(db.app, fresh, round, tell);
    expect(problems.some((p) => p.includes("was changed"))).toBe(true);
    await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [target, original]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("reports at once a record stamped beyond any transaction the server has reached", async () => {
    await unguarded(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'from_the_future', now(), '9000000000000000000'::xid8)",
    );
    expect((await pendingAudit(db.app)).impossible).toBe(1);
    const problems: string[] = [];
    await watchAudit(db.app, newAuditWatch(), 0, { sealed: () => {}, problem: (error) => problems.push(error.message) });
    expect(problems.some((p) => p.includes("beyond any transaction"))).toBe(true);
    await unguarded("DELETE FROM app.switch_events WHERE changed_by = 'from_the_future'");
  });

  it("does not seal a table whose columns or types changed until a layout is added, and keeps old seals whole after", async () => {
    await db.owner.query("ALTER TABLE app.switch_events ADD COLUMN note text");
    const id = (await record(db.app, "with_a_new_column")).rows[0]?.id as string;
    // Not sealed under the old layout: it waits, and the table is named.
    for (let round = 0; round < 5; round += 1) await sealAudit(db.app, 1_000);
    expect((await db.app.query("SELECT 1 FROM audit.seals WHERE row_id = $1", [id])).rows).toEqual([]);
    expect((await pendingAudit(db.app)).unready).toEqual(["app.switch_events"]);
    expect((await verifyAudit(db.app)).some((p) => p.includes("newest layout"))).toBe(true);
    await db.owner.query(
      `INSERT INTO audit.layouts (source, version, columns, types)
       SELECT 'app.switch_events', 2, columns, types FROM audit.columns_now('app.switch_events')`,
    );
    await sealAll();
    expect((await db.app.query("SELECT layout FROM audit.seals WHERE row_id = $1", [id])).rows).toEqual([{ layout: 2 }]);
    expect(await verifyAudit(db.app)).toEqual([]);
    // A changed type, with no new name, is noticed too.
    await db.owner.query("ALTER TABLE app.switch_events ALTER COLUMN note TYPE varchar(200)");
    expect((await pendingAudit(db.app)).unready).toEqual(["app.switch_events"]);
  });
});
