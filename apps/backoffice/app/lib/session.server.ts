import { createCookieSessionStorage, redirect } from "react-router";
import { api } from "./api.server.js";
import { config } from "./config.server.js";
import { isRole, isStaffId, type Role } from "./staff.js";

/**
 * Who is using the back office (docs/adr/0005-sign-in.md, section 4). Staff sign in with a passkey: the API starts a
 * short staff session, and its token is kept in this app's signed, HttpOnly cookie, never shown to the page. Who it
 * belongs to and their role are asked of the API on every request, so a role changed or a person disabled takes effect
 * at once. In test mode a staff member may also sign in by choosing a name and a role, for trying things out; that
 * sign-in does not exist in live mode. The API checks the role on every call; the back office only shows what it allows.
 */

export interface StaffSession {
  readonly staffId: string;
  readonly role: Role;
  /** Their name, when signed in with a passkey; null for the test-mode sign-in. */
  readonly name: string | null;
}

type Data = { staffId: string; role: string; token: string };
let storage: ReturnType<typeof createCookieSessionStorage<Data>> | undefined;

/**
 * The API session behind a staff member signed in with a passkey. Kept beside the object, not in it: pages return the
 * staff member to the browser, and the token must never go with it.
 */
const tokens = new WeakMap<StaffSession, string>();

export function bearerOf(staff: StaffSession): string | null {
  return tokens.get(staff) ?? null;
}

/** The page a staff member was on when their session was looked up: where to come back to after confirming. */
const pages = new WeakMap<StaffSession, string>();

export function pageOf(staff: StaffSession): string | null {
  return pages.get(staff) ?? null;
}

/**
 * The page a request was for, as the staff member sees it: React Router asks for a page's data at "<page>.data" (the
 * root's at "/_root.data"), with its own query parameters, during navigation in the browser.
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
  return `${path}${search === "" ? "" : `?${search}`}`;
}

function sessions() {
  const settings = config();
  storage ??= createCookieSessionStorage<Data>({
    cookie: {
      name: "escrow_staff",
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: settings.secureCookies,
      secrets: [settings.sessionSecret],
      // The API ends a staff session after 8 hours in all; the cookie goes no further.
      maxAge: 60 * 60 * 8,
    },
  });
  return storage;
}

const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** Asked once per request, however many loaders ask. */
const asked = new WeakMap<Request, Promise<StaffSession | null>>();

export function currentStaff(request: Request): Promise<StaffSession | null> {
  let found = asked.get(request);
  if (found === undefined) {
    found = lookUp(request);
    asked.set(request, found);
  }
  return found;
}

async function lookUp(request: Request): Promise<StaffSession | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const token = session.get("token");
  if (typeof token === "string" && TOKEN.test(token)) {
    const me = await api<{ readonly staffId: string; readonly name: string | null; readonly role: string }>("GET", "/v1/staff-auth/me", null, {
      bearer: token,
    });
    if (!me.ok) {
      // Signed out, timed out or disabled: sign in again. The API not answering is not a reason to sign anyone out.
      if (me.problem.status === 401) return null;
      throw new Response(me.problem.title, { status: 503 });
    }
    if (!isRole(me.value.role)) return null;
    const staff: StaffSession = { staffId: me.value.staffId, role: me.value.role, name: me.value.name };
    tokens.set(staff, token);
    return staff;
  }
  // A name signed in by the local sandbox counts only while this is the local sandbox (S1).
  if (!config().insecureLocalSandbox) return null;
  const staffId = session.get("staffId");
  const role = session.get("role");
  return typeof staffId === "string" && isStaffId(staffId) && typeof role === "string" && isRole(role) ? { staffId, role, name: null } : null;
}

export async function requireStaff(request: Request): Promise<StaffSession> {
  const staff = await currentStaff(request);
  if (staff !== null) {
    pages.set(staff, pageAddress(request.url));
    return staff;
  }
  // Back to the page as it was asked for, its query too (a deal's reason for opening it among them; review of #190).
  throw redirect(`/sign-in?back=${encodeURIComponent(pageAddress(request.url))}`);
}

/** The local sandbox only (INSECURE_LOCAL_SANDBOX): signs in by a chosen name and role, which the API's test header believes. */
export async function signInForTest(request: Request, staff: { readonly staffId: string; readonly role: Role }, to: string): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  session.unset("token");
  session.set("staffId", staff.staffId);
  session.set("role", staff.role);
  return redirect(to, { headers: { "Set-Cookie": await store.commitSession(session) } });
}

/** Keeps the API's staff session, made by a passkey, and goes on. A session this browser had before is ended at the API. */
export async function signInWithSession(request: Request, token: string, to: string): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  // A copy of the old cookie must not stay usable once the new session starts (review of #74).
  const before = session.get("token");
  if (typeof before === "string" && TOKEN.test(before) && before !== token) await api("POST", "/v1/staff-auth/sign-out", null, { bearer: before });
  session.unset("staffId");
  session.unset("role");
  session.set("token", token);
  return redirect(to, { headers: { "Set-Cookie": await store.commitSession(session) } });
}

export async function signOut(request: Request): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  const token = session.get("token");
  // The API's session ends too, so the token is worth nothing even if the cookie was copied (review of #74). The cookie
  // goes from this browser whatever the API answered, so a walk-away machine keeps nothing (review of #76); if the API
  // did not confirm, the sign-in page says the session may run until it times out, or until they sign in again, which
  // ends every other session they had. An API that no longer knows the session (401) has ended it already.
  let unconfirmed = false;
  if (typeof token === "string" && TOKEN.test(token)) {
    const ended = await api("POST", "/v1/staff-auth/sign-out", null, { bearer: token });
    unconfirmed = !ended.ok && ended.problem.status !== 401;
  }
  return redirect(unconfirmed ? "/sign-in?signed-out=unconfirmed" : "/sign-in", { headers: { "Set-Cookie": await store.destroySession(session) } });
}

/**
 * Only this app's own pages are followed after sign-in, so a link cannot send someone elsewhere. The value is read the
 * way a browser reads it (a backslash counts as a slash, tabs and line breaks are dropped), and what is followed is the
 * path that reading gives, so no spelling of another site gets through.
 */
export function safeBack(value: string | null): string {
  if (value === null || !value.startsWith("/")) return "/";
  const own = config().publicUrl;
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
  if (request.headers.get("origin") !== config().publicUrl) throw new Response("This form can only be sent from this app's own pages.", { status: 403 });
}
