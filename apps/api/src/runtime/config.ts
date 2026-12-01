import { err, ok, type Result } from "@escrow/domain";
import { z } from "zod";

/**
 * Configuration, read from environment variables and checked once at start-up.
 * A wrong or missing value stops the process with a clear message instead of failing later.
 */

const schema = z.object({
  /** The application's own database login. It can only do what the application role is allowed to do. */
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgres:// address"),
  /** Optional. When set, pending migrations are applied at start-up using this login, which must own the tables. */
  MIGRATION_DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, "must be a postgres:// address")
    .optional(),
  /**
   * The audit check's own login, a member of escrow_audit: only it may run the audit log's check (docs/03, section 9).
   * Unset, the log is sealed and watched but not checked, and start-up says so. Live mode will require it.
   */
  AUDIT_DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, "must be a postgres:// address")
    .optional(),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  MODE: z.enum(["test", "live"]).default("test"),
  /** How long the background worker rests between passes, in milliseconds. */
  WORKER_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(1_000),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /** The key for the keyed hash of handover codes. A long random value, kept outside the database and the code. */
  HANDOVER_CODE_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** The accounts' own key: sign-in codes and the PIN's secret. Never the handover key, so neither rotation touches the other. */
  ACCOUNTS_SECRET: z.string().min(32, "must be at least 32 characters"),
  /**
   * The key for the keyed fingerprint of where each payout attempt was sent (never the account itself). Its own key:
   * rotating the handover or accounts key never touches it, and each fingerprint names the key that made it.
   */
  PAYOUT_FINGERPRINT_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** Set to the old PAYOUT_FINGERPRINT_SECRET while rotating it: a payout first sent under it can still be sent again. */
  PAYOUT_FINGERPRINT_SECRET_PREVIOUS: z.string().min(32, "must be at least 32 characters").optional(),
  /** Set to the old ACCOUNTS_SECRET while rotating it: PINs made with it are accepted and made again with the new one. */
  ACCOUNTS_SECRET_PREVIOUS: z.string().min(32, "must be at least 32 characters").optional(),
  /**
   * The web app's own address, which passkeys belong to: its host is the passkeys' site (relying party). A browser takes
   * no IP address for this, so it is a name, such as http://localhost:5173 when trying it locally.
   */
  PASSKEY_ORIGIN: z
    .string()
    .regex(
      /^(https:\/\/(?=[A-Za-z0-9.-]*[A-Za-z])[A-Za-z0-9.-]+|http:\/\/localhost)(:\d+)?$/,
      "must be the web app's origin with a host name (not an IP address), over https except http://localhost",
    )
    .default("http://localhost:5173"),
  /** The back office's own address, which staff passkeys belong to (docs/adr/0005-sign-in.md, section 4). The same rules. */
  STAFF_PASSKEY_ORIGIN: z
    .string()
    .regex(
      /^(https:\/\/(?=[A-Za-z0-9.-]*[A-Za-z])[A-Za-z0-9.-]+|http:\/\/localhost)(:\d+)?$/,
      "must be the back office's origin with a host name (not an IP address), over https except http://localhost",
    )
    .default("http://localhost:5174"),
  /** The secret the web app shows when it names the person's address for the sign-in limits. Optional. */
  API_CLIENT_SECRET: z.string().min(32, "must be at least 32 characters").optional(),
  /**
   * The secret the back office shows the API (review of #74). Set, staff sign-in and staff routes answer only callers
   * showing it; live mode will require it. It must differ from API_CLIENT_SECRET: the public web app never holds it.
   */
  STAFF_CLIENT_SECRET: z.string().min(32, "must be at least 32 characters").optional(),
  /** Addresses of proxies whose X-Forwarded-For is believed (a reverse proxy, a load balancer), comma-separated. */
  TRUST_PROXY: z
    .string()
    .regex(/^[0-9a-fA-F.:/]+(,[0-9a-fA-F.:/]+)*$/, "must be addresses or CIDR ranges, comma-separated")
    .optional(),
});

export interface Config {
  readonly databaseUrl: string;
  readonly migrationDatabaseUrl: string | null;
  readonly auditDatabaseUrl: string | null;
  readonly host: string;
  readonly port: number;
  readonly mode: "test";
  readonly workerIntervalMs: number;
  readonly poolSize: number;
  readonly handoverCodeSecret: string;
  readonly accountsSecret: string;
  readonly accountsSecretPrevious: string | null;
  readonly payoutFingerprintSecret: string;
  readonly payoutFingerprintSecretPrevious: string | null;
  readonly trustProxy: readonly string[];
  readonly apiClientSecret: string | null;
  readonly staffClientSecret: string | null;
  readonly passkeyOrigin: string;
  readonly staffPasskeyOrigin: string;
}

export function readConfig(env: Readonly<Record<string, string | undefined>>): Result<Config, readonly string[]> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) return err(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  const value = parsed.data;
  const clash: string[] = [];
  if (value.STAFF_CLIENT_SECRET !== undefined && value.STAFF_CLIENT_SECRET === value.API_CLIENT_SECRET)
    clash.push("STAFF_CLIENT_SECRET: must differ from API_CLIENT_SECRET, which the public web app holds");
  // A staff passkey must never be usable on the web app, nor a customer's on the back office (review of #74).
  if (value.STAFF_PASSKEY_ORIGIN === value.PASSKEY_ORIGIN) clash.push("STAFF_PASSKEY_ORIGIN: must differ from PASSKEY_ORIGIN");
  // Each key is its own, so a rotation of one never touches another, a key kept from one purpose is never reused for
  // another, and a rotation that changes nothing is a mistake (review of #97).
  const keys = [
    ["HANDOVER_CODE_SECRET", value.HANDOVER_CODE_SECRET],
    ["ACCOUNTS_SECRET", value.ACCOUNTS_SECRET],
    ["ACCOUNTS_SECRET_PREVIOUS", value.ACCOUNTS_SECRET_PREVIOUS],
    ["PAYOUT_FINGERPRINT_SECRET", value.PAYOUT_FINGERPRINT_SECRET],
    ["PAYOUT_FINGERPRINT_SECRET_PREVIOUS", value.PAYOUT_FINGERPRINT_SECRET_PREVIOUS],
    // The apps' own secrets too: the public web app holds API_CLIENT_SECRET, so no key may be it (review of #99).
    ["API_CLIENT_SECRET", value.API_CLIENT_SECRET],
    ["STAFF_CLIENT_SECRET", value.STAFF_CLIENT_SECRET],
  ] as const;
  keys.forEach(([name, key], index) => {
    const same = keys.slice(0, index).find(([, earlier]) => earlier !== undefined && earlier === key);
    // That pair is named above, with why.
    if (name === "STAFF_CLIENT_SECRET" && same?.[0] === "API_CLIENT_SECRET") return;
    if (key !== undefined && same !== undefined) clash.push(`${name}: must differ from ${same[0]}`);
  });
  if (clash.length > 0) return err(clash);
  // Real money needs real sign-in and a real payment provider. Neither exists yet, so live mode cannot be started at all.
  if (value.MODE !== "test") return err(["MODE: live mode is not available yet. It needs real sign-in and a signed payment provider."]);
  return ok({
    databaseUrl: value.DATABASE_URL,
    migrationDatabaseUrl: value.MIGRATION_DATABASE_URL ?? null,
    auditDatabaseUrl: value.AUDIT_DATABASE_URL ?? null,
    host: value.HOST,
    port: value.PORT,
    mode: value.MODE,
    workerIntervalMs: value.WORKER_INTERVAL_MS,
    poolSize: value.DATABASE_POOL_SIZE,
    handoverCodeSecret: value.HANDOVER_CODE_SECRET,
    accountsSecret: value.ACCOUNTS_SECRET,
    accountsSecretPrevious: value.ACCOUNTS_SECRET_PREVIOUS ?? null,
    payoutFingerprintSecret: value.PAYOUT_FINGERPRINT_SECRET,
    payoutFingerprintSecretPrevious: value.PAYOUT_FINGERPRINT_SECRET_PREVIOUS ?? null,
    trustProxy: value.TRUST_PROXY === undefined ? [] : value.TRUST_PROXY.split(","),
    apiClientSecret: value.API_CLIENT_SECRET ?? null,
    staffClientSecret: value.STAFF_CLIENT_SECRET ?? null,
    passkeyOrigin: value.PASSKEY_ORIGIN,
    staffPasskeyOrigin: value.STAFF_PASSKEY_ORIGIN,
  });
}
