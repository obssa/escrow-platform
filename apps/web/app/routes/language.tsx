import { redirect } from "react-router";
import { webConfig } from "../lib/config.server.js";
import { isLang, langCookie } from "../lib/i18n.js";
import { requireSameOrigin, safeBack } from "../lib/session.server.js";

/** Choosing a language: kept in a cookie for a year, then back to the page the person was on. */
export async function action({ request }: { request: Request }) {
  requireSameOrigin(request);
  const form = await request.formData();
  const lang = form.get("lang");
  const back = safeBack(String(form.get("back") ?? "/"));
  if (!isLang(lang)) return redirect(back);
  return redirect(back, { headers: { "Set-Cookie": langCookie(lang, webConfig().secureCookies) } });
}

export function loader() {
  return redirect("/");
}
