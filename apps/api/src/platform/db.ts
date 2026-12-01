import type { Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";

/**
 * Transactions. See docs/02-architecture.md, section 4.
 *
 * One transaction covers a state change, its ledger entry, its audit record and its outbox event:
 * either all happen or none. Nothing outside the database (no provider call, no message) may be
 * done inside `work`, because `work` can run more than once.
 */

export interface Connection extends Queryable {
  /** Given an error, the connection is broken: the pool closes it instead of handing it out again. */
  release(error?: Error): void;
  /**
   * The server can end a session while it is held (a transaction left idle too long, a restart). A pg client says so
   * by an "error" event, which with no listener would end the process: transactions listen while they hold one.
   */
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * How long a transaction may sit idle before the server ends its session. The application never waits inside one (no
 * provider call, no message), so only a fault leaves one open, and an open one would hold back the audit log's sealing
 * (docs/03, section 9) and keep its locks. Set inside each transaction (`SET LOCAL`), not as a connection's startup
 * parameter, which a pooler in transaction mode (PgBouncer, docs/02) refuses (review of #98).
 */
export const IDLE_IN_TRANSACTION_MS = 30_000;

/** A connection pool. A pg Pool fits. */
export interface Pool extends Queryable {
  connect(): Promise<Connection>;
}

/** Errors PostgreSQL raises when two transactions got in each other's way. Running the work again is the right answer. */
const RETRYABLE = new Set(["40001", "40P01"]);

export function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code } = error as { code?: unknown };
  return typeof code === "string" && RETRYABLE.has(code);
}

async function rollback(connection: Connection): Promise<void> {
  try {
    await connection.query("ROLLBACK");
  } catch {
    // The connection is already broken. The pool replaces it; the original error is the one worth reporting.
  }
}

/**
 * Runs `work` in one transaction. Commits when it returns a success, rolls back when it returns
 * a failure or throws. When PostgreSQL reports a conflict with another transaction, the whole
 * of `work` is run again, up to `attempts` times in total.
 */
export async function transact<T, E>(
  pool: Pool,
  work: (tx: Queryable) => Promise<Result<T, E>>,
  attempts = 3,
  idleInTransactionMs = IDLE_IN_TRANSACTION_MS,
): Promise<Result<T, E>> {
  for (let attempt = 1; ; attempt += 1) {
    const connection = await pool.connect();
    // An error the server sends while this connection is held breaks it: its next query fails, and the process carries on.
    let broken: Error | undefined;
    const onError = (error: Error): void => {
      // The first is the server's own reason; those after it only say the connection went.
      broken ??= error;
    };
    connection.on("error", onError);
    try {
      // One round trip: the limit holds for this transaction only.
      await connection.query(`BEGIN; SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(idleInTransactionMs)}`);
      const result = await work(connection);
      await connection.query(result.ok ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await rollback(connection);
      // The server's own reason (a transaction left idle too long, a restart) rather than only "not queryable".
      if (broken !== undefined && error !== broken) throw new Error(`the database ended the session: ${broken.message}`, { cause: broken });
      if (attempt >= attempts || !isRetryable(error)) throw error;
    } finally {
      connection.removeListener("error", onError);
      connection.release(broken);
    }
  }
}
