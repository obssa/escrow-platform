import { randomUUID } from "node:crypto";
import { err, ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "./db.js";
import { allMigrations } from "./migrations.js";
import { followReplica, type Reads, readFor, sqlPositions } from "./replica.js";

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
function scripted() {
  const at = { now: 0, primary: 100n, replica: 100n, broken: false };
  const states: { state: State; error?: unknown }[] = [];
  const primary = { name: "primary" } as unknown as Pool;
  const replica = { name: "replica" } as unknown as Pool;
  const reads = followReplica({
    primary,
    replica,
    maxLagMs: 1_000,
    checkEveryMs: 5,
    now: () => at.now,
    positions: {
      primary: () => (at.broken ? Promise.reject(new Error("no route to host")) : Promise.resolve(at.primary)),
      replica: () => Promise.resolve(at.replica),
    },
    report: (state, error) => void states.push(error === undefined ? { state } : { state, error }),
  });
  const last = (): { state: State; error?: unknown } | undefined => states.at(-1);
  return { at, states, last, reads, primary, replica };
}

describe("following a replica", () => {
  it("measures how far behind it is against the primary's positions, and reads from it only while close enough", async () => {
    const { at, last, reads, primary, replica } = scripted();
    try {
      await until(() => last()?.state.lagMs === 0, "level with the primary");
      expect([reads.inUse, reads.pool()]).toEqual([true, replica]);

      // The primary wrote on; the replica has replayed only what the primary had half a second ago.
      at.now = 500;
      at.primary = 200n;
      await until(() => last()?.state.lagMs === 500, "half a second behind");
      expect(reads.pool()).toBe(replica);

      // Behind every position still remembered: too far to tell, so not used.
      at.now = 1_200;
      at.primary = 300n;
      await until(() => last()?.state.lagMs === null, "too far behind");
      expect([reads.inUse, reads.pool(), reads.lagMs]).toEqual([false, primary, null]);

      // Caught up with what the primary had a tenth of a second ago; it has written on since.
      at.now = 1_300;
      at.primary = 400n;
      at.replica = 300n;
      await until(() => last()?.state.lagMs === 100, "back");
      expect(reads.pool()).toBe(replica);
    } finally {
      reads.close();
    }
  });

  it("is not used while it cannot be measured, or after a read on it failed, and stops checking when closed", async () => {
    const { at, states, last, reads, primary, replica } = scripted();
    try {
      await until(() => reads.inUse, "in use");
      at.broken = true;
      await until(() => last()?.error !== undefined, "a failed check");
      expect([last()?.state, reads.pool()]).toEqual([{ lagMs: null, inUse: false }, primary]);
      at.broken = false;
      await until(() => reads.inUse, "in use again");

      // A read on it failed: the primary answers until the next check says it is well.
      reads.failed(new Error("the replica went away"));
      expect([reads.pool(), last()?.state.inUse, String(last()?.error)]).toEqual([primary, false, "Error: the replica went away"]);
      await until(() => reads.pool() === replica, "well again");
    } finally {
      reads.close();
    }
    // A check already under way may still finish; none starts after.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const seen = states.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(states.length).toBe(seen);
  });

  it("reads the positions with SQL: a database that is not a replica answers its own", async () => {
    const positions = sqlPositions(db.app, standIn);
    const before = await positions.primary();
    expect(await positions.replica()).toBeGreaterThanOrEqual(before);
    const reads = followReplica({ primary: db.app, replica: standIn, checkEveryMs: 20 });
    try {
      await until(() => reads.inUse, "in use");
      expect(reads.pool()).toBe(standIn);
    } finally {
      reads.close();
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
    const reads = followReplica({ primary: db.app, replica: standIn, checkEveryMs: 20 });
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
      reads.close();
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
      reads.close();
    }
  });
});
