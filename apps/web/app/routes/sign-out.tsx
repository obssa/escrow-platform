import { redirect } from "react-router";
import { api } from "../lib/api.server.js";
import { currentCaller, requireSameOrigin, signOut } from "../lib/session.server.js";

/**
 * Signing out is a form sent from this app's own pages, so a link elsewhere cannot sign someone out. A real session
 * is ended at the API too, so its token is useless even if it was copied; the trusted device stays trusted.
 */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const caller = await currentCaller(request);
  if (caller?.kind === "account") await api("POST", "/v1/auth/sign-out", { user: caller });
  return signOut(request);
}

export function loader() {
  return redirect("/");
}
