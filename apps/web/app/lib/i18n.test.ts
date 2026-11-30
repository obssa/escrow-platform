import { describe, expect, it, vi } from "vitest";
import { limitMessage, PROBLEMS, problemMessage } from "./format.js";
import { isLang, LANG_NAME, LANGS, langCookie, pickLang } from "./i18n.js";
import { metaMessages, useLang, useMessages } from "./lang.js";
import { langOf } from "./lang.server.js";
import { MESSAGES, messagesFor } from "./messages.js";

/** What the root loader gave, as a page would read it. */
let routeData: unknown;
vi.mock("react-router", () => ({ useRouteLoaderData: () => routeData }));

/** Amharic and English (docs/05, section 6): the language is chosen fairly, and no Amharic screen falls back to English. */

/** Every Ethiopic letter is in U+1200 to U+137F. */
const ETHIOPIC = /[ሀ-፿]/;

/** Each message as text, with sample values for those that need one, keyed by its path ("home.heading"). */
function leaves(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return [[path, value]];
  if (typeof value === "function") return [[path, String((value as (arg: unknown) => unknown)(2))]];
  if (Array.isArray(value)) return value.flatMap((item, index) => leaves(item, `${path}[${index}]`));
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => leaves(item, path === "" ? key : `${path}.${key}`));
}

/** Words that stay as they are in Amharic: the name, and examples of what people type. */
const SAME_IN_EVERY_LANGUAGE = new Set(["shell.brand"]);

describe("choosing the language", () => {
  it("takes the person's own choice, then their browser's first that we have, then English", () => {
    expect(pickLang("a=1; escrow_lang=am", "en")).toBe("am");
    expect(pickLang("escrow_lang=fr", "am-ET,am;q=0.9,en;q=0.8")).toBe("am");
    expect(pickLang(null, "fr-FR, en;q=0.5, am;q=0.7")).toBe("am");
    expect(pickLang(null, "fr, de")).toBe("en");
    expect(pickLang(null, "am;q=0, en;q=0.1")).toBe("en");
    expect(pickLang(null, null)).toBe("en");
    expect([isLang("am"), isLang("AM"), isLang(undefined)]).toEqual([true, false, false]);
    expect(LANGS.map((lang) => LANG_NAME[lang])).toEqual(["English", "አማርኛ"]);
  });

  it("reads the choice from a request, and gives pages and titles their words", async () => {
    expect(langOf(new Request("http://web/", { headers: { cookie: "escrow_lang=am" } }))).toBe("am");
    expect(langOf(new Request("http://web/", { headers: { "accept-language": "en-GB" } }))).toBe("en");
    expect(metaMessages([{ id: "root", loaderData: { lang: "am" } }]).home.title).toBe(MESSAGES.am.home.title);
    expect(metaMessages([{ id: "routes/home", loaderData: { lang: "am" } }])).toBe(MESSAGES.en);
    expect(metaMessages([{ id: "root", loaderData: { lang: "xx" } }])).toBe(messagesFor("en"));
    // In a page, the language comes from the root loader's data.
    routeData = { lang: "am" };
    expect([useLang(), useMessages()]).toEqual(["am", MESSAGES.am]);
    routeData = undefined;
    expect(useLang()).toBe("en");
    expect([MESSAGES.en.newDeal.days(1), MESSAGES.en.newDeal.days(3), MESSAGES.am.newDeal.days(1)]).toEqual(["1 day", "3 days", "1 ቀን"]);
  });

  it("keeps the choice for a year, over HTTPS when the app is", () => {
    expect(langCookie("am", false)).toBe("escrow_lang=am; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly");
    expect(langCookie("en", true)).toMatch(/; Secure$/);
  });
});

describe("every screen in every language", () => {
  const english = new Map(leaves(MESSAGES.en));

  it("gives every message in Amharic, in Ethiopic script, never left in English", () => {
    const amharic = new Map(leaves(MESSAGES.am));
    expect([...amharic.keys()].filter((key) => !key.includes("["))).toEqual([...english.keys()].filter((key) => !key.includes("[")));
    for (const [key, text] of amharic) {
      expect(text.trim(), key).not.toBe("");
      if (SAME_IN_EVERY_LANGUAGE.has(key)) continue;
      expect(text, key).toMatch(ETHIOPIC);
    }
  });

  it("says every refusal and limit in Amharic too", () => {
    expect(Object.keys(PROBLEMS.am).sort()).toEqual(Object.keys(PROBLEMS.en).sort());
    for (const [code, text] of Object.entries(PROBLEMS.am)) expect(text, code).toMatch(ETHIOPIC);
    expect(problemMessage("NOT_FOUND", "am")).toBe("ይህ ስምምነት አልተገኘም።");
    expect(problemMessage("__NO_SUCH_CODE__", "am")).toMatch(ETHIOPIC);
    for (const code of [
      "BELOW_MINIMUM",
      "OVER_CATEGORY_LIMIT",
      "LEVEL_CANNOT_TRANSACT",
      "OVER_DEAL_LIMIT",
      "OVER_DAILY_LIMIT",
      "OVER_MONTHLY_LIMIT",
      "OVER_LAUNCH_CAP_DEAL",
      "OVER_LAUNCH_CAP_DAY",
      "NEW",
    ])
      for (const side of ["buyer", "seller", undefined]) expect(limitMessage(side === undefined ? { code } : { code, side }, "am"), code).toMatch(ETHIOPIC);
    expect(limitMessage({ code: "OVER_DAILY_LIMIT", side: "buyer" }, "am")).toContain("ገዢው");
    expect(limitMessage({ code: "OVER_DAILY_LIMIT", side: "seller" }, "am")).toContain("ሻጩ");
  });
});
