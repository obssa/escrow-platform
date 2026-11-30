/**
 * Settings for the back-office server, read once from the environment.
 *
 * Only test mode exists so far: real staff sign-in (passkeys, docs/04) and the private network come before live mode,
 * so the back office refuses to start in any other mode. A wrong or missing value stops the server with a message.
 */

export interface BackofficeConfig {
  readonly apiUrl: string;
  readonly sessionSecret: string;
  readonly mode: "test";
  /** True when cookies must only travel over HTTPS. Off for local http://127.0.0.1. */
  readonly secureCookies: boolean;
}

export function readConfig(env: Readonly<Record<string, string | undefined>>): BackofficeConfig {
  const mode = env["MODE"] ?? "test";
  if (mode !== "test") throw new Error("MODE: live mode is not available yet. It needs real staff sign-in and the private network.");
  const apiUrl = env["API_URL"] ?? "http://127.0.0.1:8080";
  if (!/^https?:\/\/[^/]+$/.test(apiUrl)) throw new Error("API_URL: must be an http(s) origin with no path, for example http://127.0.0.1:8080");
  const sessionSecret = env["SESSION_SECRET"] ?? "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET: must be at least 32 characters");
  return { apiUrl, sessionSecret, mode, secureCookies: apiUrl.startsWith("https://") };
}

let cached: BackofficeConfig | undefined;

export function config(): BackofficeConfig {
  cached ??= readConfig(process.env);
  return cached;
}
