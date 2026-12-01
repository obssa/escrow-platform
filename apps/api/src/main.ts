import { readConfig } from "./runtime/config.js";
import { jsonReporter } from "./runtime/log.js";
import { start } from "./runtime/start.js";

/**
 * The process entry point: `pnpm --filter @escrow/api start`.
 * Reads the configuration, starts the service, and stops it cleanly on Ctrl+C or a stop signal.
 */

const reporter = jsonReporter((text) => process.stdout.write(text));

const config = readConfig(process.env);
if (!config.ok) {
  for (const problem of config.error) process.stderr.write(`configuration: ${problem}\n`);
  process.exit(1);
}

let running: Awaited<ReturnType<typeof start>>;
try {
  running = await start(config.value, reporter);
} catch (error) {
  // A refusal to start (a database login with too much power, say) says why; nothing else is written.
  process.stderr.write(`start-up: ${error instanceof Error && error.name === "LoggableError" ? error.message : "failed"}\n`);
  process.exit(1);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void running.stop().then(() => process.exit(0));
  });
}
