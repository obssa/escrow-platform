/**
 * Languages (docs/05, section 6): Amharic and English at launch; the structure takes more later. The person's own
 * choice is kept in a cookie; until they choose, the first language their browser asks for that we have, else English.
 * The Amharic text is a draft until a native speaker has reviewed it.
 */

export const LANGS = ["en", "am"] as const;
export type Lang = (typeof LANGS)[number];

/** Each language named in itself, as a switch shows it. */
export const LANG_NAME: Readonly<Record<Lang, string>> = { en: "English", am: "አማርኛ" };

export const LANG_COOKIE = "escrow_lang";

export function isLang(value: unknown): value is Lang {
  return typeof value === "string" && (LANGS as readonly string[]).includes(value);
}

/** The language for a request: the cookie if it names one we have, else the browser's first that we have, else English. */
export function pickLang(cookieHeader: string | null, acceptLanguage: string | null): Lang {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === LANG_COOKIE && isLang(value)) return value;
  }
  const wanted = (acceptLanguage ?? "")
    .split(",")
    .map((entry) => {
      const [tag = "", ...params] = entry.trim().split(";");
      const q = params.find((p) => p.trim().startsWith("q="));
      return { base: tag.trim().toLowerCase().split("-")[0] ?? "", q: q === undefined ? 1 : Number(q.trim().slice(2)) };
    })
    .filter((entry) => entry.base !== "" && Number.isFinite(entry.q) && entry.q > 0)
    .sort((a, b) => b.q - a.q);
  return wanted.map((entry) => entry.base).find(isLang) ?? "en";
}

/** The Set-Cookie value that keeps a person's choice for a year. */
export function langCookie(lang: Lang, secure: boolean): string {
  return `${LANG_COOKIE}=${lang}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure ? "; Secure" : ""}`;
}
