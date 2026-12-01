import { LoggableError } from "../platform/loggable.js";
import type { Reporter } from "./start.js";

/**
 * The service's log: one JSON line per event. An error is written by its kind and code only, since messages can hold
 * data that does not belong in logs; an error made to be logged (`LoggableError`, such as the audit log's alarms) is
 * written with its message too.
 */
export function jsonReporter(write: (line: string) => void, now: () => Date = () => new Date()): Reporter {
  const line = (level: string, event: string, details: object = {}): void =>
    write(`${JSON.stringify({ time: now().toISOString(), level, event, ...details })}\n`);
  return {
    info: (event, details) => line("info", event, details),
    error: (where, error) =>
      line("error", where, {
        name: error instanceof Error ? error.name : typeof error,
        code: (error as { code?: unknown } | null)?.code ?? null,
        ...(error instanceof LoggableError ? { message: error.message } : {}),
      }),
  };
}
