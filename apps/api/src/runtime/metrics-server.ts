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

/**
 * What a scrape answers: what the process recorded, how it is doing itself, and what the database says now. When the
 * database cannot be read, the rest is still answered, with `escrow_observe_ok` at 0 so an alert sees it.
 */
export function scrape(metrics: Metrics, pool: Pool, mode: string, now: () => number, report: Reporter): { render: () => Promise<string>; stop: () => void } {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  return {
    render: async () => {
      const own: Sample[] = [
        { name: "escrow_process_resident_memory_bytes", help: "Memory the process holds.", value: process.memoryUsage.rss() },
        {
          name: "escrow_event_loop_delay_p99_seconds",
          help: "How late the process ran what was due, slowest 1% since the last scrape.",
          value: delay.percentile(99) / 1e9,
        },
      ];
      delay.reset();
      let read: Sample[] = [];
      let readable = 1;
      try {
        read = await observe(pool, mode, now());
      } catch (error) {
        readable = 0;
        report.error("metrics", error);
      }
      return metrics.render([
        ...own,
        { name: "escrow_observe_ok", help: "1 when the database's figures could be read for this scrape.", value: readable },
        ...read,
      ]);
    },
    stop: () => delay.disable(),
  };
}
