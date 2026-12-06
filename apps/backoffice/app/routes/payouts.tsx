import { redirect } from "react-router";

/** The pause switch's old address: the switches now have their page together. */
export function loader() {
  return redirect("/switches");
}
