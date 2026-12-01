import type { Queryable } from "@escrow/ledger";
import { LoggableError } from "../platform/loggable.js";

/**
 * What is wrong with the login a connection uses, for the part it plays: the application's (a member of escrow_app
 * only) or the audit check's (a member of escrow_audit only). Neither may be a superuser, make roles, bypass row-level
 * security or own a table of the system: with any of those the database's guards are gone (security review,
 * 1 Dec 2026). Empty when all is well.
 */
export async function loginProblems(db: Queryable, part: "app" | "audit"): Promise<readonly string[]> {
  const found = await db.query(
    `SELECT r.rolsuper AS super, r.rolcreaterole AS createrole, r.rolbypassrls AS bypassrls,
            EXISTS (SELECT 1 FROM pg_roles g WHERE g.rolname = 'escrow_app') AND pg_has_role(current_user, 'escrow_app', 'MEMBER') AS app,
            EXISTS (SELECT 1 FROM pg_roles g WHERE g.rolname = 'escrow_audit') AND pg_has_role(current_user, 'escrow_audit', 'MEMBER') AS audit,
            EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE c.relowner = r.oid AND n.nspname IN ('app', 'ledger', 'audit', 'public')) AS owns
       FROM pg_roles r WHERE r.rolname = current_user`,
  );
  const login = found.rows[0] as { super: boolean; createrole: boolean; bypassrls: boolean; app: boolean; audit: boolean; owns: boolean };
  const problems: string[] = [];
  if (login.super) problems.push("is a superuser");
  if (login.createrole) problems.push("may make roles");
  if (login.bypassrls) problems.push("bypasses row-level security");
  if (login.owns) problems.push("owns tables of the system");
  if (!login.super) {
    if (part === "app" && !login.app) problems.push("is not a member of escrow_app");
    if (part === "app" && login.audit) problems.push("is a member of escrow_audit, which only the audit check's login may be");
    if (part === "audit" && !login.audit) problems.push("is not a member of escrow_audit");
    if (part === "audit" && login.app) problems.push("is a member of escrow_app, which only the application's login may be");
  }
  return problems;
}

/** Refuses to start with a login that has too much power or the wrong part. */
export async function checkLogins(app: Queryable, audit: Queryable | null): Promise<void> {
  let auditProblems: readonly string[] = [];
  if (audit !== null)
    try {
      auditProblems = await loginProblems(audit, "audit");
    } catch {
      // Not reachable now: the service still starts, and the worker says each round that the check failed.
    }
  const problems = [
    ...(await loginProblems(app, "app")).map((problem) => `the DATABASE_URL login ${problem}`),
    ...auditProblems.map((problem) => `the AUDIT_DATABASE_URL login ${problem}`),
  ];
  if (problems.length > 0) throw new LoggableError(`refused to start: ${problems.join("; ")}`);
}
