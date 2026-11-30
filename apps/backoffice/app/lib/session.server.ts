import { createCookieSessionStorage, redirect } from "react-router";
import { config } from "./config.server.js";
import { isRole, isStaffId, type Role } from "./staff.js";

/**
 * Who is using the back office. In test mode a staff member signs in by choosing a name and a role; the session cookie
 * is signed, so it cannot be edited in the browser. Real staff sign-in (passkeys, no fallback, docs/04) replaces this
 * before live mode. The API checks the role on every request; the back office only shows what the role can do.
 */

export interface StaffSession {
  readonly staffId: string;
  readonly role: Role;
}

type Data = { staffId: string; role: string };
let storage: ReturnType<typeof createCookieSessionStorage<Data>> | undefined;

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
      maxAge: 60 * 60 * 8,
    },
  });
  return storage;
}

export async function currentStaff(request: Request): Promise<StaffSession | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const staffId = session.get("staffId");
  const role = session.get("role");
  return typeof staffId === "string" && isStaffId(staffId) && typeof role === "string" && isRole(role) ? { staffId, role } : null;
}

export async function requireStaff(request: Request): Promise<StaffSession> {
  const staff = await currentStaff(request);
  if (staff !== null) return staff;
  throw redirect(`/sign-in?back=${encodeURIComponent(new URL(request.url).pathname)}`);
}

export async function signIn(request: Request, staff: StaffSession, to: string): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  session.set("staffId", staff.staffId);
  session.set("role", staff.role);
  return redirect(to, { headers: { "Set-Cookie": await store.commitSession(session) } });
}

export async function signOut(request: Request): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  return redirect("/sign-in", { headers: { "Set-Cookie": await store.destroySession(session) } });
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
