/**
 * Settings for the back-office server, read once from the environment.
 *
 * Only test mode exists so far: the private network comes before live mode, so the back office refuses to start in any
 * other mode. A wrong or missing value stops the server with a message.
 */

export interface BackofficeConfig {
  readonly apiUrl: string;
  readonly sessionSecret: string;
  readonly mode: "test";
  /**
   * The address people open this app at, as an origin (for example https://app.example.et). Forms are accepted only when
   * the browser says they were sent from it, and only its own pages are followed after sign-in (docs/04, section 5).
   */
  readonly publicUrl: string;
  /** True when cookies must only travel over HTTPS: when the app itself is served over HTTPS. */
  readonly secureCookies: boolean;
  /**
   * The secret this app shows the API (STAFF_CLIENT_SECRET, the same as the API's), or null. Once the API has it, staff
   * sign-in and staff routes answer only this app (review of #74).
   */
  readonly staffClientSecret: string | null;
  /**
   * Believe the last X-Forwarded-For entry as the staff member's address (OFFICE_TRUST_FORWARDED_FOR=1), only behind a
   * proxy that adds it. Its own name, apart from the web app's TRUST_FORWARDED_FOR, since the two share a .env file
   * (review of #76). Without it, the API counts all staff at the back office's own address.
   */
  readonly trustForwardedFor: boolean;
  /**
   * The local sandbox's sign-in by a chosen name, which the API's test header believes (INSECURE_LOCAL_SANDBOX=1). Anyone
   * who reaches the app can then be anyone, so it is refused unless the app is opened at this computer's own address
   * and, when built, listens only there (security audit, Dec 2026, S1).
   */
  readonly insecureLocalSandbox: boolean;
}

export function readConfig(env: Readonly<Record<string, string | undefined>>): BackofficeConfig {
  const mode = env["MODE"] ?? "test";
  if (mode !== "test") throw new Error("MODE: live mode is not available yet. It needs real staff sign-in and the private network.");
  const apiUrl = env["API_URL"] ?? "http://127.0.0.1:8080";
  if (!/^https?:\/\/[^/]+$/.test(apiUrl)) throw new Error("API_URL: must be an http(s) origin with no path, for example http://127.0.0.1:8080");
  const sessionSecret = env["SESSION_SECRET"] ?? "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET: must be at least 32 characters");
  // A host name, not an IP address: browsers make passkeys only for a name (localhost when trying it locally). It must
  // be the API's STAFF_PASSKEY_ORIGIN, which staff passkeys belong to.
  const publicUrl = env["PUBLIC_URL"] ?? "http://localhost:5174";
  if (!isOrigin(publicUrl)) throw new Error("PUBLIC_URL: must be the http(s) origin this app is opened at, with no path, for example http://localhost:5174");
  const staffClientSecret = env["STAFF_CLIENT_SECRET"] ?? null;
  if (staffClientSecret !== null && staffClientSecret.length < 32) throw new Error("STAFF_CLIENT_SECRET: must be at least 32 characters");
  const trust = env["OFFICE_TRUST_FORWARDED_FOR"] ?? "0";
  if (trust !== "0" && trust !== "1") throw new Error("OFFICE_TRUST_FORWARDED_FOR: must be 1 (behind a proxy that adds X-Forwarded-For) or 0");
  const insecureLocalSandbox = readLocalSandbox(env, publicUrl, trust === "1");
  return {
    apiUrl,
    sessionSecret,
    mode,
    publicUrl,
    secureCookies: publicUrl.startsWith("https://"),
    staffClientSecret,
    trustForwardedFor: trust === "1",
    insecureLocalSandbox,
  };
}

/** INSECURE_LOCAL_SANDBOX: "1", or unset (or empty); only for an app this computer alone can reach. */
export function readLocalSandbox(env: Readonly<Record<string, string | undefined>>, publicUrl: string, behindProxy: boolean): boolean {
  const given = env["INSECURE_LOCAL_SANDBOX"] ?? "";
  if (given === "") return false;
  if (given !== "1") throw new Error("INSECURE_LOCAL_SANDBOX: must be 1, or unset");
  const loopback = (host: string): boolean => host === "localhost" || host === "[::1]" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  if (!loopback(new URL(publicUrl).hostname)) throw new Error("INSECURE_LOCAL_SANDBOX: only with a PUBLIC_URL on this computer (localhost or 127.0.0.1)");
  // The server listens where HOST says, on every address when it is unset; the development scripts read HOST=127.0.0.1
  // from .env. Whatever NODE_ENV is (review of #195).
  if (!loopback(env["HOST"] ?? "")) throw new Error("INSECURE_LOCAL_SANDBOX: only with HOST=127.0.0.1");
  if (behindProxy) throw new Error("INSECURE_LOCAL_SANDBOX: not behind a proxy, which would let others reach it");
  return true;
}

function isOrigin(value: string): boolean {
  if (!/^https?:\/\//.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

let cached: BackofficeConfig | undefined;

export function config(): BackofficeConfig {
  cached ??= readConfig(process.env);
  return cached;
}

/** For tests: the next read takes the settings from the environment again. */
export function forgetConfig(): void {
  cached = undefined;
}

// A built server reads its settings as it starts, so a wrong or missing value stops it at once, not at the first request.
if (process.env["NODE_ENV"] === "production") config();
