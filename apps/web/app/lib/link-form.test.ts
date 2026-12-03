import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkOf, linksOf, membershipOf, stepUp, termsProblemLines } from "./business.server.js";
import { problemMessage } from "./format.js";
import { categoryOf, endOfDay, LINK_ID, linkLimitsOf, linkState, linkTermsOf, type OrgLink, priceText } from "./link-form.js";
import { MESSAGES } from "./messages.js";

const ORG = "0193a8f0-0000-7000-8000-000000000001";
const OWNER = { kind: "test", userId: "almaz" } as const;
const ACCOUNT = { kind: "account", userId: "0193a8f0-0000-7000-8000-0000000000bb", token: "t".repeat(43) } as const;
const NOW = Date.parse("2026-12-02T09:00:00Z");

const FORM: Record<string, string> = {
  category: "phone_electronics",
  title: "Infinix Hot 40",
  condition: "New",
  included: "Charger",
  price: "12,000.50",
  deliveryDays: "3",
  feePayer: "buyer",
  method: "shipped",
  inspectionHours: "48",
  points: "It is the model described\n\n  It switches on  \n",
  returnRule: "return_for_refund",
  maxDeals: "",
  endsOn: "",
};
const field =
  (change: Record<string, string> = {}) =>
  (name: string) =>
    ({ ...FORM, ...change })[name] ?? "";

const link = (change: Partial<OrgLink> = {}): OrgLink => ({
  id: "0193a8f0-0000-7000-8000-0000000000cc",
  code: "abcdefghjk",
  version: 1,
  terms: {
    category: "phone_electronics",
    item: { title: "Infinix", condition: "New", included: "" },
    price: { amount: "1200000", currency: "ETB" },
    feePayer: "seller",
    delivery: { method: "shipped", hours: 72 },
    inspectionHours: 24,
    acceptancePoints: ["It works"],
    returnRule: "no_returns",
  },
  fingerprint: "f".repeat(64),
  maxDeals: null,
  dealsMade: 0,
  placesTaken: 0,
  endsAt: null,
  disabled: false,
  paused: false,
  createdAt: NOW,
  ...change,
});

describe("a payment link's form", () => {
  it("reads the terms, with delivery as hours after buying and the price in santim", () => {
    const read = linkTermsOf(field());
    expect(read).toEqual({
      ok: true,
      value: {
        category: "phone_electronics",
        item: { title: "Infinix Hot 40", condition: "New", included: "Charger" },
        price: { amount: "1200050", currency: "ETB" },
        feePayer: "buyer",
        delivery: { method: "shipped", hours: 72 },
        inspectionHours: 48,
        acceptancePoints: ["It is the model described", "It switches on"],
        returnRule: "return_for_refund",
      },
    });
    // An unknown kind is the first kind; the API checks the rest.
    expect(linkTermsOf(field({ category: "spaceship" }))).toMatchObject({ ok: true, value: { category: "phone_electronics" } });
  });

  it("says what it could not read, every problem at once", () => {
    expect(linkTermsOf(field({ price: "12.345", deliveryDays: "4", inspectionHours: "25", points: " \n " }))).toEqual({
      ok: false,
      problems: ["badPrice", "badDelivery", "badInspection", "noPoints"],
    });
    expect(linkTermsOf(field({ price: "" }))).toEqual({ ok: false, problems: ["badPrice"] });
  });

  it("reads the limits: blank is none; a count from 1 to 100,000; a day after today", () => {
    expect(linkLimitsOf(field(), NOW)).toEqual({ ok: true, value: { maxDeals: null, endsAt: null } });
    expect(linkLimitsOf(field({ maxDeals: "25", endsOn: "2026-12-31" }), NOW)).toEqual({
      ok: true,
      value: { maxDeals: 25, endsAt: Date.parse("2026-12-31T23:59:00+03:00") },
    });
    for (const maxDeals of ["0", "100001", "1.5", "-3", "ten", "1e3"])
      expect(linkLimitsOf(field({ maxDeals }), NOW), maxDeals).toEqual({ ok: false, problems: ["badMaxDeals"] });
    expect(linkLimitsOf(field({ maxDeals: "100000" }), NOW)).toMatchObject({ ok: true });
    for (const endsOn of ["2026-11-30", "31/12/2026", "2026-13-45"])
      expect(linkLimitsOf(field({ endsOn }), NOW), endsOn).toEqual({ ok: false, problems: ["badEndDate"] });
    // Today still counts until the end of the day in Addis Ababa.
    expect(linkLimitsOf(field({ endsOn: "2026-12-02" }), NOW)).toMatchObject({ ok: true });
    expect(endOfDay("2026-02-30")).toBeNull();
  });

  it("shows a price again as it would be written", () => {
    expect(priceText({ amount: "1200000", currency: "ETB" })).toBe("12000");
    expect(priceText({ amount: "1200005", currency: "ETB" })).toBe("12000.05");
    expect(priceText({ amount: "1200050", currency: "ETB" })).toBe("12000.50");
    // What it shows, it reads back the same.
    for (const amount of ["1", "99", "100", "1234567"])
      expect(linkTermsOf(field({ price: priceText({ amount, currency: "ETB" }) }))).toMatchObject({ value: { price: { amount } } });
  });

  it("knows a category, and a link id", () => {
    expect(categoryOf("vehicle")).toBe("vehicle");
    expect(categoryOf(null)).toBe("phone_electronics");
    expect(LINK_ID.test(link().id)).toBe(true);
    expect(LINK_ID.test("../x")).toBe(false);
  });
});

describe("whether a link takes deals", () => {
  it("gives the first reason it does not, in the API's order", () => {
    expect(linkState(link(), NOW)).toBe("on");
    expect(linkState(link({ paused: true }), NOW)).toBe("paused");
    expect(linkState(link({ maxDeals: 2, placesTaken: 2, paused: true }), NOW)).toBe("sold_out");
    expect(linkState(link({ maxDeals: 2, placesTaken: 1 }), NOW)).toBe("on");
    expect(linkState(link({ endsAt: NOW, maxDeals: 1, placesTaken: 1 }), NOW)).toBe("ended");
    expect(linkState(link({ endsAt: NOW + 1 }), NOW)).toBe("on");
    expect(linkState(link({ disabled: true, endsAt: NOW }), NOW)).toBe("disabled");
  });

  it("words every state, limit and result in both languages", () => {
    for (const lang of ["en", "am"] as const) {
      const t = MESSAGES[lang].business.links;
      for (const state of ["on", "paused", "sold_out", "ended", "disabled"] as const) expect(t.state[state]).toBeTruthy();
      for (const done of ["changed", "same", "confirmed", "disabled"] as const) expect(t.done[done]).toBeTruthy();
      for (const problem of ["badPrice", "noPoints", "badDelivery", "badInspection", "badMaxDeals", "badEndDate"] as const)
        expect(t.problems[problem]).toBeTruthy();
      expect(t.places(1, null)).not.toBe(t.places(1, 5));
      expect(t.dealsMade(3)).toContain("3");
      expect(MESSAGES[lang].business.tabs.links).toBeTruthy();
    }
  });
});

describe("the business screens' server side", () => {
  const request = new Request("https://web.test/business/x/links");
  let answers: Response[] = [];
  const seen: { url: string; init: RequestInit }[] = [];
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", "s".repeat(32));
    seen.length = 0;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(answers.shift() ?? new Response("null", { status: 500 }));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const status = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (thrown) {
      return (thrown as { init?: { status?: number }; status?: number }).init?.status ?? (thrown as { status?: number }).status;
    }
    return "returned";
  };

  it("finds the reader's organisation, and is not found for anyone else", async () => {
    answers = [json({ organisations: [{ id: ORG, name: "Shop", role: "viewer" }] })];
    expect(await membershipOf(request, OWNER, ORG)).toEqual({ id: ORG, name: "Shop", role: "viewer" });
    answers = [json({ organisations: [] })];
    expect(await status(membershipOf(request, OWNER, ORG))).toBe(404);
    answers = [json({ code: "UNEXPECTED", title: "x" }, 500)];
    expect(await status(membershipOf(request, OWNER, ORG))).toBe(404);
    // A malformed id is never sent on.
    const asked = seen.length;
    expect(await status(membershipOf(request, OWNER, "../admin"))).toBe(404);
    expect(seen.length).toBe(asked);
    // Signed out at the API: to sign in, coming back here.
    answers = [json({ code: "UNAUTHENTICATED", title: "x" }, 401)];
    expect(await status(membershipOf(request, OWNER, ORG))).toBe(302);
  });

  it("reads the links, and passes a refusal on", async () => {
    answers = [json({ links: [link()], next: null })];
    expect(await linksOf(request, OWNER, ORG, "en")).toEqual({ links: [link()], next: null });
    expect(seen.at(-1)?.url).toMatch(new RegExp(`/v1/orgs/${ORG}/links$`));
    // A later page: the place the API gave, passed on as it was.
    answers = [json({ links: [], next: null })];
    await linksOf(request, OWNER, ORG, "en", "1796000000000.0193a8f0-0000-7000-8000-0000000000aa");
    expect(seen.at(-1)?.url).toContain(`/v1/orgs/${ORG}/links?after=1796000000000.0193a8f0-0000-7000-8000-0000000000aa`);
    // One link by its id; not there, a page "not found".
    answers = [json(link())];
    expect(await linkOf(request, OWNER, ORG, link().id, "en")).toEqual(link());
    expect(seen.at(-1)?.url).toMatch(new RegExp(`/v1/orgs/${ORG}/links/${link().id}$`));
    answers = [json({ code: "NOT_FOUND", title: "x" }, 404)];
    expect(await status(linkOf(request, OWNER, ORG, link().id, "en"))).toBe(404);
    answers = [json({ code: "FORBIDDEN", title: "x" }, 403)];
    expect(await status(linksOf(request, OWNER, ORG, "en"))).toBe(404);
    answers = [json({ code: "NOT_FOUND", title: "x" }, 404)];
    expect(await status(linksOf(request, OWNER, ORG, "en"))).toBe(404);
    answers = [json({ code: "UNEXPECTED", title: "x" }, 500)];
    expect(await status(linksOf(request, OWNER, ORG, "en"))).toBe(500);
  });

  it("asks a real session for its PIN again, and never the test name", async () => {
    const form = new FormData();
    form.set("pin", "123456");
    expect(await stepUp(request, OWNER, form, "en")).toBeNull();
    expect(seen).toHaveLength(0);
    answers = [json({ ok: true })];
    expect(await stepUp(request, ACCOUNT, form, "en")).toBeNull();
    expect(seen[0]?.url).toMatch(/\/v1\/auth\/step-up$/);
    expect(seen[0]?.init.body).toBe('{"pin":"123456"}');
    answers = [json({ code: "PIN_WRONG", title: "x", triesLeft: 2 }, 422)];
    expect(await stepUp(request, ACCOUNT, form, "en")).toBe(MESSAGES.en.signIn.pinWrong(2));
    answers = [json({ code: "PIN_WRONG", title: "x" }, 400)];
    expect(await stepUp(request, ACCOUNT, new FormData(), "am")).toBe(MESSAGES.am.signIn.pinWrong(0));
    answers = [json({ code: "PIN_LOCKED", title: "x" }, 423)];
    expect(await stepUp(request, ACCOUNT, form, "en")).toBeTruthy();
  });

  it("words what is wrong with written terms in the reader's language", () => {
    const lines = termsProblemLines(
      {
        status: 422,
        code: "INVALID_TERMS",
        title: "x",
        problems: ["time to deliver must be 1 to 2160 whole hours", "something new"],
        checks: [{ code: "DELIVERY_TIME", min: 1, max: 2160 }, { code: "SOMETHING_NEW" }],
        issues: [
          { path: "terms.item.title", message: "x" },
          { path: "nowhere.at.all", message: "x" },
        ],
      } as never,
      "en",
    );
    expect(lines[0]).toBe(problemMessage("INVALID_TERMS", "en"));
    expect(lines).toContain("The time to deliver after buying must be 1 to 2160 hours.");
    expect(lines).toContain("something new");
    const am = termsProblemLines({ status: 422, code: "INVALID_TERMS", title: "x", problems: ["english"], checks: [{ code: "SOMETHING_NEW" }] } as never, "am");
    expect(am).not.toContain("english");
    // Without codes, English readers see the API's own words.
    expect(termsProblemLines({ status: 422, code: "INVALID_TERMS", title: "x", problems: ["raw"] } as never, "en")).toContain("raw");
    expect(termsProblemLines({ status: 422, code: "OVER_LIMITS", title: "x", reasons: ["X"] } as never, "en").length).toBe(2);
  });
});
