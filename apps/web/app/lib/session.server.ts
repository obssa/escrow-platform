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

/** Only same-site paths are followed after sign-in, so the link cannot send someone elsewhere. */
export function safeBack(value: string | null): string {
  if (value === null) return "/";
  return value.startsWith("/") && !value.startsWith("//") ? value : "/";
}
