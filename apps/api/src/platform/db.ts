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
  on?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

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
export async function transact<T, E>(pool: Pool, work: (tx: Queryable) => Promise<Result<T, E>>, attempts = 3): Promise<Result<T, E>> {
  for (let attempt = 1; ; attempt += 1) {
    const connection = await pool.connect();
    // An error the server sends while this connection is held breaks it: its next query fails, and the process carries on.
    let broken: Error | undefined;
    const onError = (error: Error): void => {
      broken = error;
    };
    connection.on?.("error", onError);
    try {
      await connection.query("BEGIN");
      const result = await work(connection);
      await connection.query(result.ok ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await rollback(connection);
      if (attempt >= attempts || !isRetryable(error)) throw error;
    } finally {
      connection.removeListener?.("error", onError);
      connection.release(broken);
    }
  }
}
