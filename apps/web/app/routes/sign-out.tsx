import { redirect } from "react-router";
import { requireSameOrigin, signOut } from "../lib/session.server.js";

/** Signing out is a form sent from this app's own pages, so a link elsewhere cannot sign someone out. */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  return signOut(request);
}

export function loader() {
  return redirect("/");
}
