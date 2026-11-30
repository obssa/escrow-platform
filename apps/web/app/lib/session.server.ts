import { createCookieSessionStorage, redirect } from "react-router";
import { webConfig } from "./config.server.js";

/**
 * Who is using the web app. In test mode a person signs in by choosing a name; the session cookie
 * is signed, so it cannot be edited in the browser. Real sign-in (passkeys and PIN, docs/04)
 * replaces this before live mode.
 */

const NAME = /^[A-Za-z0-9_-]{1,100}$/;

let storage: ReturnType<typeof createCookieSessionStorage<{ userId: string }>> | undefined;

function sessions() {
  const config = webConfig();
  storage ??= createCookieSessionStorage<{ userId: string }>({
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

export function isValidName(name: string): boolean {
  return NAME.test(name);
}

/** The signed-in person, or null. */
export async function currentUser(request: Request): Promise<string | null> {
  const session = await sessions().getSession(request.headers.get("cookie"));
  const userId = session.get("userId");
  return typeof userId === "string" && isValidName(userId) ? userId : null;
}

/** The signed-in person, or a redirect to the sign-in page that comes back here afterwards. */
export async function requireUser(request: Request): Promise<string> {
  const userId = await currentUser(request);
  if (userId !== null) return userId;
  const back = new URL(request.url).pathname;
  throw redirect(`/sign-in?back=${encodeURIComponent(back)}`);
}

export async function signIn(request: Request, userId: string, to: string): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  session.set("userId", userId);
  return redirect(to, { headers: { "Set-Cookie": await store.commitSession(session) } });
}

export async function signOut(request: Request): Promise<Response> {
  const store = sessions();
  const session = await store.getSession(request.headers.get("cookie"));
  return redirect("/", { headers: { "Set-Cookie": await store.destroySession(session) } });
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
