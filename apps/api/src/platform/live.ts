import { randomUUID } from "node:crypto";
import pg from "pg";

/**
 * Live deal status (ADR 0010): the database says which deal changed, and each API process tells the pages it has open
 * for that deal. A trigger on the deal's records calls `pg_notify` with the deal's id when its transaction commits
 * (migration 0075); one connection per process LISTENs. It carries only the id: a page that hears of a change reads the
 * deal again, through the ordinary route and its checks.
 */

export const LIVE_CHANNEL = "deal_changed";

export interface LiveFeed {
  /**
   * Calls `changed` each time the deal changes, and whenever a change may have been missed (the connection was lost, or
   * came back). Returns a function that stops it. Never throws, and `changed` never runs inside it.
   */
  watch(dealId: string, changed: () => void): () => void;
  /** How many pages are watching, every deal together. */
  readonly watching: number;
  /** Whether the connection is listening now. */
  readonly listening: boolean;
  /** Stops listening and closes the connection; nobody is told of a change after it. */
  close(): Promise<void>;
}

export interface LiveOptions {
  /** A connection that keeps its session: straight to PostgreSQL, never through a pooler in transaction mode (LISTEN needs it). */
  readonly connectionString: string;
  /** Something went wrong with the connection; it is opened again. Never personal data. */
  readonly report: (event: "live_lost" | "live_listening" | "live_watcher_failed", error?: unknown) => void;
  /** How long to wait before opening it again after it was lost or could not be opened. */
  readonly retryMs?: number;
}

const RETRY_MS = 2_000;
const CONNECT_MS = 10_000;

export function listenForChanges(options: LiveOptions): LiveFeed {
  const watchers = new Map<string, Set<() => void>>();
  let watching = 0;
  let client: pg.Client | null = null;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  // The first connection has nothing to have missed; any later one may have.
  let missed = false;

  const tell = (each: () => void): void => {
    try {
      each();
    } catch (error) {
      options.report("live_watcher_failed", error);
    }
  };
  const everyone = (): void => {
    for (const set of watchers.values()) for (const each of [...set]) tell(each);
  };

  const schedule = (): void => {
    if (closed || retry !== null) return;
    retry = setTimeout(() => {
      retry = null;
      void open();
    }, options.retryMs ?? RETRY_MS);
  };

  const lost = (lostClient: pg.Client, error?: unknown): void => {
    if (client !== lostClient) return;
    client = null;
    if (closed) return;
    options.report("live_lost", error);
    // What changed while it was down is not known: every page reads its deal again, now and once it is back.
    missed = true;
    everyone();
    schedule();
  };

  const open = async (): Promise<void> => {
    if (closed) return;
    const next = new pg.Client({ connectionString: options.connectionString, connectionTimeoutMillis: CONNECT_MS });
    next.on("error", (error) => lost(next, error));
    next.on("end", () => lost(next));
    next.on("notification", (message) => {
      if (message.channel !== LIVE_CHANNEL || message.payload === undefined) return;
      for (const each of [...(watchers.get(message.payload) ?? [])]) tell(each);
    });
    try {
      await next.connect();
      await next.query(`LISTEN ${LIVE_CHANNEL}`);
    } catch (error) {
      options.report("live_lost", error);
      await next.end().catch(() => undefined);
      schedule();
      return;
    }
    if (closed) {
      await next.end().catch(() => undefined);
      return;
    }
    client = next;
    options.report("live_listening");
    if (missed) everyone();
  };

  void open();

  return {
    watch(dealId, changed) {
      let set = watchers.get(dealId);
      if (set === undefined) {
        set = new Set();
        watchers.set(dealId, set);
      }
      // Each watch is its own, even when the same function watches twice.
      const own = (): void => changed();
      set.add(own);
      watching += 1;
      let stopped = false;
      return () => {
        // After close, everyone was already let go.
        if (stopped || closed) return;
        stopped = true;
        watching -= 1;
        const current = watchers.get(dealId);
        current?.delete(own);
        if (current?.size === 0) watchers.delete(dealId);
      };
    },
    get watching() {
      return watching;
    },
    get listening() {
      return client !== null;
    },
    async close() {
      closed = true;
      if (retry !== null) clearTimeout(retry);
      retry = null;
      const last = client;
      client = null;
      watchers.clear();
      watching = 0;
      await last?.end().catch(() => undefined);
    },
  };
}

/**
 * Whether a notice sent through the service's own pool is heard by the feed within the time given: false when the feed
 * listens through a pooler in transaction mode, or on another database, where pages would never hear of a change.
 */
export async function hearsItself(feed: LiveFeed, pool: { query(text: string, values: unknown[]): Promise<unknown> }, withinMs: number): Promise<boolean> {
  const until = Date.now() + withinMs;
  while (!feed.listening) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const probe = `probe-${randomUUID()}`;
  return await new Promise<boolean>((resolve) => {
    const done = (answer: boolean): void => {
      clearTimeout(timer);
      stop();
      resolve(answer);
    };
    const timer = setTimeout(() => done(false), Math.max(0, until - Date.now()));
    const stop = feed.watch(probe, () => done(true));
    pool.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, probe]).catch(() => done(false));
  });
}
