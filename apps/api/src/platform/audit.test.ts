import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect } from "../runtime/start.js";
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

  it("seals what staff were shown into the same chain (review of #184)", async () => {
    const seen = await db.app.query(
      "INSERT INTO app.staff_views (mode, staff_id, what, subject_id, deal_id, at, reason) VALUES ('test', 'staff_v', 'deal', $1, $2, now(), 'incident') RETURNING id",
      ["01900000-0000-7000-8000-0000000000f1", "01900000-0000-7000-8000-0000000000f1"],
    );
    const id = seen.rows[0]?.id as string;
    const sealed = async () => (await db.app.query("SELECT 1 FROM audit.seals WHERE source = 'app.staff_views' AND row_id = $1", [id])).rows.length;
    const until = Date.now() + 50_000;
    while ((await sealed()) === 0 && Date.now() < until) {
      await sealAudit(db.app, 1_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await sealed()).toBe(1);
    expect(await verifyAudit(db.app)).toEqual([]);
    expect(await checkAudit(db.audit)).toEqual([]);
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
      await watchAudit(db.app, watch, 1_000_000, tell, db.audit);
      expect(problems).toEqual([]);
      await watchAudit(db.app, watch, 1_000_000 + AUDIT_STALL_MS, tell, db.audit);
      expect(problems.some((p) => p.includes("holds sealing back"))).toBe(true);
      // Said again only after another ten minutes, not every round.
      await watchAudit(db.app, watch, 1_000_000 + AUDIT_STALL_MS + 1_000, tell, db.audit);
      expect(problems).toHaveLength(1);
    } finally {
      await open.query("ROLLBACK");
      await open.end();
    }
    await sealAll();
    // The check catches up with every seal, then finds a record changed by the rolling re-hash, and again until put right.
    for (let round = 0; round < 200; round += 1) await checkAudit(db.audit);
    const target = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 1")).rows[0]?.row_id as string;
    const original = (await db.app.query("SELECT changed_by FROM app.switch_events WHERE id = $1", [target])).rows[0]?.changed_by as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'altered' WHERE id = $1", [target]);
    let found: readonly string[] = [];
    for (let round = 0; round < 1_000 && !found.some((p) => p.includes(target)); round += 1) found = await checkAudit(db.audit);
    expect(found.some((p) => p.includes(target) && p.includes("was changed"))).toBe(true);
    problems.length = 0;
    const fresh = newAuditWatch();
    for (let round = 0; round < 1_000 && problems.length === 0; round += 1) await watchAudit(db.app, fresh, round, tell, db.audit);
    expect(problems.some((p) => p.includes("was changed"))).toBe(true);
    await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [target, original]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("lets only the audit role run the check, so no other session can move it on and keep what it finds", async () => {
    await expect(db.app.query("SELECT audit.check()")).rejects.toThrow(/permission denied/);
    // Exactly who may: the audit role, and no one by default (a re-created function would give it back to everyone).
    const may = async (role: string) =>
      (await db.owner.query("SELECT has_function_privilege($1, 'audit.check()', 'EXECUTE') AS may", [role])).rows[0]?.may as boolean;
    expect(await may("escrow_audit")).toBe(true);
    expect(await may("escrow_app")).toBe(false);
    expect(await may("public")).toBe(false);
    expect(await checkAudit(db.audit)).toEqual([]);
    // With no audit connection the watch still seals and watches, but never tries the check as the application.
    const problems: string[] = [];
    await watchAudit(db.app, newAuditWatch(), 0, { sealed: () => {}, problem: (error) => problems.push(error.message) }, null);
    expect(problems.some((p) => p.includes("the check failed"))).toBe(false);
  });

  it("gives up quickly on an audit connection that cannot be reached, and seals all the same", async () => {
    // An address no packet comes back from (TEST-NET-1, RFC 5737), as after a typo or a firewall rule.
    const lost = connect(
      { databaseUrl: "postgres://nobody:nothing@192.0.2.1:5432/escrow", poolSize: 1 },
      { info: () => {}, error: () => {} },
      {
        connectMs: 300,
        queryMs: 300,
      },
    );
    const id = (await record(db.app, "sealed_without_the_check")).rows[0]?.id as string;
    const problems: string[] = [];
    const began = Date.now();
    for (let round = 0; round < 50 && (await db.app.query("SELECT 1 FROM audit.seals WHERE row_id = $1", [id])).rows.length === 0; round += 1)
      await watchAudit(db.app, newAuditWatch(), round, { sealed: () => {}, problem: (error) => problems.push(error.message) }, lost);
    expect((await db.app.query("SELECT 1 FROM audit.seals WHERE row_id = $1", [id])).rows).toHaveLength(1);
    expect(problems.some((p) => p.includes("the check failed"))).toBe(true);
    // Each round gave up on the check within its limit rather than the system's (minutes).
    expect(Date.now() - began).toBeLessThan(45_000);
    await lost.end();
  });

  it("reports at once a record stamped beyond any transaction the server has reached", async () => {
    await unguarded(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'from_the_future', now(), '9000000000000000000'::xid8)",
    );
    expect((await pendingAudit(db.app)).impossible).toBe(1);
    const problems: string[] = [];
    await watchAudit(db.app, newAuditWatch(), 0, { sealed: () => {}, problem: (error) => problems.push(error.message) }, db.audit);
    expect(problems.some((p) => p.includes("beyond any transaction"))).toBe(true);
    await unguarded("DELETE FROM app.switch_events WHERE changed_by = 'from_the_future'");
  });

  it("after a logical restore, says how far the server's count is behind the log, and closes the gap", async () => {
    const state = async (oldNext?: bigint) => {
      const row = (
        await db.owner.query(`SELECT gap::text, target::text, behind FROM audit.restore_state(${oldNext === undefined ? "" : `'${oldNext}'::xid8`})`)
      ).rows[0] as { gap: string; target: string; behind: string[] };
      return { gap: BigInt(row.gap), target: BigInt(row.target), behind: row.behind };
    };
    expect((await state()).gap).toBe(0n);
    expect((await state()).behind).toEqual([]);
    // As a record copied from a server that had counted further: stamped ahead of this one.
    const next = BigInt((await db.owner.query("SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x")).rows[0]?.x as string);
    const ahead = next + 1500n;
    await unguarded(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'copied_ahead', now(), $1::text::xid8)",
      [ahead.toString()],
    );
    // The exact target, whatever other sessions on the server use meanwhile; the old server's next id raises it.
    expect((await state()).target).toBe(ahead);
    expect((await state()).gap).toBeGreaterThan(0n);
    expect((await state(ahead + 1000n)).target).toBe(ahead + 999n);
    expect((await pendingAudit(db.app)).impossible).toBe(1);
    // Only the owner sees or closes the gap.
    await expect(db.app.query("SELECT * FROM audit.restore_state()")).rejects.toThrow(/permission denied/);
    await expect(db.app.query("CALL audit.advance_xid()")).rejects.toThrow(/permission denied/);
    // Never inside a transaction block, and never for a gap that would bring on wraparound protection.
    await expect(db.owner.query(`CALL audit.advance_xid('${next + 2_000_000_000n}')`)).rejects.toThrow(/over a billion/);
    await db.owner.query("BEGIN");
    await expect(db.owner.query("CALL audit.advance_xid()")).rejects.toThrow(/invalid transaction termination/);
    await db.owner.query("ROLLBACK");
    // It works out its own target.
    await db.owner.query("CALL audit.advance_xid()");
    expect((await state()).gap).toBe(0n);
    // The copied record is sealed in its place, and what is written now comes after it.
    const later = (await record(db.app, "after_the_restore")).rows[0]?.id as string;
    await sealAll();
    const sealed = await db.app.query(
      "SELECT s.row_id, s.row_xid::text AS xid FROM audit.seals s JOIN app.switch_events e ON e.id = s.row_id WHERE e.changed_by IN ('copied_ahead', 'after_the_restore') ORDER BY s.id",
    );
    expect(sealed.rows.map((row) => row.row_id)).toEqual([expect.any(String), later]);
    expect(BigInt(sealed.rows[0]?.xid as string)).toBe(ahead);
    expect((await pendingAudit(db.app)).impossible).toBe(0);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("names an id sequence left behind its table, as logical replication leaves it", async () => {
    const behind = async () => (await db.owner.query("SELECT behind FROM audit.restore_state()")).rows[0]?.behind as string[];
    await db.owner.query("SELECT setval(pg_get_serial_sequence('audit.seals', 'id'), 1)");
    try {
      expect(await behind()).toEqual(["audit.seals"]);
      // Set to be called next: at the highest id it is still behind; one above, it is right.
      await db.owner.query("SELECT setval(pg_get_serial_sequence('audit.seals', 'id'), (SELECT max(id) FROM audit.seals), false)");
      expect(await behind()).toEqual(["audit.seals"]);
      await db.owner.query("SELECT setval(pg_get_serial_sequence('audit.seals', 'id'), (SELECT max(id) + 1 FROM audit.seals), false)");
      expect(await behind()).toEqual([]);
    } finally {
      await db.owner.query("SELECT setval(pg_get_serial_sequence('audit.seals', 'id'), (SELECT max(id) FROM audit.seals))");
    }
    expect(await behind()).toEqual([]);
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
    await db.owner.query(
      `INSERT INTO audit.layouts (source, version, columns, types)
       SELECT 'app.switch_events', 3, columns, types FROM audit.columns_now('app.switch_events')`,
    );
    expect((await pendingAudit(db.app)).unready).toEqual([]);
  });

  /** Runs the check until a problem naming `what` comes round, or gives up. */
  async function checkUntil(what: string): Promise<readonly string[]> {
    for (let round = 0; round < 500; round += 1) {
      const found = await checkAudit(db.audit);
      if (found.some((p) => p.includes(what))) return found;
    }
    return [];
  }

  it("finds a record and its seal changed together by the owner: the chain no longer links", async () => {
    await record(db.app, "staff_sealed_pair");
    await sealAll();
    const seal = (await db.app.query("SELECT id, row_id FROM audit.seals ORDER BY id DESC LIMIT 1 OFFSET 1")).rows[0] as { id: string; row_id: string };
    const before = (await db.owner.query("SELECT changed_by FROM app.switch_events WHERE id = $1", [seal.row_id])).rows[0]?.changed_by as string;
    const kept = (await db.owner.query("SELECT row_hash FROM audit.seals WHERE id = $1", [seal.id])).rows[0]?.row_hash as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'forged' WHERE id = $1", [seal.row_id]);
    await unguarded("UPDATE audit.seals SET row_hash = audit.row_hash(source, row_id, layout) WHERE id = $1", [seal.id]);
    expect((await checkUntil(`seal ${seal.id}: the chain is broken`)).length).toBeGreaterThan(0);
    await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [seal.row_id, before]);
    await unguarded("UPDATE audit.seals SET row_hash = $2 WHERE id = $1", [seal.id, kept]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("finds a record deleted with its seal, and one added behind the seal, and keeps checking after a lasting problem", async () => {
    const first = (await record(db.app, "staff_deleted_pair")).rows[0]?.id as string;
    await record(db.app, "staff_after");
    await sealAll();
    const saved = (await db.owner.query("SELECT to_jsonb(s) AS r FROM app.switch_events s WHERE id = $1", [first])).rows[0]?.r;
    const seal = (await db.owner.query("SELECT to_jsonb(x) AS r FROM audit.seals x WHERE row_id = $1", [first])).rows[0]?.r;
    await unguarded("DELETE FROM audit.seals WHERE row_id = $1", [first]);
    await unguarded("DELETE FROM app.switch_events WHERE id = $1", [first]);
    expect((await checkUntil("the chain is broken")).length).toBeGreaterThan(0);
    // A lasting problem does not stop the check: a later change is still found.
    const later = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id DESC LIMIT 1")).rows[0]?.row_id as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'also_altered' WHERE id = $1", [later]);
    expect((await checkUntil(`${later} was changed`)).length).toBeGreaterThan(0);
    await unguarded("UPDATE app.switch_events SET changed_by = 'staff_after' WHERE id = $1", [later]);
    await unguarded("INSERT INTO app.switch_events SELECT * FROM jsonb_populate_record(NULL::app.switch_events, $1)", [saved]);
    await unguarded(
      "INSERT INTO audit.seals (id, source, row_id, row_xid, row_hash, prev_hash, hash, sealed_at, layout) OVERRIDING SYSTEM VALUE SELECT id, source, row_id, row_xid, row_hash, prev_hash, hash, sealed_at, layout FROM jsonb_populate_record(NULL::audit.seals, $1)",
      [seal],
    );
    expect(await verifyAudit(db.app)).toEqual([]);
    // A record added behind the seal, with the guards off, is found by the rolling scan of records.
    const mark = (await db.owner.query("SELECT last_xid::text AS x FROM audit.marks WHERE source = 'app.switch_events'")).rows[0]?.x as string;
    await unguarded(
      "INSERT INTO app.switch_events (id, name, is_on, changed_by, at, created_xid) VALUES ('00000000-0000-7000-8000-000000000001', 'payouts_paused', true, 'backdated', now(), $1::xid8)",
      [mark],
    );
    expect((await checkUntil("behind the seal but never sealed")).length).toBeGreaterThan(0);
    await unguarded("DELETE FROM app.switch_events WHERE changed_by = 'backdated'");
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("says a new problem at once and by name, even while another lasts", async () => {
    const problems: string[] = [];
    const tell = { sealed: () => {}, problem: (error: Error) => problems.push(error.message) };
    const watch = newAuditWatch();
    await unguarded(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at, created_xid) VALUES ('payouts_paused', true, 'from_the_future_2', now(), '9000000000000000000'::xid8)",
    );
    await watchAudit(db.app, watch, 0, tell, db.audit);
    expect(problems).toHaveLength(1);
    // Another problem comes while that one lasts: said at once, by name.
    const target = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 1")).rows[0]?.row_id as string;
    const before = (await db.owner.query("SELECT changed_by FROM app.switch_events WHERE id = $1", [target])).rows[0]?.changed_by as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'changed_meanwhile' WHERE id = $1", [target]);
    for (let round = 1; round < 500 && !problems.some((p) => p.includes(target)); round += 1) await watchAudit(db.app, watch, round, tell, db.audit);
    expect(problems.some((p) => p.includes(target) && p.includes("was changed"))).toBe(true);
    await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [target, before]);
    await unguarded("DELETE FROM app.switch_events WHERE changed_by = 'from_the_future_2'");
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("says a lasting problem once every ten minutes, though the rolling check finds it only when its slice comes round", async () => {
    // A log larger than one slice of the rolling check.
    await db.app.query(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at) SELECT 'payouts_paused', false, 'bulk_' || n, now() FROM generate_series(1, 700) n",
    );
    await sealAll();
    const target = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 1 OFFSET 5")).rows[0]
      ?.row_id as string;
    const before = (await db.owner.query("SELECT changed_by FROM app.switch_events WHERE id = $1", [target])).rows[0]?.changed_by as string;
    await unguarded("UPDATE app.switch_events SET changed_by = 'lasting' WHERE id = $1", [target]);
    const said: string[] = [];
    const watch = newAuditWatch();
    for (let second = 0; second < 60; second += 1)
      await watchAudit(db.app, watch, second * 1_000, { sealed: () => {}, problem: (error) => said.push(error.message) }, db.audit);
    expect(said.filter((m) => m.includes(target))).toHaveLength(1);
    await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [target, before]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("keeps saying so when the newest records are cut off with their seals and the head wound back", async () => {
    await record(db.app, "staff_tail");
    await sealAll();
    for (let round = 0; round < 5; round += 1) await checkAudit(db.audit);
    const last = (await db.owner.query("SELECT to_jsonb(x) AS r, row_id, prev_hash FROM audit.seals x ORDER BY id DESC LIMIT 1")).rows[0] as {
      r: unknown;
      row_id: string;
      prev_hash: string;
    };
    const saved = (await db.owner.query("SELECT to_jsonb(s) AS r FROM app.switch_events s WHERE id = $1", [last.row_id])).rows[0]?.r;
    const head = await auditHead(db.app);
    await unguarded("DELETE FROM audit.seals WHERE row_id = $1", [last.row_id]);
    await unguarded("DELETE FROM app.switch_events WHERE id = $1", [last.row_id]);
    await unguarded("UPDATE audit.head SET hash = $1, seals = seals - 1", [last.prev_hash]);
    for (let round = 0; round < 3; round += 1) expect((await checkAudit(db.audit)).some((p) => p.includes("already checked, is gone or changed"))).toBe(true);
    await unguarded("INSERT INTO app.switch_events SELECT * FROM jsonb_populate_record(NULL::app.switch_events, $1)", [saved]);
    await unguarded(
      "INSERT INTO audit.seals (id, source, row_id, row_xid, row_hash, prev_hash, hash, sealed_at, layout) OVERRIDING SYSTEM VALUE SELECT id, source, row_id, row_xid, row_hash, prev_hash, hash, sealed_at, layout FROM jsonb_populate_record(NULL::audit.seals, $1)",
      [last.r],
    );
    await unguarded("UPDATE audit.head SET hash = $1, seals = $2", [head.hash, head.seals]);
    expect((await checkAudit(db.audit)).some((p) => p.includes("already checked"))).toBe(false);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("ends each rolling cycle where it was when it began, however fast seals arrive", async () => {
    for (let round = 0; round < 10; round += 1) await checkAudit(db.audit);
    const start = (await db.owner.query("SELECT rehash_id, rehash_end FROM audit.checkpoint")).rows[0] as { rehash_id: string; rehash_end: string };
    await db.app.query(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at) SELECT 'payouts_paused', false, 'more_' || n, now() FROM generate_series(1, 400) n",
    );
    await sealAll();
    await checkAudit(db.audit);
    const after = (await db.owner.query("SELECT rehash_id, rehash_end FROM audit.checkpoint")).rows[0] as { rehash_id: string; rehash_end: string };
    // The cycle under way keeps its end; a new cycle takes the top as its end.
    if (Number(start.rehash_id) > 0 && Number(after.rehash_id) > 0) expect(after.rehash_end).toBe(start.rehash_end);
    const top = (await db.app.query("SELECT max(id) AS m FROM audit.seals")).rows[0]?.m as string;
    expect(Number(after.rehash_end)).toBeLessThanOrEqual(Number(top));
    let wrapped = false;
    for (let round = 0; round < 50 && !wrapped; round += 1) {
      await checkAudit(db.audit);
      wrapped = Number((await db.owner.query("SELECT rehash_id FROM audit.checkpoint")).rows[0]?.rehash_id) === 0;
    }
    expect(wrapped).toBe(true);
  });

  it("names every problem, twenty at a time, and none twice", async () => {
    const ids = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 25")).rows.map(
      (r) => r.row_id as string,
    );
    const saved = (await db.owner.query("SELECT id, changed_by FROM app.switch_events WHERE id = ANY($1)", [ids])).rows as { id: string; changed_by: string }[];
    await unguarded("UPDATE app.switch_events SET changed_by = changed_by || '_x' WHERE id = ANY($1)", [ids]);
    const said: string[] = [];
    const watch = newAuditWatch();
    for (let second = 0; second < 200 && !ids.every((id) => said.some((m) => m.includes(id))); second += 1)
      await watchAudit(db.app, watch, second * 1_000, { sealed: () => {}, problem: (error) => said.push(error.message) }, db.audit);
    expect(ids.every((id) => said.some((m) => m.includes(id)))).toBe(true);
    for (const id of ids) expect(said.join(" ").split(`${id} was changed`).length - 1).toBe(1);
    for (const row of saved) await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [row.id, row.changed_by]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });

  it("follows new seals faster than they are made: after a burst, one round checks them all", async () => {
    await db.app.query(
      "INSERT INTO app.switch_events (name, is_on, changed_by, at) SELECT 'payouts_paused', false, 'burst_' || n, now() FROM generate_series(1, 1500) n",
    );
    await sealAll();
    await checkAudit(db.audit);
    const lag = (await db.owner.query("SELECT (SELECT max(id) FROM audit.seals) - chain_id AS lag FROM audit.checkpoint")).rows[0]?.lag as string;
    expect(Number(lag)).toBe(0);
  });

  it("names every problem in turn, also when its slice comes round only once a cycle", async () => {
    const ids = (await db.app.query("SELECT row_id FROM audit.seals WHERE source = 'app.switch_events' ORDER BY id LIMIT 25")).rows.map(
      (r) => r.row_id as string,
    );
    const saved = (await db.owner.query("SELECT id, changed_by FROM app.switch_events WHERE id = ANY($1)", [ids])).rows as { id: string; changed_by: string }[];
    await unguarded("UPDATE app.switch_events SET changed_by = changed_by || '_y' WHERE id = ANY($1)", [ids]);
    const said: string[] = [];
    const watch = newAuditWatch();
    for (let round = 0; round < 60 && !ids.every((id) => said.some((m) => m.includes(id))); round += 1)
      await watchAudit(db.app, watch, round * 10 * 60_000, { sealed: () => {}, problem: (error) => said.push(error.message) }, db.audit);
    expect(ids.every((id) => said.some((m) => m.includes(id)))).toBe(true);
    for (const row of saved) await unguarded("UPDATE app.switch_events SET changed_by = $2 WHERE id = $1", [row.id, row.changed_by]);
    expect(await verifyAudit(db.app)).toEqual([]);
  });
});
