import { redirect } from "react-router";

/** The pause switch's old address: the switches now have their page together. */
export function loader() {
  return redirect("/switches");
}

/** A form still open at the old address is sent to the new page, without acting: it is sent again from there. */
export function action() {
  return redirect("/switches");
}
