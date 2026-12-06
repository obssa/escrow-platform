import { redirect } from "react-router";
import { requireSameOrigin } from "../lib/session.server.js";

/** The pause switch's old address: the switches now have their page together. */
export function loader() {
  return redirect("/switches");
}

/** A form still open at the old address is sent to the new page, without acting: it is sent again from there. */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  return redirect("/switches");
}
