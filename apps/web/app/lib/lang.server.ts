import { type Lang, pickLang } from "./i18n.js";

/** The language for this request: the person's choice, else their browser's, else English. */
export function langOf(request: Request): Lang {
  return pickLang(request.headers.get("cookie"), request.headers.get("accept-language"));
}
