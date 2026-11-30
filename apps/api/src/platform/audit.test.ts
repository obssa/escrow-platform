import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditHead, sealAudit, verifyAudit } from "./audit.js";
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
  const until = Date.now() + 15_000;
  while (sealed < count && Date.now() < until) {
    sealed += (await sealAudit(db.app, 1_000)).sealed;
    if (sealed < count) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return sealed;
}

/** Seals every record there is. */
async function sealAll(): Promise<void> {
  const left = async () =>
    Number(
      (await db.app.query("SELECT count(*) AS n FROM app.switch_events s WHERE NOT EXISTS (SELECT 1 FROM audit.seals x WHERE x.row_id = s.id)")).rows[0]?.n,
    );
  await sealExpecting(await left());
}

describe("the audit log", () => {
  beforeEach(async () => {
    await sealAll();
    expect(await verifyAudit(db.app)).toEqual([]);
  });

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
    await db.owner.query("UPDATE app.switch_events SET changed_by = 'someone_else' WHERE id = $1", [changed]);
    await db.owner.query("DELETE FROM app.switch_events WHERE id = $1", [gone]);
    const problems = await verifyAudit(db.app);
    expect(problems.some((p) => p.includes(changed) && p.includes("was changed"))).toBe(true);
    expect(problems.some((p) => p.includes(gone) && p.includes("is gone"))).toBe(true);
    // Put back exactly as they were, for the tests after: the log is whole again.
    await db.owner.query("UPDATE app.switch_events SET changed_by = 'staff_c' WHERE id = $1", [changed]);
    await db.owner.query("INSERT INTO app.switch_events SELECT * FROM jsonb_populate_record(NULL::app.switch_events, $1)", [saved]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("shows a record added afterwards behind the seal, and a chain rewritten in the database", async () => {
    await db.owner.query(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'backdated', now(), '3'::xid8)",
    );
    expect((await verifyAudit(db.app)).some((p) => p.includes("never sealed"))).toBe(true);
    await db.owner.query("DELETE FROM app.switch_events WHERE changed_by = 'backdated'");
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
});
