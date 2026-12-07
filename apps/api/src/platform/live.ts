import { randomUUID } from "node:crypto";
import pg from "pg";

/**
 * Live deal status (ADR 0010): the database says which deal changed, and each API process tells the pages it has open
 * for that deal. A trigger on the deal's records calls `pg_notify` with the deal's id when its transaction commits
 * (migration 0075); one connection per process LISTENs. It carries only the id: a page that hears of a change reads the
 * deal again, through the ordinary route and its checks.
 *
 * A connection that seems open can hear nothing: through a pooler in transaction mode, or half-open after a failover.
 * So the feed proves itself: it sends a notice of its own through the service's pool and waits to hear it, when it
 * starts listening and every minute after. Until it has, and as soon as a proof fails, it is not `listening`: the
 * service then opens no stream, and pages check by themselves (review of #191).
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
  /** Whether it is listening now, and has heard its own notice. */
  readonly listening: boolean;
  /** Stops listening and closes the connection; nobody is told of a change after it. */
  close(): Promise<void>;
}

export interface LiveOptions {
  /** A connection that keeps its session: straight to PostgreSQL, never through a pooler in transaction mode (LISTEN needs it). */
  readonly connectionString: string;
  /** What happened to the connection. Never personal data. */
  readonly report: (event: "live_lost" | "live_listening" | "live_deaf" | "live_watcher_failed", error?: unknown) => void;
  /** Sends a notice through the service's own connections, for the feed to prove it hears. Unset: not proven, only listening. */
  readonly notify?: (payload: string) => Promise<unknown>;
  /** How often it proves itself again, and how long it waits to hear its notice. */
  readonly proveEveryMs?: number;
  readonly proveWithinMs?: number;
  /** How long to wait before opening it again after it was lost or could not be opened. */
  readonly retryMs?: number;
  /** When a change may have been missed, pages are told over this long, not all at once. */
  readonly spreadMs?: number;
}

const RETRY_MS = 2_000;
const CONNECT_MS = 10_000;
const PROVE_EVERY_MS = 60_000;
const PROVE_WITHIN_MS = 5_000;
const SPREAD_MS = 3_000;

export function listenForChanges(options: LiveOptions): LiveFeed {
  const watchers = new Map<string, Set<() => void>>();
  const proofs = new Map<string, () => void>();
  let watching = 0;
  let client: pg.Client | null = null;
  let proven = false;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let proving: ReturnType<typeof setTimeout> | null = null;
  const spreading = new Set<ReturnType<typeof setTimeout>>();
  // The first connection has nothing to have missed; any later one may have.
  let missed = false;

  const tell = (each: () => void): void => {
    try {
      each();
    } catch (error) {
      options.report("live_watcher_failed", error);
    }
  };
  const stillWatching = (each: () => void): boolean => [...watchers.values()].some((set) => set.has(each));
  /** Every page reads its deal again, spread over a few seconds so they do not all ask at once. */
  const everyone = (): void => {
    const spread = options.spreadMs ?? SPREAD_MS;
    for (const set of watchers.values())
      for (const each of set) {
        const timer = setTimeout(() => {
          spreading.delete(timer);
          if (stillWatching(each)) tell(each);
        }, Math.random() * spread);
        spreading.add(timer);
      }
  };

  const schedule = (): void => {
    if (closed || retry !== null) return;
    retry = setTimeout(() => {
      retry = null;
      void open();
    }, options.retryMs ?? RETRY_MS);
  };

  const lost = (lostClient: pg.Client, error?: unknown): void => {
    // After close there is no client, so a connection lost then is nobody's.
    if (client !== lostClient) return;
    client = null;
    proven = false;
    if (proving !== null) clearTimeout(proving);
    proving = null;
    options.report("live_lost", error);
    // What changed while it was down is not known: every page reads its deal again, now and once it is back.
    missed = true;
    everyone();
    schedule();
    void lostClient.end().catch(() => undefined);
  };

  /** Sends a notice of its own and waits to hear it. A connection that does not hear it is dropped and opened again. */
  const prove = async (on: pg.Client): Promise<void> => {
    proving = null;
    const send = options.notify;
    let heard = true;
    if (send !== undefined) {
      const probe = `probe-${randomUUID()}`;
      heard = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          proofs.delete(probe);
          resolve(false);
        }, options.proveWithinMs ?? PROVE_WITHIN_MS);
        proofs.set(probe, () => {
          clearTimeout(timer);
          proofs.delete(probe);
          resolve(true);
        });
        send(probe).catch(() => undefined);
      });
    }
    if (client !== on) return;
    if (!heard) {
      options.report("live_deaf");
      lost(on);
      return;
    }
    if (!proven) {
      proven = true;
      options.report("live_listening");
      if (missed) everyone();
    }
    if (send !== undefined) proving = setTimeout(() => void prove(on), options.proveEveryMs ?? PROVE_EVERY_MS);
  };

  const open = async (): Promise<void> => {
    // Keep-alive, so a connection whose other end has gone is noticed rather than waited on for ever.
    const next = new pg.Client({ connectionString: options.connectionString, connectionTimeoutMillis: CONNECT_MS, keepAlive: true });
    next.on("error", (error) => lost(next, error));
    next.on("end", () => lost(next));
    // It listens on one channel only, and PostgreSQL always sends a payload, empty when none was given.
    next.on("notification", (message) => {
      const payload = String(message.payload);
      const proof = proofs.get(payload);
      if (proof !== undefined) return proof();
      for (const each of [...(watchers.get(payload) ?? [])]) tell(each);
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
    await prove(next);
  };

  void open();

  return {
    watch(dealId, changed) {
      if (closed) return () => undefined;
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
        // The deal's set as it is now: once emptied, a later watch makes a new one.
        const current = watchers.get(dealId);
        current?.delete(own);
        if (current?.size === 0) watchers.delete(dealId);
      };
    },
    get watching() {
      return watching;
    },
    get listening() {
      return client !== null && proven;
    },
    async close() {
      closed = true;
      for (const timer of [retry, proving, ...spreading]) if (timer !== null) clearTimeout(timer);
      retry = null;
      proving = null;
      spreading.clear();
      const last = client;
      client = null;
      proven = false;
      watchers.clear();
      watching = 0;
      await last?.end().catch(() => undefined);
    },
  };
}
