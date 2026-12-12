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

/**
 * How long one statement inside a transaction may run (security audit, Dec 2026, S6): a query that goes wrong, or a
 * request built to be slow, fails instead of holding a connection and its locks. Set the same way as the limit above.
 * Statements outside a transaction are bounded by the login's own `statement_timeout`, which start-up checks.
 */
export const STATEMENT_MS = 15_000;

/** A connection pool. A pg Pool fits. */
export interface Pool extends Queryable {
  connect(): Promise<Connection>;
}

/** Errors PostgreSQL raises when two transactions got in each other's way. Running the work again is the right answer. */
const RETRYABLE = new Set(["40001", "40P01"]);

function hasCode(error: unknown): boolean {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";
}

export function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code } = error as { code?: unknown };
  return typeof code === "string" && RETRYABLE.has(code);
}

/** Whether the transaction was rolled back. When not, the connection must not go back to the pool (review of #115). */
async function rollback(connection: Connection): Promise<boolean> {
  try {
    await connection.query("ROLLBACK");
    return true;
  } catch {
    // The connection is broken, or in a state nobody knows; the original error is the one worth reporting.
    return false;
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
  acting?: Acting,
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
    // Set when the connection must be thrown away whatever the server said: never given back with a transaction open.
    let unsafe: Error | undefined;
    try {
      // One round trip: the limit holds for this transaction only. Two statements in one query need pg's simple protocol,
      // which it uses for a query without parameters (never set `queryMode: "extended"` on the pool).
      await connection.query(
        `BEGIN; SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(idleInTransactionMs)}; SET LOCAL statement_timeout = ${STATEMENT_MS}`,
      );
      // The organisation or the person this transaction acts for: row-level security shows only their rows (ADR 0006,
      // section 2; migration 0080).
      if (acting !== undefined) await connection.query(`SELECT set_config('app.${acting.kind}', $1, true)`, [acting.id]);
      const result = await work(connection);
      await connection.query(result.ok ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      // A transaction left open would carry its settings, the organisation it acted for among them, to the next borrower.
      if (!(await rollback(connection))) unsafe = new Error("the transaction could not be rolled back");
      // An error from the server itself (it has a SQLSTATE: a shutdown during a statement, say) is passed on as it is. Only
      // a bare "not queryable" is replaced by the server's own reason, kept from the first error it sent (review of #99).
      if (broken !== undefined && error !== broken && !hasCode(error)) throw new Error(`the database ended the session: ${broken.message}`, { cause: broken });
      if (attempt >= attempts || !isRetryable(error)) throw error;
    } finally {
      connection.removeListener("error", onError);
      connection.release(broken ?? unsafe);
    }
  }
}

/**
 * Who a transaction acts for, which row-level security narrows what it sees to: an organisation (or every one, `*`), or
 * one person, who then sees only their own deals and what hangs off them, and only their own account, sessions, devices,
 * passkeys and Telegram link (migration 0080). Never both: an organisation's transaction is the organisation's.
 */
type Acting = { readonly kind: "tenant"; readonly id: string } | { readonly kind: "person"; readonly id: string };

/** What a transaction may act for: one organisation by its id, or every one (`*`), which system work sets on purpose. */
const TENANT = /^(\*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Runs `work` in one transaction that acts for one organisation (ADR 0006, section 2): its own tables show only that
 * organisation's rows, and deals only its deals (migration 0053). Every organisation route uses this, never `transact` alone.
 */
export function transactFor<T, E>(pool: Pool, tenant: string, work: (tx: Queryable) => Promise<Result<T, E>>, attempts = 3): Promise<Result<T, E>> {
  if (!TENANT.test(tenant)) throw new Error("a tenant is an organisation's id or *");
  return transact(pool, work, attempts, IDLE_IN_TRANSACTION_MS, { kind: "tenant", id: tenant });
}

/** A party id as deals keep it (1 to 100 characters): an account's id, or in test mode a sandbox person's name. */
const PERSON = /^[^\u0000-\u001f]{1,100}$/u;

/**
 * Runs `work` in one transaction that acts for one person (security audit, Dec 2026, S5): deals show only those they are
 * a party to, with everything that hangs off them, and the person-keyed tables only their own rows. A query that forgets
 * its party check then finds nothing that is not theirs. Every person's own deal and account action uses this.
 */
export function transactAsPerson<T, E>(pool: Pool, person: string, work: (tx: Queryable) => Promise<Result<T, E>>, attempts = 3): Promise<Result<T, E>> {
  if (!PERSON.test(person)) throw new Error("a person is a party id");
  return transact(pool, work, attempts, IDLE_IN_TRANSACTION_MS, { kind: "person", id: person });
}
