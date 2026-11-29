import { readConfig } from "./runtime/config.js";
import { type Reporter, start } from "./runtime/start.js";

/**
 * The process entry point: `pnpm --filter @escrow/api start`.
 * Reads the configuration, starts the service, and stops it cleanly on Ctrl+C or a stop signal.
 */

const line = (level: string, event: string, details: object = {}): void => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, ...details })}\n`);
};

const reporter: Reporter = {
  info: (event, details) => line("info", event, details),
  // Only the kind of error and where it happened are written. Messages can contain data that does not belong in logs.
  error: (where, error) =>
    line("error", where, { name: error instanceof Error ? error.name : typeof error, code: (error as { code?: unknown } | null)?.code ?? null }),
};

const config = readConfig(process.env);
if (!config.ok) {
  for (const problem of config.error) process.stderr.write(`configuration: ${problem}\n`);
  process.exit(1);
}

const running = await start(config.value, reporter);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void running.stop().then(() => process.exit(0));
  });
}
