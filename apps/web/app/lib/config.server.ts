/**
 * Settings for the web server, read once from the environment.
 *
 * Only test mode exists so far: there is no real sign-in yet, so the web app refuses to start in
 * any other mode. A wrong or missing value stops the server with a message instead of failing later.
 */

export interface WebConfig {
  readonly apiUrl: string;
  readonly sessionSecret: string;
  readonly mode: "test";
  /** True when cookies must only travel over HTTPS. Off for local http://127.0.0.1. */
  readonly secureCookies: boolean;
}

export function readWebConfig(env: Readonly<Record<string, string | undefined>>): WebConfig {
  const mode = env["MODE"] ?? "test";
  if (mode !== "test") throw new Error("MODE: live mode is not available yet. It needs real sign-in.");
  const apiUrl = env["API_URL"] ?? "http://127.0.0.1:8080";
  if (!/^https?:\/\/[^/]+$/.test(apiUrl)) throw new Error("API_URL: must be an http(s) origin with no path, for example http://127.0.0.1:8080");
  const sessionSecret = env["SESSION_SECRET"] ?? "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET: must be at least 32 characters");
  return { apiUrl, sessionSecret, mode, secureCookies: apiUrl.startsWith("https://") };
}

let cached: WebConfig | undefined;

export function webConfig(): WebConfig {
  cached ??= readWebConfig(process.env);
  return cached;
}
