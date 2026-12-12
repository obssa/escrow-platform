import type { Queryable } from "@escrow/ledger";
import pg from "pg";
import { LoggableError } from "../platform/loggable.js";

/**
 * What is wrong with the login a connection uses, for the part it plays: the application's (a member of escrow_app
 * only) or the audit check's (a member of escrow_audit only). Neither may be a superuser, make roles, bypass row-level
 * security or own a table of the system: with any of those the database's guards are gone (security review,
 * 1 Dec 2026). Empty when all is well.
 */
/**
 * Built-in roles as good as a superuser here: they run programs or write files on the server, or write every table
 * whatever its grants (review of #113).
 */
const POWERFUL = [
  "pg_execute_server_program",
  "pg_read_server_files",
  "pg_write_server_files",
  "pg_write_all_data",
  "pg_read_all_data",
  "pg_maintain",
  "pg_create_subscription",
] as const;

export async function loginProblems(db: Queryable, part: "app" | "audit"): Promise<readonly string[]> {
  // The login itself and every role it can act as (SET ROLE): granting the owner to the application's login is the
  // same as using the owner's (review of the security fixes, 1 Dec 2026).
  const found = await db.query(
    `WITH mine AS (SELECT oid, rolname, rolsuper, rolcreaterole, rolbypassrls, rolreplication FROM pg_roles WHERE pg_has_role(current_user, oid, 'MEMBER'))
     SELECT coalesce(bool_or(rolsuper), false) AS super, coalesce(bool_or(rolcreaterole), false) AS createrole,
            coalesce(bool_or(rolbypassrls), false) AS bypassrls, coalesce(bool_or(rolreplication), false) AS replication,
            coalesce(array_agg(rolname::text ORDER BY rolname) FILTER (WHERE rolname IN (${POWERFUL.map((r) => `'${r}'`).join(", ")})), '{}') AS powerful,
            EXISTS (SELECT 1 FROM pg_roles g WHERE g.rolname = 'escrow_app') AND pg_has_role(current_user, 'escrow_app', 'MEMBER') AS app,
            EXISTS (SELECT 1 FROM pg_roles g WHERE g.rolname = 'escrow_audit') AND pg_has_role(current_user, 'escrow_audit', 'MEMBER') AS audit,
            EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE c.relowner IN (SELECT oid FROM mine) AND n.nspname IN ('app', 'ledger', 'audit', 'public'))
            OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner IN (SELECT oid FROM mine) AND n.nspname IN ('app', 'ledger', 'audit'))
            OR EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
                        WHERE f.proowner IN (SELECT oid FROM mine) AND n.nspname IN ('app', 'ledger', 'audit')) AS owns
       FROM mine`,
  );
  const login = found.rows[0] as {
    super: boolean;
    createrole: boolean;
    bypassrls: boolean;
    replication: boolean;
    powerful: readonly string[];
    app: boolean;
    audit: boolean;
    owns: boolean;
  };
  const problems: string[] = [];
  if (login.super) problems.push("is a superuser, or can act as one");
  if (login.createrole) problems.push("may make roles");
  if (login.bypassrls) problems.push("bypasses row-level security");
  if (login.replication) problems.push("may start replication, which reads every row");
  if (login.powerful.length > 0) problems.push(`is a member of ${login.powerful.join(", ")}`);
  if (login.owns) problems.push("owns tables, schemas or functions of the system, or can act as a role that does");
  if (!login.super) {
    if (part === "app" && !login.app) problems.push("is not a member of escrow_app");
    if (part === "app" && login.audit) problems.push("is a member of escrow_audit, which only the audit check's login may be");
    if (part === "audit" && !login.audit) problems.push("is not a member of escrow_audit");
    if (part === "audit" && login.app) problems.push("is a member of escrow_app, which only the application's login may be");
  }
  return problems;
}

/**
 * Whether a statement outside a transaction may run for ever on this login: `statement_timeout` is 0. Inside a
 * transaction the API sets its own limit (platform/db.ts); outside one only the login's setting bounds a query (security
 * audit, Dec 2026, S6). Set it with `ALTER ROLE <login> SET statement_timeout = '30s'`.
 */
export async function statementsUnbounded(db: Queryable): Promise<boolean> {
  const found = await db.query("SELECT current_setting('statement_timeout') = '0' AS unbounded");
  return (found.rows[0] as { unbounded: boolean }).unbounded;
}

/** Refuses to start with a login that has too much power or the wrong part. */
export async function checkLogins(
  app: Queryable,
  audit: Queryable | null,
  /** Other logins the service holds, by the setting that names them, each with its address. */
  also: readonly (readonly [setting: string, url: string])[] = [],
): Promise<void> {
  let auditProblems: readonly string[] = [];
  if (audit !== null)
    try {
      auditProblems = await loginProblems(audit, "audit");
    } catch {
      // Not reachable now: the service still starts, and the worker says each round that the check failed.
    }
  // Live status's own login (ADR 0010) and the replica's (ADR 0011) are held all the time, so each must be no more than
  // the application's (review of #191).
  const alsoProblems: string[] = [];
  for (const [setting, url] of also) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
    try {
      await client.connect();
      for (const problem of await loginProblems(client, "app")) alsoProblems.push(`the ${setting} login ${problem}`);
    } catch {
      // Not reachable now: the service still starts. The feed keeps trying and pages check by themselves meanwhile; reads
      // go to the primary until the replica answers.
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  const problems = [
    ...(await loginProblems(app, "app")).map((problem) => `the DATABASE_URL login ${problem}`),
    ...alsoProblems,
    ...auditProblems.map((problem) => `the AUDIT_DATABASE_URL login ${problem}`),
  ];
  if (problems.length > 0) throw new LoggableError(`refused to start: ${problems.join("; ")}`);
}
