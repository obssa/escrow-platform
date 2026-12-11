import { randomBytes } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { loadMigrations, type Migration, migrate } from "../src/migrate.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** Set by test/global-setup.ts: the PostgreSQL started for this test run. */
    postgresUri: string;
  }
}

export interface TestDatabase {
  /** Connected as the owner of the ledger tables. Used to migrate and to try things the application may not do. */
  readonly owner: pg.Client;
  /** Connected as the application: a login that is only a member of escrow_app. */
  readonly app: pg.Pool;
  readonly appUri: string;
  /** Connected as a login that is only a member of escrow_audit: the one that may run the audit log's check. */
  readonly audit: pg.Pool;
  readonly auditUri: string;
  readonly ownerUri: string;
  close(): Promise<void>;
}

const unique = (): string => randomBytes(6).toString("hex");

/** A new, empty database with the ledger migrated into it, and an application login. */
export async function freshDatabase(options: { readonly migrated?: boolean; readonly migrations?: readonly Migration[] } = {}): Promise<TestDatabase> {
  const rootUri = inject("postgresUri");
  const name = `t_${unique()}`;
  const login = `app_${unique()}`;
  const password = unique();

  const root = new pg.Client({ connectionString: rootUri });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();

  const ownerUri = new URL(rootUri);
  ownerUri.pathname = `/${name}`;
  const owner = new pg.Client({ connectionString: ownerUri.toString() });
  await owner.connect();
  if (options.migrated !== false) await migrate(owner, options.migrations ?? loadMigrations());

  // The group role is made by the first migration. Make it here too so an unmigrated database still gets a login.
  await owner.query("DO $$ BEGIN CREATE ROLE escrow_app NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$");
  await owner.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE escrow_app`);
  // As infra/local/init.sql sets it for the application's login: statements outside a transaction are bounded too.
  await owner.query(`ALTER ROLE ${login} SET statement_timeout = '30s'`);

  const appUri = new URL(ownerUri);
  appUri.username = login;
  appUri.password = password;
  const app = new pg.Pool({ connectionString: appUri.toString(), max: 10 });

  await owner.query("DO $$ BEGIN CREATE ROLE escrow_audit NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$");
  const auditLogin = `audit_${unique()}`;
  await owner.query(`CREATE ROLE ${auditLogin} LOGIN PASSWORD '${password}' IN ROLE escrow_audit`);
  const auditUri = new URL(ownerUri);
  auditUri.username = auditLogin;
  auditUri.password = password;
  const audit = new pg.Pool({ connectionString: auditUri.toString(), max: 2 });

  return {
    owner,
    app,
    appUri: appUri.toString(),
    audit,
    auditUri: auditUri.toString(),
    ownerUri: ownerUri.toString(),
    close: async () => {
      await app.end();
      await audit.end();
      await owner.end();
    },
  };
}

/** Runs `work` in one transaction on its own connection. Rolls back when it throws. */
export async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** The SQLSTATE of a failed query, or the error itself when it was not a database error. */
export async function sqlStateOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return "no error";
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error ? error.code : error;
  }
}
