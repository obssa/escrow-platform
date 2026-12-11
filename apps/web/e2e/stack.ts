import { type ChildProcess, execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";

/**
 * Starts the whole system for the browser tests, the same way it runs in the sandbox:
 * PostgreSQL in Docker, the API with its worker (test mode, simulated provider), the web server and the back office.
 */

export const API_PORT = 18_080;
export const WEB_PORT = 13_000;
export const API_URL = `http://127.0.0.1:${API_PORT}`;
// A host name, not an IP address: browsers make passkeys only for a name.
export const WEB_URL = `http://localhost:${WEB_PORT}`;
export const BACKOFFICE_PORT = 13_100;
export const BACKOFFICE_URL = `http://localhost:${BACKOFFICE_PORT}`;
/** The back office's secret: with it set, the API's staff routes answer only the back office (review of #74). */
export const OFFICE_SECRET = "o".repeat(32);

const root = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

async function waitFor(url: string, child: ChildProcess, name: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${name} stopped with code ${child.exitCode}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${name} did not start`);
}

function start(name: string, args: readonly string[], cwd: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[${name}] ${chunk}`));
  return child;
}

export default async function setup(): Promise<() => Promise<void>> {
  execSync("corepack pnpm build", { cwd: root("apps/web"), stdio: "pipe", env: { ...process.env, SESSION_SECRET: "b".repeat(32) } });
  execSync("corepack pnpm build", { cwd: root("apps/backoffice"), stdio: "pipe", env: { ...process.env, SESSION_SECRET: "b".repeat(32) } });

  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer("postgres:18.7-alpine").start();
  const owner = container.getConnectionUri();
  // Only for tests that must move a deadline into the past (the API's own tests move their clock instead).
  process.env["E2E_DATABASE_URL"] = owner;
  const admin = new pg.Client({ connectionString: owner });
  await admin.connect();
  await admin.query("DO $$ BEGIN CREATE ROLE escrow_app NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
  await admin.query("CREATE ROLE e2e_api LOGIN PASSWORD 'e2e-api' IN ROLE escrow_app");
  await admin.query("DO $$ BEGIN CREATE ROLE escrow_audit NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
  await admin.query("CREATE ROLE e2e_audit LOGIN PASSWORD 'e2e-audit' IN ROLE escrow_audit");
  await admin.end();
  const app = new URL(owner);
  app.username = "e2e_api";
  app.password = "e2e-api";
  const audit = new URL(owner);
  audit.username = "e2e_audit";
  audit.password = "e2e-audit";

  const api = start("api", ["--import", "tsx", "src/main.ts"], root("apps/api"), {
    DATABASE_URL: app.toString(),
    AUDIT_DATABASE_URL: audit.toString(),
    HANDOVER_CODE_SECRET: "k".repeat(32),
    ACCOUNTS_SECRET: "c".repeat(32),
    PAYOUT_FINGERPRINT_SECRET: "f".repeat(32),
    WEBHOOK_SECRETS_KEY: "e2e-webhook-secrets-key-0123456789abcdef",
    API_CLIENT_SECRET: "w".repeat(32),
    MIGRATION_DATABASE_URL: owner,
    PORT: String(API_PORT),
    PASSKEY_ORIGIN: WEB_URL,
    STAFF_PASSKEY_ORIGIN: BACKOFFICE_URL,
    STAFF_CLIENT_SECRET: OFFICE_SECRET,
    MODE: "test",
    WORKER_INTERVAL_MS: "100",
    // The tests name their people and staff by header, as the local sandbox lets them (security audit, S1).
    INSECURE_LOCAL_SANDBOX: "1",
  });
  await waitFor(`${API_URL}/readyz`, api, "api");

  const web = start("web", [root("apps/web/node_modules/@react-router/serve/bin.cjs"), "./build/server/index.js"], root("apps/web"), {
    PORT: String(WEB_PORT),
    HOST: "127.0.0.1",
    API_URL,
    PUBLIC_URL: WEB_URL,
    API_CLIENT_SECRET: "w".repeat(32),
    SESSION_SECRET: "e".repeat(32),
    NODE_ENV: "production",
    INSECURE_LOCAL_SANDBOX: "1",
  });
  await waitFor(WEB_URL, web, "web");

  const backoffice = start(
    "backoffice",
    [root("apps/backoffice/node_modules/@react-router/serve/bin.cjs"), "./build/server/index.js"],
    root("apps/backoffice"),
    {
      PORT: String(BACKOFFICE_PORT),
      HOST: "127.0.0.1",
      API_URL,
      PUBLIC_URL: BACKOFFICE_URL,
      SESSION_SECRET: "s".repeat(32),
      STAFF_CLIENT_SECRET: OFFICE_SECRET,
      NODE_ENV: "production",
      INSECURE_LOCAL_SANDBOX: "1",
    },
  );
  await waitFor(`${BACKOFFICE_URL}/sign-in`, backoffice, "backoffice");

  return async () => {
    backoffice.kill();
    web.kill();
    api.kill();
    await container.stop();
  };
}
