import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LIVE_CHANNEL, type LiveFeed, type LiveOptions, listenForChanges } from "./live.js";
import { allMigrations } from "./migrations.js";

/** Live deal status's feed (ADR 0010), on a real PostgreSQL. */

let db: TestDatabase;
beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

const reports: string[] = [];
const notify = (id: string) => db.app.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, id]);
function feed(change: Partial<LiveOptions> = {}): LiveFeed {
  return listenForChanges({ connectionString: db.appUri, report: (event) => void reports.push(event), retryMs: 50, spreadMs: 0, ...change });
}

async function until(check: () => boolean, what: string, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const cutListener = () =>
  db.owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND datname = current_database()", [`LISTEN ${LIVE_CHANNEL}`]);

describe("the live feed", () => {
  it("tells each page watching a deal of its changes, and nobody else; a stopped watch hears nothing", async () => {
    const live = feed();
    try {
      await until(() => live.listening, "listening");
      const heard: string[] = [];
      const stopA = live.watch("deal-a", () => heard.push("a1"));
      live.watch("deal-a", () => heard.push("a2"));
      live.watch("deal-b", () => heard.push("b"));
      expect(live.watching).toBe(3);
      await notify("deal-a");
      await until(() => heard.length === 2, "both pages of deal a");
      expect(heard.sort()).toEqual(["a1", "a2"]);
      stopA();
      stopA();
      expect(live.watching).toBe(2);
      heard.length = 0;
      await notify("deal-a");
      await notify("deal-c");
      await until(() => heard.length === 1, "the page still watching");
      await settle();
      expect(heard).toEqual(["a2"]);
      // A notice on another channel is nobody's.
      await db.app.query("SELECT pg_notify('something_else', 'deal-a')");
      await settle();
      expect(heard).toEqual(["a2"]);
    } finally {
      await live.close();
    }
  });

  it("a deal's last page leaving and a new one coming keeps the new one; a watcher that throws does not stop the others", async () => {
    const live = feed();
    try {
      await until(() => live.listening, "listening");
      const first = live.watch("deal-t", () => undefined);
      first();
      let heard = 0;
      live.watch("deal-t", () => {
        throw new Error("broken page");
      });
      live.watch("deal-t", () => {
        heard += 1;
      });
      // The first page's stop, called again after the deal's set was made anew, takes nobody else with it.
      first();
      await notify("deal-t");
      await until(() => heard === 1, "the other page");
      expect(reports).toContain("live_watcher_failed");
    } finally {
      await live.close();
    }
  });

  it("when its connection is lost, every page reads its deal again, now and once it listens again", async () => {
    const live = feed();
    try {
      await until(() => live.listening, "listening");
      let told = 0;
      live.watch("deal-l", () => {
        told += 1;
      });
      reports.length = 0;
      await cutListener();
      await until(() => told >= 1, "told it was lost");
      await until(() => live.listening && told >= 2, "listening again and told");
      expect(reports).toContain("live_lost");
      expect(reports).toContain("live_listening");
      const before = told;
      await notify("deal-l");
      await until(() => told > before, "heard after coming back");
    } finally {
      await live.close();
    }
  });

  it("proves it hears with a notice of its own; one that is not heard leaves it not listening, and it tries again", async () => {
    let deaf = false;
    // Sent through the service's own connections, as in the running service; a deaf one sends where it cannot be heard.
    const live = feed({ notify: (payload) => (deaf ? Promise.resolve() : notify(payload)), proveEveryMs: 100, proveWithinMs: 300 });
    try {
      await until(() => live.listening, "proven");
      reports.length = 0;
      deaf = true;
      await until(() => !live.listening, "no longer trusted");
      expect(reports).toContain("live_deaf");
      // Each new connection is tried and dropped while nothing is heard; never listening meanwhile.
      await until(() => reports.filter((event) => event === "live_deaf").length >= 2, "tried again");
      expect(live.listening).toBe(false);
      deaf = false;
      await until(() => live.listening, "proven again");
    } finally {
      await live.close();
    }
  });

  it("a notice that fails to send counts as not heard; a connection that cannot be opened is tried again", async () => {
    reports.length = 0;
    const failing = feed({ notify: () => Promise.reject(new Error("pool down")), proveWithinMs: 100 });
    try {
      await until(() => reports.includes("live_deaf"), "not heard");
      expect(failing.listening).toBe(false);
    } finally {
      await failing.close();
    }
    const nowhere = new URL(db.appUri);
    nowhere.pathname = "/no_such_database";
    reports.length = 0;
    const lost = feed({ connectionString: nowhere.toString() });
    try {
      await until(() => reports.filter((event) => event === "live_lost").length >= 2, "tried again");
      expect(lost.listening).toBe(false);
    } finally {
      await lost.close();
    }
  });

  it("after closing, nobody is told anything, a new watch is nothing, and stopping one is harmless", async () => {
    const live = feed();
    await until(() => live.listening, "listening");
    let told = 0;
    const stop = live.watch("deal-x", () => {
      told += 1;
    });
    await live.close();
    stop();
    live.watch("deal-x", () => {
      told += 1;
    })();
    expect([live.watching, live.listening]).toEqual([0, false]);
    await notify("deal-x");
    await settle();
    expect(told).toBe(0);
  });

  it("spreads the pages it tells after a loss over time, and tells only those still watching", async () => {
    const live = feed({ spreadMs: 1_000 });
    try {
      await until(() => live.listening, "listening");
      const told: number[] = [];
      const started = Date.now();
      for (let page = 0; page < 20; page += 1)
        live.watch("deal-s", () => {
          told.push(Date.now() - started);
        });
      // A page that leaves while the others are being told is not told after it left.
      const leftLate: number[] = [];
      let leftAt = Number.POSITIVE_INFINITY;
      const leaving = live.watch("deal-s", () => {
        if (Date.now() >= leftAt) leftLate.push(Date.now());
      });
      await cutListener();
      await until(() => !live.listening, "lost");
      leaving();
      leftAt = Date.now();
      await until(() => told.length >= 20, "every page told");
      await settle();
      expect(leftLate).toEqual([]);
      // Not all at once: spread over the time given.
      expect(Math.max(...told) - Math.min(...told)).toBeGreaterThan(50);
    } finally {
      await live.close();
    }
  });
});
