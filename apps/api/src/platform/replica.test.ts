import { randomUUID } from "node:crypto";
import { err, ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "./db.js";
import { allMigrations } from "./migrations.js";
import { followReplica, type Reads, type ReplicaOptions, readFor, sqlPositions } from "./replica.js";

/** Reads from a replica (ADR 0011). A pool whose transactions are all read-only stands in for the replica. */

let db: TestDatabase;
let standIn: pg.Pool;
beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  standIn = new pg.Pool({ connectionString: db.appUri, max: 2, options: "-c default_transaction_read_only=on" });
});
afterAll(async () => {
  await standIn.end();
  await db.close();
});

async function until(check: () => boolean, what: string, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type State = { readonly lagMs: number | null; readonly inUse: boolean };

/** A follower whose clock and positions the test sets; it checks every 5 ms. */
function scripted(change: Partial<ReplicaOptions> = {}) {
  const at = { now: 0, primary: 100n, replica: 100n, broken: false, hang: false };
  const states: State[] = [];
  const logged: string[] = [];
  const primary = { name: "primary" } as unknown as Pool;
  const replica = { name: "replica" } as unknown as Pool;
  const reads = followReplica({
    primary,
    replica,
    maxLagMs: 1_000,
    checkEveryMs: 5,
    restMs: 100,
    now: () => at.now,
    positions: {
      primary: () => (at.hang ? new Promise<bigint>(() => undefined) : at.broken ? Promise.reject(new Error("no route to host")) : Promise.resolve(at.primary)),
      replica: () => Promise.resolve(at.replica),
    },
    report: (state) => void states.push(state),
    log: { info: (event) => void logged.push(event), error: (where, error) => void logged.push(`${where}: ${String(error)}`) },
    ...change,
  });
  const last = (): State | undefined => states.at(-1);
  return { at, states, logged, last, reads, primary, replica };
}

describe("following a replica", () => {
  it("measures how far behind it is against the primary's positions, and reads from it only while close enough", async () => {
    const { at, last, reads, primary, replica } = scripted();
    try {
      await until(() => last()?.lagMs === 0, "level with the primary");
      expect([reads.inUse, reads.pool()]).toEqual([true, replica]);

      // The primary wrote on; the replica has replayed only what the primary had half a second ago.
      at.now = 500;
      at.primary = 200n;
      await until(() => last()?.lagMs === 500, "half a second behind");
      expect(reads.pool()).toBe(replica);

      // Behind every position still remembered: too far to tell, so not used.
      at.now = 1_200;
      at.primary = 300n;
      await until(() => last()?.lagMs === null, "too far behind");
      expect([reads.inUse, reads.pool(), reads.lagMs]).toEqual([false, primary, null]);

      // Caught up with what the primary had a tenth of a second ago; it has written on since.
      at.now = 1_300;
      at.primary = 400n;
      at.replica = 300n;
      await until(() => last()?.lagMs === 100, "back");
      expect(reads.pool()).toBe(replica);
    } finally {
      await reads.close();
    }
  });

  it("is not used once its last check is too old: a check that hangs fails, and is said once", async () => {
    const { at, logged, reads, primary } = scripted();
    try {
      await until(() => reads.inUse, "in use");
      at.hang = true;
      // What the last check found (level) holds for less than the limit after it.
      at.now = 1_000;
      expect(reads.pool()).toBe(primary);
      await until(() => logged.length > 0, "the hung check failed", 5_000);
      expect(logged).toEqual(["replica: Error: the replica's check took longer than 1000 ms"]);
      at.hang = false;
      await until(() => reads.inUse, "in use again");
      expect(logged.at(-1)).toBe("replica_back");
    } finally {
      await reads.close();
    }
  });

  it("is not used while it cannot be measured, rests after a read on it failed, longer each time, and stops when closed", async () => {
    const { at, states, logged, reads, primary, replica } = scripted();
    try {
      await until(() => reads.inUse, "in use");
      at.broken = true;
      await until(() => logged.length === 1, "a failed check");
      // Said once, however many checks fail.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect([logged, reads.lagMs, reads.pool()]).toEqual([["replica: Error: no route to host"], null, primary]);
      at.broken = false;
      await until(() => reads.inUse, "in use again");
      expect(logged.at(-1)).toBe("replica_back");

      // A read on it failed: the primary answers while it rests, then it is used again.
      reads.failed(new Error("the replica went away"));
      expect([reads.pool(), states.at(-1)?.inUse, logged.at(-1)]).toEqual([primary, false, "replica: Error: the replica went away"]);
      at.now = 99;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads.pool()).toBe(primary);
      at.now = 100;
      await until(() => reads.pool() === replica, "rested");
      // Failing again soon after: twice as long, and again.
      reads.failed(new Error("again"));
      at.now = 299;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads.pool()).toBe(primary);
      at.now = 300;
      await until(() => reads.pool() === replica, "rested twice as long");
      reads.failed(new Error("and again"));
      at.now = 699;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads.pool()).toBe(primary);
      // Long after the last failure, the rest is back to its first length.
      at.now = 700_000;
      await until(() => reads.pool() === replica, "rested four times as long");
      reads.failed(new Error("much later"));
      at.now = 700_100;
      await until(() => reads.pool() === replica, "a first rest again");
    } finally {
      await reads.close();
    }
    const seen = states.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(states.length).toBe(seen);
  });

  it("is not used until its login is checked and right", async () => {
    let problems: readonly string[] = ["is a superuser"];
    let reachable = false;
    const { logged, reads, replica } = scripted({
      admit: () => (reachable ? Promise.resolve(problems) : Promise.reject(new Error("connection refused"))),
    });
    try {
      await until(() => logged.length === 1, "not reachable");
      reachable = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect([reads.inUse, logged]).toEqual([false, ["replica: Error: connection refused"]]);
      problems = [];
      await until(() => reads.pool() === replica, "admitted");
      expect(logged).toEqual(["replica: Error: connection refused", "replica_back"]);
    } finally {
      await reads.close();
    }
    // A login with too much power, from the start.
    const refused = scripted({ admit: () => Promise.resolve(["is a superuser", "bypasses row-level security"]) });
    try {
      await until(() => refused.logged.length === 1, "refused");
      expect(refused.logged).toEqual(["replica: Error: the READ_REPLICA_URL login is a superuser; bypasses row-level security"]);
      expect(refused.reads.inUse).toBe(false);
    } finally {
      await refused.reads.close();
    }
  });

  it("reads the positions with SQL, and refuses a database that is not a replica unless told it stands in for one", async () => {
    await expect(sqlPositions(db.app, standIn).replica()).rejects.toThrow("READ_REPLICA_URL is not a replica: it is not in recovery");
    const positions = sqlPositions(db.app, standIn, "level");
    const before = await positions.primary();
    expect(await positions.replica()).toBeGreaterThanOrEqual(before);
    const refused = followReplica({ primary: db.app, replica: standIn, checkEveryMs: 20 });
    const reads = followReplica({ primary: db.app, replica: standIn, positions, checkEveryMs: 20 });
    try {
      await until(() => reads.inUse, "in use");
      expect([reads.pool(), refused.inUse]).toEqual([standIn, false]);
    } finally {
      await reads.close();
      await refused.close();
    }
  });
});

describe("readFor", () => {
  const tenant = randomUUID();
  const where = async (tx: Queryable) =>
    (await tx.query("SELECT current_setting('transaction_read_only') AS read_only, current_setting('app.tenant') AS tenant, now()::text AS began")).rows[0] as {
      read_only: string;
      tenant: string;
      began: string;
    };

  async function inUse(): Promise<Reads> {
    const reads = followReplica({ primary: db.app, replica: standIn, positions: sqlPositions(db.app, standIn, "level"), checkEveryMs: 20 });
    await until(() => reads.inUse, "in use");
    return reads;
  }

  it("with no replica, checks and reads in one transaction on the primary", async () => {
    let checked: { read_only: string; began: string } | undefined;
    const read = await readFor(
      { pool: db.app },
      tenant,
      async (tx) => {
        checked = await where(tx);
        return ok(true);
      },
      async (tx) => ok(await where(tx)),
    );
    expect(read.ok && read.value).toMatchObject({ read_only: "off", tenant, began: checked?.began });
  });

  it("with a replica in use, checks on the primary and reads on the replica, for the same organisation", async () => {
    const reads = await inUse();
    try {
      let checked: { read_only: string; tenant: string } | undefined;
      const read = await readFor(
        { pool: db.app, reads },
        tenant,
        async (tx) => {
          checked = await where(tx);
          return ok(true);
        },
        async (tx) => ok(await where(tx)),
      );
      expect(checked).toMatchObject({ read_only: "off", tenant });
      expect(read.ok && read.value).toMatchObject({ read_only: "on", tenant });

      // A refused check reads nothing.
      let readAnyway = false;
      const refused = await readFor(
        { pool: db.app, reads },
        tenant,
        () => Promise.resolve(err("FORBIDDEN")),
        () => {
          readAnyway = true;
          return Promise.resolve(ok(1));
        },
      );
      expect([refused, readAnyway]).toEqual([err("FORBIDDEN"), false]);
    } finally {
      await reads.close();
    }
  });

  it("makes a read the replica failed again on the primary, and reads the primary until the replica is well", async () => {
    const reads = await inUse();
    try {
      const read = await readFor(
        { pool: db.app, reads },
        tenant,
        () => Promise.resolve(ok(true)),
        async (tx) => {
          const here = await where(tx);
          if (here.read_only === "on") throw new Error("canceling statement due to conflict with recovery");
          return ok(here.read_only);
        },
      );
      expect(read).toEqual(ok("off"));
      expect(reads.pool()).toBe(db.app);
    } finally {
      await reads.close();
    }
  });
});
