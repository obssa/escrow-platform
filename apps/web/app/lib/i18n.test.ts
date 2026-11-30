import { describe, expect, it, vi } from "vitest";
import {
  aboutText,
  DECISION_REASONS_LABEL,
  type DealView,
  DISPUTE_REASONS_BY_LANG,
  DISPUTE_TERMS_LABEL,
  disputeReasonLabel,
  outcomeText,
  plainWords,
  steps,
} from "./deal.js";
import { bothCalendars, KEY_POINTS_TEXT, limitMessage, PROBLEMS, problemMessage, STATUS_LABEL, status } from "./format.js";
import { isLang, LANG_NAME, LANGS, langCookie, pickLang } from "./i18n.js";
import { metaMessages, useLang, useMessages } from "./lang.js";
import { langOf } from "./lang.server.js";
import { labelOf, MESSAGES, messagesFor } from "./messages.js";
import { normalizePhone } from "./phone.js";

/** What the root loader gave, as a page would read it. */
let routeData: unknown;
vi.mock("react-router", () => ({ useRouteLoaderData: () => routeData }));

/** Amharic and English (docs/05, section 6): the language is chosen fairly, and no Amharic screen falls back to English. */

/** Every Ethiopic letter is in U+1200 to U+137F. */
const ETHIOPIC = /[ሀ-፿]/;

/** Sample values for messages that take some: the arguments in each position across all such messages. */
const SAMPLES: readonly (readonly unknown[])[] = [
  ["buyer", true],
  ["seller", false],
  [1, "2"],
  [3, "4"],
  // A yes/no first and a side second, so every branch of every message is tried.
  [true, "buyer"],
  [false, "seller"],
];

/** Each message as text, with sample values for those that need one, keyed by its path ("home.heading"). */
function leaves(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return [[path, value]];
  // Every way a message can come out: each side, yes and no, one and many. Values are digits or the side's code word.
  if (typeof value === "function")
    return SAMPLES.map((args, n) => [
      `${path}#${n}`,
      String((value as (...args: unknown[]) => unknown)(...args)).replace(/\b(buyer|seller|true|false)\b/g, ""),
    ]);
  if (Array.isArray(value)) return value.flatMap((item, index) => leaves(item, `${path}[${index}]`));
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => leaves(item, path === "" ? key : `${path}.${key}`));
}

/** Words that stay as they are in Amharic: the name, and examples of what people type. */
const SAME_IN_EVERY_LANGUAGE = new Set(["shell.brand", "newDeal.whatIsSoldExample"]);

/** The {placeholders} in a message, in order. */
function placeholders(text: string): string[] {
  return text.match(/\{[a-z]+\}/g) ?? [];
}

/** How much of a message's lettering is Ethiopic, leaving out the name, placeholders and amounts. */
function ethiopicShare(text: string): number {
  const words = text.replace(/\{[a-z]+\}/g, "").replace(/escrow|ETB/gi, "");
  const ethiopic = words.match(/[ሀ-፿]/g)?.length ?? 0;
  const latin = words.match(/[A-Za-z]/g)?.length ?? 0;
  return ethiopic + latin === 0 ? 1 : ethiopic / (ethiopic + latin);
}

/** A deal as the API gives it to the buyer. */
function sampleDeal(): DealView {
  const money = (amount: string) => ({ amount, currency: "ETB" });
  return {
    id: "d1",
    state: "ACTIVE",
    yourSide: "buyer",
    buyerId: "almaz",
    sellerId: "bekele",
    terms: {
      version: 1,
      fingerprint: "f",
      document: {
        category: "phone_electronics",
        item: { title: "Phone", condition: "New", included: "" },
        price: money("2000000"),
        feePayer: "seller",
        delivery: { method: "shipped", deadline: Date.UTC(2026, 11, 7, 20, 59) },
        inspectionHours: 24,
        acceptancePoints: ["It switches on"],
        returnRule: "return_for_refund",
      },
      quote: { price: money("2000000"), fee: money("30000"), vat: money("4500"), buyerPays: money("2000000"), sellerReceives: money("1965500") },
    },
    agreement: { buyer: { confirmed: [], accepted: true }, seller: { confirmed: [], accepted: true }, yourMissingPoints: [], agreed: true },
    acceptanceDeadline: 0,
    fundingDeadline: null,
    inspectionEndsAt: null,
    holding: null,
    cancelRequest: null,
    moneyBack: null,
    payout: null,
    dispute: null,
  };
}

describe("phone numbers, as the API reads them", () => {
  it("reads Ethiopian mobile numbers however they are written, and nothing else", () => {
    expect(["0911 23 45 67", "+251-911-234567", "911234567", "0712345678"].map(normalizePhone)).toEqual([
      "+251911234567",
      "+251911234567",
      "+251911234567",
      "+251712345678",
    ]);
    expect(["0811234567", "abc", ""].map(normalizePhone)).toEqual([null, null, null]);
  });
});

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

  it("gives every message in Amharic, mostly in Ethiopic script, with the same places for dates", () => {
    const amharic = new Map(leaves(MESSAGES.am));
    // The same messages, and the same number of suggested points for each kind of deal.
    expect([...amharic.keys()]).toEqual([...english.keys()]);
    for (const [key, text] of amharic) {
      expect(text.trim(), key).not.toBe("");
      expect(placeholders(text), key).toEqual(placeholders(english.get(key) ?? ""));
      if (SAME_IN_EVERY_LANGUAGE.has(key)) continue;
      // One Ethiopic letter is not enough: most of the letters must be Ethiopic, leaving out the name and placeholders.
      expect(ethiopicShare(text), `${key}: ${text}`).toBeGreaterThanOrEqual(0.7);
    }
  });

  it("says the deal page in Amharic: statuses, key points, steps, disputes and dates", () => {
    expect(Object.keys(STATUS_LABEL.am)).toEqual(Object.keys(STATUS_LABEL.en));
    expect(Object.keys(KEY_POINTS_TEXT.am)).toEqual(Object.keys(KEY_POINTS_TEXT.en));
    expect(Object.keys(DECISION_REASONS_LABEL.am)).toEqual(Object.keys(DECISION_REASONS_LABEL.en));
    expect(Object.keys(DISPUTE_TERMS_LABEL.am)).toEqual(Object.keys(DISPUTE_TERMS_LABEL.en));
    for (const side of ["buyer", "seller"] as const)
      expect(DISPUTE_REASONS_BY_LANG.am[side].map((r) => r.code)).toEqual(DISPUTE_REASONS_BY_LANG.en[side].map((r) => r.code));
    const texts = [
      ...Object.values(STATUS_LABEL.am),
      ...Object.values(KEY_POINTS_TEXT.am).flatMap((point) => [point.title, point.detail]),
      ...Object.values(DECISION_REASONS_LABEL.am),
      ...Object.values(DISPUTE_TERMS_LABEL.am),
      ...[...DISPUTE_REASONS_BY_LANG.am.buyer, ...DISPUTE_REASONS_BY_LANG.am.seller].map((reason) => reason.label),
      ...steps("am").map((step) => step.label),
    ];
    for (const text of texts) expect(ethiopicShare(text), text).toBeGreaterThanOrEqual(0.7);
    expect(status("ACTIVE", "am")).toEqual({ label: "ገንዘቡ ተይዟል", tone: "held" });
    expect(status("NEW_STATE", "am")).toEqual({ label: "NEW_STATE", tone: "muted" });
    expect(disputeReasonLabel("DAMAGED", "am")).toBe("ተበላሽቶ ደረሰ");
    expect(disputeReasonLabel("NEW", "am")).toBe("NEW");
    // The Ethiopian month by its Amharic name; the time stays on the international clock.
    expect(bothCalendars(Date.UTC(2026, 10, 30, 7, 0), "am")).toEqual({ gregorian: "30/11/2026, 10:00", ethiopian: "21 ኅዳር 2019" });
    expect([
      labelOf(MESSAGES.am.terms.delivery, "shipped"),
      labelOf(MESSAGES.am.terms.delivery, "drone"),
      labelOf(MESSAGES.am.terms.delivery, "toString"),
    ]).toEqual(["በመልዕክተኛ ወይም በፖስታ የሚላክ", "drone", "toString"]);
  });

  it("puts a deal in plain Amharic: who pays, what is held, and what decides a dispute", () => {
    const deal = sampleDeal();
    const words = plainWords(deal, "am");
    expect(words).toContain("ETB 20,000.00");
    expect(words).toContain("ሊመለስ ይችላል");
    expect(plainWords({ ...deal, yourSide: "seller" }, "am")).toContain("ይቀበላሉ");
    expect(plainWords({ ...deal, terms: { ...deal.terms, document: { ...deal.terms.document, returnRule: "no_returns" } } }, "am")).toContain("መመለስ የለም");
    expect(outcomeText(deal, "REFUND", "am")).toContain("ወደ ገዢው ይመለሳል");
    expect(outcomeText(deal, "RELEASE", "am")).toContain("ከአገልግሎት ክፍያው በኋላ");
    expect(aboutText(deal, { point: 0 }, "am")).toBe("የተስማሙበት ነጥብ 1፦ It switches on");
    expect(aboutText(deal, { point: 5 }, "am")).toContain("የለም");
    expect(aboutText(deal, { term: "delivery" }, "am")).toBe("ማድረሱ");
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
