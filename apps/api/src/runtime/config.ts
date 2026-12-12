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
  /**
   * Where live deal status listens for changes (ADR 0010): a connection that keeps its session, straight to PostgreSQL
   * or through a pool in session mode, never one in transaction mode, where LISTEN hears nothing. Unset, DATABASE_URL,
   * which is right only when that goes straight to PostgreSQL (the sandbox, the tests). Start-up checks that a notice
   * sent through DATABASE_URL is heard, and says so when it is not.
   */
  LIVE_DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, "must be a postgres:// address")
    .optional(),
  /**
   * A replica of the database that dashboards, lists and statements read from (ADR 0011), with a login of the same
   * power as DATABASE_URL's. Used only while it is less than two seconds behind; unset, everything reads the primary.
   */
  READ_REPLICA_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, "must be a postgres:// address")
    .optional(),
  /**
   * Where traces are sent (ADR 0012): an OpenTelemetry collector's OTLP over HTTP address, such as
   * http://collector:4318. Unset, nothing is traced. OTEL_TRACES_SAMPLER_ARG is the share of traces kept (0 to 1).
   */
  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .regex(/^https?:\/\/\S+$/, "must be an http:// or https:// address")
    .optional(),
  // Set but empty is unset, not 0: an empty number would otherwise read as "keep no traces".
  OTEL_TRACES_SAMPLER_ARG: z.preprocess((given) => (given === "" ? undefined : given), z.coerce.number().min(0).max(1).default(0.1)),
  OTEL_SERVICE_NAME: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,62}$/, "a letter, then letters, digits, dots, dashes or underscores")
    .default("escrow-api"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  /**
   * Where Prometheus reads the measurements (docs/02, section 11), on a port of its own that the load balancer never
   * forwards. Unset, there is no such port. METRICS_HOST is the address it listens on: this machine only unless set.
   */
  METRICS_PORT: z.coerce.number().int().min(0).max(65_535).optional(),
  METRICS_HOST: z.string().min(1).default("127.0.0.1"),
  MODE: z.enum(["test", "live"]).default("test"),
  /** How long the background worker rests between passes, in milliseconds. */
  WORKER_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(1_000),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /** The key for the keyed hash of handover codes. A long random value, kept outside the database and the code. */
  HANDOVER_CODE_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** Set to the old HANDOVER_CODE_SECRET while rotating it: codes buyers already hold can still be entered. A day is enough. */
  HANDOVER_CODE_SECRET_PREVIOUS: z.string().min(32, "must be at least 32 characters").optional(),
  /** The accounts' own key: sign-in codes and the PIN's secret. Never the handover key, so neither rotation touches the other. */
  ACCOUNTS_SECRET: z.string().min(32, "must be at least 32 characters"),
  /**
   * The key for the keyed fingerprint of where each payout attempt was sent (never the account itself). Its own key:
   * rotating the handover or accounts key never touches it, and each fingerprint names the key that made it.
   */
  PAYOUT_FINGERPRINT_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** Seals webhook endpoints' signing secrets in the database (ADR 0007, section 3). Without it, none can be registered. */
  WEBHOOK_SECRETS_KEY: z.string().min(32, "must be at least 32 characters").optional(),
  /** Set to the old WEBHOOK_SECRETS_KEY while rotating it: secrets sealed with it still open, and are sealed again. */
  WEBHOOK_SECRETS_KEY_PREVIOUS: z.string().min(32, "must be at least 32 characters").optional(),
  /** The Telegram bot (ADR 0008): its token from BotFather, the secret its webhook is set with, and its name. All or none. */
  TELEGRAM_BOT_TOKEN: z
    .string()
    .regex(/^\d{5,20}:[A-Za-z0-9_-]{30,100}$/, "must be a bot token from BotFather")
    .optional(),
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{32,256}$/, "must be 32 to 256 of A-Z, a-z, 0-9, _ and -")
    .optional(),
  TELEGRAM_BOT_USERNAME: z
    .string()
    .regex(/^[A-Za-z0-9_]{5,32}$/, "must be the bot's name, without @")
    .optional(),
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
  /**
   * Which payment provider test mode talks to: the simulator in this process (the default), or Chapa's own test mode
   * (packages/payments/src/chapa.ts), where buyers pay on Chapa's test checkout with its test cards and numbers.
   */
  PAYMENT_PROVIDER: z.enum(["simulator", "chapa"]).default("simulator"),
  /** Chapa's test secret key. Only a test key is taken: live keys are refused. Kept in .env, never committed. */
  CHAPA_TEST_SECRET_KEY: z
    .string()
    .regex(/^CHASECK_TEST-[A-Za-z0-9_-]{8,200}$/, "must be a Chapa test secret key (CHASECK_TEST-...); live keys are refused")
    .optional(),
  /** The webhook "secret hash" set in Chapa's dashboard. Unset, callbacks are refused and the scheduled poll finds payments. */
  CHAPA_WEBHOOK_SECRET: z.string().min(16, "must be at least 16 characters").optional(),
  /** Chapa's code (GET /banks) for the bank or wallet that test-mode payouts go to, with CHAPA_TEST_ACCOUNT. */
  CHAPA_TEST_BANK_CODE: z
    .string()
    .regex(/^[1-9]\d{0,5}$/, "must be Chapa's numeric bank code")
    .optional(),
  /** The account test-mode payouts go to: one of Chapa's test numbers by default. */
  CHAPA_TEST_ACCOUNT: z
    .string()
    .regex(/^[0-9]{6,20}$/, "must be digits")
    .default("0900123456"),
  /** Addresses of proxies whose X-Forwarded-For is believed (a reverse proxy, a load balancer), comma-separated. */
  TRUST_PROXY: z
    .string()
    .regex(/^[0-9a-fA-F.:/]+(,[0-9a-fA-F.:/]+)*$/, "must be addresses or CIDR ranges, comma-separated")
    .optional(),
  /**
   * INSECURE_LOCAL_SANDBOX=1 turns on the ways in that are for one person trying the service on their own computer:
   * the X-Test-User and X-Test-Staff headers, the route that reads any number's last sign-in code, and the route that
   * makes staff invitations. Anyone who can reach the service can then be anyone (security audit, Dec 2026, S1). So it
   * is refused unless the service listens on this computer only and no proxy forwards to it. Set but empty is unset.
   */
  INSECURE_LOCAL_SANDBOX: z.preprocess((given) => (given === "" ? undefined : given), z.literal("1").optional()),
});

/** An address only this computer can reach. */
export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

export interface Config {
  readonly databaseUrl: string;
  readonly migrationDatabaseUrl: string | null;
  readonly auditDatabaseUrl: string | null;
  /** Where live deal status listens (LIVE_DATABASE_URL); unset, the service's own DATABASE_URL. */
  readonly liveDatabaseUrl?: string;
  /** The replica for dashboards, lists and statements (READ_REPLICA_URL, ADR 0011); unset, none. */
  readonly readReplicaUrl?: string;
  /** Where traces go and how many are kept (ADR 0012); unset, nothing is traced. */
  readonly traces?: { readonly endpoint: string; readonly sampleRatio: number; readonly service: string };
  readonly host: string;
  readonly port: number;
  /** Where the measurements are served; null for nowhere. */
  readonly metrics: { readonly host: string; readonly port: number } | null;
  readonly mode: "test";
  readonly workerIntervalMs: number;
  readonly poolSize: number;
  readonly handoverCodeSecret: string;
  readonly handoverCodeSecretPrevious: string | null;
  readonly accountsSecret: string;
  readonly accountsSecretPrevious: string | null;
  readonly payoutFingerprintSecret: string;
  readonly payoutFingerprintSecretPrevious: string | null;
  readonly webhookSecretsKey: string | null;
  readonly webhookSecretsKeyPrevious: string | null;
  readonly telegram: { readonly botToken: string; readonly webhookSecret: string; readonly botUsername: string } | null;
  readonly trustProxy: readonly string[];
  readonly apiClientSecret: string | null;
  readonly staffClientSecret: string | null;
  readonly passkeyOrigin: string;
  readonly staffPasskeyOrigin: string;
  /**
   * The local sandbox's ways in, which trust whoever calls (INSECURE_LOCAL_SANDBOX): only on a service this computer
   * alone can reach. Unset, people sign in for real and staff are invited by the command on the server.
   */
  readonly insecureLocalSandbox?: true;
  /** Chapa's test mode instead of the simulator; null for the simulator. */
  readonly chapa: {
    readonly secretKey: string;
    readonly webhookSecret: string | null;
    readonly bankCode: string | null;
    readonly account: string;
  } | null;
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
  // The primary is no replica: it would only double the connections (review of #192).
  if (value.READ_REPLICA_URL === value.DATABASE_URL) clash.push("READ_REPLICA_URL: must be a replica, not DATABASE_URL");
  // Each key is its own, so a rotation of one never touches another, a key kept from one purpose is never reused for
  // another, and a rotation that changes nothing is a mistake (review of #97).
  const keys = [
    ["HANDOVER_CODE_SECRET", value.HANDOVER_CODE_SECRET],
    ["HANDOVER_CODE_SECRET_PREVIOUS", value.HANDOVER_CODE_SECRET_PREVIOUS],
    ["ACCOUNTS_SECRET", value.ACCOUNTS_SECRET],
    ["ACCOUNTS_SECRET_PREVIOUS", value.ACCOUNTS_SECRET_PREVIOUS],
    ["PAYOUT_FINGERPRINT_SECRET", value.PAYOUT_FINGERPRINT_SECRET],
    ["PAYOUT_FINGERPRINT_SECRET_PREVIOUS", value.PAYOUT_FINGERPRINT_SECRET_PREVIOUS],
    // The apps' own secrets too: the public web app holds API_CLIENT_SECRET, so no key may be it (review of #99).
    ["API_CLIENT_SECRET", value.API_CLIENT_SECRET],
    ["STAFF_CLIENT_SECRET", value.STAFF_CLIENT_SECRET],
    ["CHAPA_WEBHOOK_SECRET", value.CHAPA_WEBHOOK_SECRET],
    ["WEBHOOK_SECRETS_KEY", value.WEBHOOK_SECRETS_KEY],
    ["WEBHOOK_SECRETS_KEY_PREVIOUS", value.WEBHOOK_SECRETS_KEY_PREVIOUS],
    ["TELEGRAM_WEBHOOK_SECRET", value.TELEGRAM_WEBHOOK_SECRET],
  ] as const;
  keys.forEach(([name, key], index) => {
    const same = keys.slice(0, index).find(([, earlier]) => earlier !== undefined && earlier === key);
    // That pair is named above, with why.
    if (name === "STAFF_CLIENT_SECRET" && same?.[0] === "API_CLIENT_SECRET") return;
    if (key !== undefined && same !== undefined) clash.push(`${name}: must differ from ${same[0]}`);
  });
  const telegram = [value.TELEGRAM_BOT_TOKEN, value.TELEGRAM_WEBHOOK_SECRET, value.TELEGRAM_BOT_USERNAME].filter((each) => each !== undefined).length;
  if (telegram !== 0 && telegram !== 3) clash.push("TELEGRAM_BOT_TOKEN: needs TELEGRAM_WEBHOOK_SECRET and TELEGRAM_BOT_USERNAME with it, or none of them");
  // The bot sends up to 25 messages a round: a round a second keeps inside Telegram's 30 a second (review of #154).
  if (telegram === 3 && value.WORKER_INTERVAL_MS < 1_000) clash.push("WORKER_INTERVAL_MS: must be at least 1000 when the Telegram bot is set up");
  if (value.PAYMENT_PROVIDER === "chapa" && value.CHAPA_TEST_SECRET_KEY === undefined)
    clash.push("CHAPA_TEST_SECRET_KEY: needed when PAYMENT_PROVIDER is chapa");
  if (value.METRICS_PORT !== undefined && value.METRICS_PORT !== 0 && value.METRICS_PORT === value.PORT)
    clash.push("METRICS_PORT: must differ from PORT, so the measurements are never served where the API is");
  if (value.INSECURE_LOCAL_SANDBOX === "1") {
    if (!isLoopback(value.HOST))
      clash.push("INSECURE_LOCAL_SANDBOX: only with HOST=127.0.0.1 (or ::1, localhost); it lets anyone who reaches the service act as anyone");
    if (value.TRUST_PROXY !== undefined) clash.push("INSECURE_LOCAL_SANDBOX: not behind a proxy (TRUST_PROXY): a proxy would let others reach it");
    if (telegram !== 0) clash.push("INSECURE_LOCAL_SANDBOX: not with the Telegram bot, which needs the service reachable from outside");
    // A hosted service has public passkey origins; the sandbox's are this computer's (review of #195).
    for (const [name, origin] of [
      ["PASSKEY_ORIGIN", value.PASSKEY_ORIGIN],
      ["STAFF_PASSKEY_ORIGIN", value.STAFF_PASSKEY_ORIGIN],
    ] as const)
      if (!isLoopback(new URL(origin).hostname.replace(/^\[|\]$/g, "")))
        clash.push(`INSECURE_LOCAL_SANDBOX: only with a ${name} on this computer (localhost or 127.0.0.1)`);
  }
  // Reachable from other computers: the back office's own secret is required, so staff routes answer only the back office.
  if (!isLoopback(value.HOST) && value.STAFF_CLIENT_SECRET === undefined)
    clash.push("STAFF_CLIENT_SECRET: needed when HOST is not this computer only, so staff routes answer only the back office");
  if (clash.length > 0) return err(clash);
  // Real money needs real sign-in and a real payment provider. Neither exists yet, so live mode cannot be started at all.
  if (value.MODE !== "test") return err(["MODE: live mode is not available yet. It needs real sign-in and a signed payment provider."]);
  return ok({
    databaseUrl: value.DATABASE_URL,
    migrationDatabaseUrl: value.MIGRATION_DATABASE_URL ?? null,
    auditDatabaseUrl: value.AUDIT_DATABASE_URL ?? null,
    ...(value.LIVE_DATABASE_URL === undefined ? {} : { liveDatabaseUrl: value.LIVE_DATABASE_URL }),
    ...(value.READ_REPLICA_URL === undefined ? {} : { readReplicaUrl: value.READ_REPLICA_URL }),
    ...(value.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
      ? {}
      : { traces: { endpoint: value.OTEL_EXPORTER_OTLP_ENDPOINT, sampleRatio: value.OTEL_TRACES_SAMPLER_ARG, service: value.OTEL_SERVICE_NAME } }),
    host: value.HOST,
    port: value.PORT,
    metrics: value.METRICS_PORT === undefined ? null : { host: value.METRICS_HOST, port: value.METRICS_PORT },
    mode: value.MODE,
    workerIntervalMs: value.WORKER_INTERVAL_MS,
    poolSize: value.DATABASE_POOL_SIZE,
    handoverCodeSecret: value.HANDOVER_CODE_SECRET,
    handoverCodeSecretPrevious: value.HANDOVER_CODE_SECRET_PREVIOUS ?? null,
    accountsSecret: value.ACCOUNTS_SECRET,
    accountsSecretPrevious: value.ACCOUNTS_SECRET_PREVIOUS ?? null,
    payoutFingerprintSecret: value.PAYOUT_FINGERPRINT_SECRET,
    payoutFingerprintSecretPrevious: value.PAYOUT_FINGERPRINT_SECRET_PREVIOUS ?? null,
    webhookSecretsKey: value.WEBHOOK_SECRETS_KEY ?? null,
    webhookSecretsKeyPrevious: value.WEBHOOK_SECRETS_KEY_PREVIOUS ?? null,
    telegram:
      value.TELEGRAM_BOT_TOKEN !== undefined && value.TELEGRAM_WEBHOOK_SECRET !== undefined && value.TELEGRAM_BOT_USERNAME !== undefined
        ? { botToken: value.TELEGRAM_BOT_TOKEN, webhookSecret: value.TELEGRAM_WEBHOOK_SECRET, botUsername: value.TELEGRAM_BOT_USERNAME }
        : null,
    trustProxy: value.TRUST_PROXY === undefined ? [] : value.TRUST_PROXY.split(","),
    apiClientSecret: value.API_CLIENT_SECRET ?? null,
    staffClientSecret: value.STAFF_CLIENT_SECRET ?? null,
    passkeyOrigin: value.PASSKEY_ORIGIN,
    staffPasskeyOrigin: value.STAFF_PASSKEY_ORIGIN,
    ...(value.INSECURE_LOCAL_SANDBOX === "1" ? { insecureLocalSandbox: true as const } : {}),
    chapa:
      value.PAYMENT_PROVIDER === "chapa" && value.CHAPA_TEST_SECRET_KEY !== undefined
        ? {
            secretKey: value.CHAPA_TEST_SECRET_KEY,
            webhookSecret: value.CHAPA_WEBHOOK_SECRET ?? null,
            bankCode: value.CHAPA_TEST_BANK_CODE ?? null,
            account: value.CHAPA_TEST_ACCOUNT,
          }
        : null,
  });
}
