import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Pool } from "../platform/db.js";
import type { Metrics, Sample } from "../platform/metrics.js";
import { observe } from "./observed.js";
import type { Reporter } from "./start.js";

/**
 * The measurements' own port (METRICS_PORT; docs/02, section 11). Separate from the API's, so the load balancer never
 * forwards it and nothing on the API's side can reach it. One address, `GET /metrics`; anything else is not found.
 */
export interface MetricsServer {
  /** The port it listens on: the one asked for, or the one given when 0 was asked for. */
  readonly port: number;
  close(): Promise<void>;
}

export async function serveMetrics(where: { readonly host: string; readonly port: number }, render: () => Promise<string>): Promise<MetricsServer> {
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/metrics") {
      response.writeHead(404).end();
      return;
    }
    render().then(
      (text) => response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" }).end(text),
      () => response.writeHead(500).end(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(where.port, where.host, () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** How long the database's figures are kept and served again, so scrapes close together read the database once. */
export const OBSERVE_FRESH_MS = 5_000;
/** The longest a scrape waits for the database's figures; under Prometheus's own 10 s limit. */
export const OBSERVE_DEADLINE_MS = 3_000;
/** How finely the event loop's delay is measured; taken off what is reported, since every measure includes it. */
const DELAY_RESOLUTION_MS = 20;

/**
 * What a scrape answers: what the process recorded, how it is doing itself, and what the database says. The database is
 * read on a pool of its own (one connection, given in `pool`), never the one that moves money, at most once at a time
 * and once every `OBSERVE_FRESH_MS`, and a scrape waits for it at most `OBSERVE_DEADLINE_MS` (review of #173). When it
 * cannot be read in time, the last figures read are served again with `escrow_observe_ok` at 0, so an alert sees that
 * and the other alerts do not lose their series.
 */
export function scrape(
  metrics: Metrics,
  pool: Pool,
  where: { readonly mode: string; readonly provider: string },
  now: () => number,
  report: Reporter,
  deadlineMs: number = OBSERVE_DEADLINE_MS,
): { render: () => Promise<string>; stop: () => void } {
  const delay = monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS });
  delay.enable();
  let last: { readonly at: number; readonly samples: Sample[] } | null = null;
  let reading: Promise<Sample[]> | null = null;

  const figures = async (): Promise<{ readonly samples: Sample[]; readonly fresh: boolean }> => {
    if (last !== null && now() - last.at < OBSERVE_FRESH_MS) return { samples: last.samples, fresh: true };
    // One reading at a time: a scrape that comes while one is out waits for that one.
    if (reading === null) {
      const started = observe(pool, where, now());
      reading = started;
      started
        .then((samples) => {
          last = { at: now(), samples };
        })
        .catch((error: unknown) => report.error("metrics", error))
        .finally(() => {
          reading = null;
        });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), deadlineMs);
    });
    try {
      const samples = await Promise.race([reading, late]);
      if (samples !== null) return { samples, fresh: true };
    } catch {
      // Said once, where the reading was started.
    } finally {
      clearTimeout(timer);
    }
    return { samples: last?.samples ?? [], fresh: false };
  };

  return {
    render: async () => {
      const own: Sample[] = [
        { name: "escrow_process_resident_memory_bytes", help: "Memory the process holds.", value: process.memoryUsage.rss() },
        {
          name: "escrow_event_loop_delay_p99_seconds",
          help: "How late the process ran what was due, slowest 1% since the last scrape.",
          value: Math.max(0, delay.percentile(99) / 1e6 - DELAY_RESOLUTION_MS) / 1_000,
        },
      ];
      delay.reset();
      const { samples, fresh } = await figures();
      return metrics.render([
        ...own,
        { name: "escrow_observe_ok", help: "1 when the database's figures were read in time for this scrape.", value: fresh ? 1 : 0 },
        ...samples,
      ]);
    },
    stop: () => delay.disable(),
  };
}
