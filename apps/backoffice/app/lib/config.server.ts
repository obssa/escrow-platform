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
  return { apiUrl, sessionSecret, mode, publicUrl, secureCookies: publicUrl.startsWith("https://") };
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

// A built server reads its settings as it starts, so a wrong or missing value stops it at once, not at the first request.
if (process.env["NODE_ENV"] === "production") config();
