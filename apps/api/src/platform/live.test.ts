import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hearsItself, LIVE_CHANNEL, type LiveFeed, listenForChanges } from "./live.js";
import { allMigrations } from "./migrations.js";

/** Live deal status's feed (ADR 0010), on a real PostgreSQL. */

let db: TestDatabase;
beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});
afterAll(async () => {
  await db.close();
});

const reports: [string, unknown][] = [];
function feed(connectionString = db.appUri, retryMs = 50): LiveFeed {
  return listenForChanges({ connectionString, report: (event, error) => void reports.push([event, error]), retryMs });
}

async function until(check: () => boolean, what: string, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const notify = (id: string) => db.app.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, id]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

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
      // A notice that is not about a deal, or on another channel, is nobody's.
      await db.app.query("SELECT pg_notify('something_else', 'deal-a')");
      await settle();
      expect(heard).toEqual(["a2"]);
    } finally {
      await live.close();
    }
  });

  it("a watcher that throws does not stop the others hearing", async () => {
    const live = feed();
    try {
      await until(() => live.listening, "listening");
      let heard = 0;
      live.watch("deal-t", () => {
        throw new Error("broken page");
      });
      live.watch("deal-t", () => {
        heard += 1;
      });
      await notify("deal-t");
      await until(() => heard === 1, "the other page");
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
      await db.owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND datname = current_database()", [
        `LISTEN ${LIVE_CHANNEL}`,
      ]);
      await until(() => told >= 1, "told it was lost");
      await until(() => live.listening && told >= 2, "listening again and told");
      expect(reports.map(([event]) => event)).toContain("live_lost");
      expect(reports.map(([event]) => event)).toContain("live_listening");
      // And it hears again.
      const before = told;
      await notify("deal-l");
      await until(() => told > before, "heard after coming back");
    } finally {
      await live.close();
    }
  });

  it("says whether a notice sent through the service's pool is heard, and keeps trying a connection it cannot open", async () => {
    const live = feed();
    try {
      expect(await hearsItself(live, db.app, 5_000)).toBe(true);
    } finally {
      await live.close();
    }
    const nowhere = new URL(db.appUri);
    nowhere.pathname = "/no_such_database";
    reports.length = 0;
    const deaf = feed(nowhere.toString());
    try {
      expect(await hearsItself(deaf, db.app, 300)).toBe(false);
      expect(deaf.listening).toBe(false);
      await until(() => reports.filter(([event]) => event === "live_lost").length >= 2, "tried again");
    } finally {
      await deaf.close();
    }
  });

  it("after closing, nobody is told anything and stopping a watch is harmless", async () => {
    const live = feed();
    await until(() => live.listening, "listening");
    let told = 0;
    const stop = live.watch("deal-x", () => {
      told += 1;
    });
    await live.close();
    stop();
    expect([live.watching, live.listening]).toEqual([0, false]);
    await notify("deal-x");
    await settle();
    expect(told).toBe(0);
  });
});
