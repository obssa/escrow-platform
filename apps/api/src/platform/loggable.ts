/**
 * An error whose message holds no personal data and no secret (only table names, ids, counts, hashes and fixed words),
 * so the service's log writes it in full. Every other error is logged by its kind and code only (docs/04: never log
 * personal data). The audit log's alarms are such errors: a log line that only said "Error" could not tell a changed
 * record from a passing stall (security review, 1 Dec 2026).
 */
export class LoggableError extends Error {
  override readonly name = "LoggableError";
}
