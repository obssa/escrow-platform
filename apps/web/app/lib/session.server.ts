import { createCookie, createCookieSessionStorage, redirect } from "react-router";
import { addressKey, plainAddress } from "./addresses.js";
import { api } from "./api.server.js";
import { webConfig } from "./config.server.js";

/**
 * Who is using the web app (docs/adr/0005-sign-in.md). A person signs in with their phone number, an SMS code and a
 * PIN; the API gives a session token, which this server keeps in its own signed, HttpOnly cookie and sends back to the
 * API as a bearer token. The browser's script never sees it. A trusted device's token is kept in a second cookie for
 * 180 days, so next time the PIN alone is enough. In test mode a person may also sign in by choosing a name.
 */

const NAME = /^[A-Za-z0-9_-]{1,100}$/;
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The person calling the API: by a test-mode name, or by a real session. */
export type Caller = { readonly kind: "test"; readonly userId: string } | { readonly kind: "account"; readonly userId: string; readonly token: string };

/** A sign-in on its way: the code was sent (and perhaps entered). */
export interface Pending {
  readonly challengeId: string;
  /** The number, as the person can recognise it (09•• ••• 567). */
  readonly label: string;
  /** The number itself, to send a new code. It is the person's own, in their own cookie. */
  readonly phone: string;
  readonly proof?: string;
  readonly hasAccount?: boolean;
}

type Data = {
  userId: string;
  accountId: string;
  token: string;
  label: string;
  pending: Pending;
};

let storage: ReturnType<typeof createCookieSessionStorage<Data>> | undefined;
let device: ReturnType<typeof createCookie> | undefined;

function sessions() {
  const config = webConfig();
  storage ??= createCookieSessionStorage<Data>({
    cookie: {
      name: "escrow_session",
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: config.secureCookies,
      secrets: [config.sessionSecret],
      maxAge: 60 * 60 * 12,
    },
  });
  return storage;
}

function deviceCookie() {
  const config = webConfig();
  device ??= createCookie("escrow_device", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: config.secureCookies,
    secrets: [config.sessionSecret],
    maxAge: 60 * 60 * 24 * 180,
  });
  return device;
}

export function isValidName(name: string): boolean {
  return NAME.test(name);
}

/** The person calling, or null. */
export async function currentCaller(request: Request): Promise<Caller | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const accountId = session.get("accountId");
  const token = session.get("token");
  if (typeof accountId === "string" && UUID.test(accountId) && typeof token === "string" && TOKEN.test(token))
    return { kind: "account", userId: accountId, token };
  // A name signed in by the local sandbox counts only while this is the local sandbox (S1).
  const userId = session.get("userId");
  return webConfig().insecureLocalSandbox && typeof userId === "string" && isValidName(userId) ? { kind: "test", userId } : null;
}

/** How the signed-in person is shown: their test name, or their number as they can recognise it. */
export async function currentUser(request: Request): Promise<string | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const caller = await currentCaller(request);
  if (caller === null) return null;
  return caller.kind === "test" ? caller.userId : String(session.get("label") ?? "");
}

/**
 * The page a request was for, as the person sees it, with its query: a deal opened for an organisation (`?org=`) or a
 * chosen view comes back as it was after signing in. React Router asks for a page's data at "<page>.data" (the root's at
 * "/_root.data"), with its own query parameters, during navigation in the browser: those are the router's, not the
 * page's. A very long query is left out rather than carried along. `safeBack` checks the result again when it is used.
 * The same as the back office's.
 */
export function pageAddress(requestUrl: string): string {
  const url = new URL(requestUrl);
  // "/_.data" is a path ending in "/" (the home page among them), as the router itself reads it back; "/_root.data" was
  // an older version's name for the home page.
  let path = url.pathname;
  if (path.endsWith("/_.data")) path = path.slice(0, -"_.data".length);
  else if (path.endsWith(".data")) path = path.slice(0, -".data".length);
  if (path === "/_root" || path === "") path = "/";
  for (const own of ["_routes", "index"]) url.searchParams.delete(own);
  const search = url.searchParams.toString();
  return search === "" || search.length > 500 ? path : `${path}?${search}`;
}

const backOf = (request: Request): string => pageAddress(request.url);

/** The person calling, or a redirect to the sign-in page that comes back here afterwards. */
export async function requireUser(request: Request): Promise<Caller> {
  const caller = await currentCaller(request);
  if (caller !== null) return caller;
  const back = backOf(request);
  throw redirect(`/sign-in?back=${encodeURIComponent(back)}`);
}

/** The local sandbox only (INSECURE_LOCAL_SANDBOX): signs in by a name. */
export async function signIn(request: Request, userId: string, to: string): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  for (const key of ["accountId", "token", "label", "pending"] as const) session.unset(key);
  session.set("userId", userId);
  return redirect(to, { headers: { "Set-Cookie": await store.commitSession(session) } });
}

/** Signed in for real: keeps the session, forgets the sign-in on its way, and trusts the device if the API did. */
export async function signInAccount(
  request: Request,
  signedIn: { readonly accountId: string; readonly session: string; readonly device: string | null },
  label: string,
  to: string,
): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  // A copy of the earlier cookie must not stay usable once the new session starts (security review, 1 Dec 2026), as in
  // the back office (review of #74).
  const before = session.get("token");
  if (typeof before === "string" && TOKEN.test(before) && before !== signedIn.session)
    await api("POST", "/v1/auth/sign-out", { user: { kind: "account", userId: String(session.get("accountId") ?? ""), token: before } });
  for (const key of ["userId", "pending"] as const) session.unset(key);
  session.set("accountId", signedIn.accountId);
  session.set("token", signedIn.session);
  session.set("label", label);
  const headers = new Headers();
  headers.append("Set-Cookie", await store.commitSession(session));
  if (signedIn.device !== null) headers.append("Set-Cookie", await deviceCookie().serialize({ token: signedIn.device, label }));
  return redirect(to, { headers });
}

/** The trusted device's token and the number it was trusted for, if this browser has one. */
export async function trustedDevice(request: Request): Promise<{ readonly token: string; readonly label: string } | null> {
  const value = (await deviceCookie().parse(request.headers.get("cookie"))) as { token?: unknown; label?: unknown } | null;
  return value !== null && typeof value.token === "string" && TOKEN.test(value.token) && typeof value.label === "string"
    ? { token: value.token, label: value.label }
    : null;
}

/** Forgets the trusted device, when the API no longer knows it. */
export async function forgetDevice(): Promise<string> {
  return deviceCookie().serialize("", { maxAge: 0 });
}

/** The sign-in on its way, if any. */
export async function pendingSignIn(request: Request): Promise<Pending | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const pending = session.get("pending");
  return pending !== undefined && typeof pending === "object" && typeof pending.challengeId === "string" ? pending : null;
}

/** Keeps the sign-in on its way, and returns the Set-Cookie value. Null forgets it. */
export async function keepPending(request: Request, pending: Pending | null): Promise<string> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  if (pending === null) session.unset("pending");
  else session.set("pending", pending);
  return store.commitSession(session);
}

/** Ends the session here; the caller ends it at the API first. The trusted device stays trusted. */
export async function signOut(request: Request): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  return redirect("/", { headers: { "Set-Cookie": await store.destroySession(session) } });
}

/** A number as its owner recognises it, without showing all of it: 09•• ••• 567. */
export function phoneLabel(phone: string): string {
  const local = `0${phone.replace(/^\+251/, "")}`;
  return `${local.slice(0, 2)}•• ••• ${local.slice(-3)}`;
}

/**
 * Only this app's own pages are followed after sign-in, so a link cannot send someone elsewhere. The value is read the
 * way a browser reads it (a backslash counts as a slash, tabs and line breaks are dropped), and what is followed is the
 * path that reading gives, so no spelling of another site gets through.
 */
export function safeBack(value: string | null): string {
  if (value === null || !value.startsWith("/")) return "/";
  const own = webConfig().publicUrl;
  try {
    const url = new URL(value, own);
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Reading the address removes dot segments, so "/.//evil.example" becomes "//evil.example": a path that starts
    // with two slashes (or a slash and a backslash) names another site, and so does anything that reads as one again.
    return url.origin === own && !/^\/[/\\]/.test(path) && new URL(path, own).origin === own ? path : "/";
  } catch {
    return "/";
  }
}

/**
 * Refuses a form sent from anywhere but this app's own pages (docs/04, section 5: cross-site request forgery). Browsers
 * name the page a form came from in the Origin header of every POST, and a page cannot change it; a request without
 * it, or from another address, even one on the same site, changes nothing. Every action calls this first.
 */
export function requireSameOrigin(request: Request): void {
  if (request.headers.get("origin") !== webConfig().publicUrl) throw new Response("This form can only be sent from this app's own pages.", { status: 403 });
}

/* ---- Limits by address (docs/adr/0005-sign-in.md): the API cannot see the person's address; this server can. ---- */

const seen = new Map<string, number[]>();

/** The person's address: the last in X-Forwarded-For behind a proxy that adds it, else one shared bucket. */
export function addressOf(request: Request, trust = webConfig().trustForwardedFor): string {
  if (!trust) return "direct";
  // The proxy adds the address it saw at the end; anything before it the client may have written.
  const last = (request.headers.get("x-forwarded-for") ?? "").split(",").at(-1) ?? "";
  // Only a real address, without a port: anything else the client could have chosen, to dodge the limits or fill memory.
  return plainAddress(last) ?? "direct";
}

/**
 * The API ends a session after two hours unused; this cookie lives longer. When the API no longer knows the session,
 * the person is signed out here too and sent to sign in, coming back to where they were.
 */
export async function throwIfSignedOut(request: Request, problem: { readonly status: number }): Promise<void> {
  if (problem.status !== 401) return;
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  const back = backOf(request);
  throw redirect(`/sign-in?back=${encodeURIComponent(back)}`, { headers: { "Set-Cookie": await store.destroySession(session) } });
}

/** True, and counted, while fewer than `limit` such requests came from this address in the last `windowMs`. */
export function withinLimit(kind: string, address: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const key = `${kind}:${addressKey(address)}`;
  const recent = (seen.get(key) ?? []).filter((at) => now - at < windowMs);
  // Moved to the end, so the first entries are always the least recently seen: memory stays bounded.
  seen.delete(key);
  const allowed = recent.length < limit;
  if (allowed) recent.push(now);
  seen.set(key, recent);
  while (seen.size > 50_000) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return allowed;
}

export { addressKey };

/** How many addresses are remembered. For tests. */
export function rememberedAddresses(): number {
  return seen.size;
}
