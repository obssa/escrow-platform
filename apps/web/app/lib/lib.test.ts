import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.server.js";
import { readWebConfig } from "./config.server.js";
import { aboutText, type DealView, DISPUTE_REASON_LABEL, outcomeText, plainWords, STEPS, stepOf } from "./deal.js";
import { birr, bothCalendars, limitMessage, problemMessage, status } from "./format.js";

// Obviously not a real secret: long enough for the rule, nothing else.
const SECRET = "s".repeat(32);

describe("money and dates on screen", () => {
  it("shows amounts in birr, and a dash rather than a wrong number for anything unreadable", () => {
    expect(birr({ amount: "5800000", currency: "ETB" })).toBe("ETB 58,000.00");
    expect(birr({ amount: "1", currency: "ETB" })).toBe("ETB 0.01");
    expect(birr({ amount: "-5", currency: "ETB" })).toBe("—");
    expect(birr({ amount: "5", currency: "USD" })).toBe("—");
    expect(birr(null)).toBe("—");
    expect(birr(undefined)).toBe("—");
  });

  it("shows a date in both calendars, in Addis Ababa time", () => {
    // 29 Nov 2026, 21:30 in Addis Ababa is 20 Hidar 2019 in the Ethiopian calendar.
    const at = Date.UTC(2026, 10, 29, 18, 30);
    const both = bothCalendars(at);
    expect(both.gregorian).toContain("29 Nov 2026");
    expect(both.gregorian).toContain("21:30");
    expect(both.ethiopian).toBe("20 Hedar 2019");
  });

  it("has one wording for each deal state, and a fallback", () => {
    expect(status("ACTIVE")).toEqual({ label: "Money held", tone: "held" });
    expect(status("DISPUTED").tone).toBe("danger");
    expect(status("SOMETHING_NEW")).toEqual({ label: "SOMETHING_NEW", tone: "muted" });
  });

  it("explains refusals and limits in plain words", () => {
    expect(problemMessage("POINTS_NOT_CONFIRMED")).toBe("Confirm every key point before accepting.");
    expect(problemMessage("NO_SUCH_CODE")).toBe("Something went wrong. Try again.");
    expect(limitMessage({ code: "OVER_DAILY_LIMIT", side: "buyer" })).toBe("The buyer has reached their limit for today.");
    expect(limitMessage({ code: "OVER_DEAL_LIMIT", side: "seller" })).toContain("The seller");
    expect(limitMessage({ code: "OVER_LAUNCH_CAP_DEAL" })).toContain("While the service is new");
    expect(limitMessage({ code: "LEVEL_CANNOT_TRANSACT" })).toContain("This deal");
    expect(limitMessage({ code: "NO_SUCH_CODE" })).toBe("This deal is over a limit.");
  });
});

const deal = (change: Partial<DealView> = {}, side: "buyer" | "seller" = "buyer"): DealView => ({
  id: "019ad000-0000-7000-8000-000000000000",
  state: "PROPOSED",
  yourSide: side,
  buyerId: "almaz",
  sellerId: "abebe",
  terms: {
    version: 1,
    fingerprint: "f",
    document: {
      category: "phone_electronics",
      item: { title: "Samsung Galaxy A54", condition: "Used, like new", included: "" },
      price: { amount: "5800000", currency: "ETB" },
      feePayer: "seller",
      delivery: { method: "in_person_code", deadline: Date.UTC(2026, 11, 6, 20, 59) },
      inspectionHours: 24,
      acceptancePoints: ["It switches on"],
      returnRule: "return_for_refund",
    },
    quote: {
      price: { amount: "5800000", currency: "ETB" },
      fee: { amount: "87000", currency: "ETB" },
      vat: { amount: "13050", currency: "ETB" },
      buyerPays: { amount: "5800000", currency: "ETB" },
      sellerReceives: { amount: "5699950", currency: "ETB" },
    },
  },
  agreement: { buyer: { confirmed: [], accepted: true }, seller: { confirmed: [], accepted: false }, yourMissingPoints: [], agreed: false },
  acceptanceDeadline: 0,
  fundingDeadline: null,
  inspectionEndsAt: null,
  holding: null,
  cancelRequest: null,
  moneyBack: null,
  dispute: null,
  ...change,
});

describe("the deal in plain words", () => {
  it("is written for the person reading it, from fixed sentences", () => {
    expect(plainWords(deal())).toBe(
      "You buy Samsung Galaxy A54 from abebe. You pay ETB 58,000.00, which is held until the item is delivered by 6 Dec 2026, 23:59 and the buyer has had 24 hours to check it. Then the seller receives ETB 56,999.50. If any point fails, the item can go back for a full refund.",
    );
    const forSeller = plainWords(deal({}, "seller"));
    expect(forSeller).toMatch(/^You sell Samsung Galaxy A54 to almaz\. The buyer pays/);
    expect(forSeller).toContain("Then you receive ETB 56,999.50.");
  });

  it("says when there are no returns", () => {
    const noReturns = deal();
    const document = { ...noReturns.terms.document, returnRule: "no_returns" };
    expect(plainWords({ ...noReturns, terms: { ...noReturns.terms, document } })).toContain("There are no returns");
  });
});

describe("every refusal a customer can meet has its own words", () => {
  // Codes only staff, the provider's callbacks or the server itself meet; a customer never sees them.
  const NOT_FOR_CUSTOMERS = new Set([
    "CALLBACK_REJECTED",
    "SAME_PERSON",
    "UNSUPPORTED_MEDIA_TYPE",
    "PAYLOAD_TOO_LARGE",
    "WRONG_PAYOUT_STATE",
    "WRONG_REFUND_STATE",
    "HELD",
    "NOT_HELD",
    "PROVIDER_DOES_NOT_CONFIRM",
    "LATER_ATTEMPT_MAY_BE_MADE",
    "REQUEST_MAY_STILL_ARRIVE",
    "CHANGED_MEANWHILE",
    "PROVIDER_STILL_HAS_IT",
    "NOT_APPEALED",
    "NOT_IN_REVIEW",
    "ALREADY_HANDLED",
    "STILL_OPEN",
    "NOT_RETRYABLE",
    "EMPTY_FINGERPRINT",
    "PROVIDER_ANSWER_MISMATCH",
    "INTERNAL",
  ]);

  it("each code in the API's table, so nobody is told only 'try again' (review of #48)", () => {
    const table = readFileSync(new URL("../../../api/src/http/problem.ts", import.meta.url), "utf8");
    const codes = [...table.matchAll(/^ {2}([A-Z_]+): \[\d{3},/gm)].map((match) => match[1] as string);
    expect(codes.length).toBeGreaterThan(50);
    // Compared with what an unknown code gets, whatever its wording.
    const fallback = problemMessage("__NO_SUCH_CODE__");
    const missing = codes.filter((code) => !NOT_FOR_CUSTOMERS.has(code) && problemMessage(code) === fallback);
    expect(missing).toEqual([]);
  });
});

describe("disputes in plain words", () => {
  it("names what a dispute is about in the words of the agreed terms", () => {
    const d = deal();
    expect(aboutText(d, { point: 0 })).toBe(`Agreed point 1: ${d.terms.document.acceptancePoints[0]}`);
    expect(aboutText(d, { point: 99 })).toBe("Agreed point 100: (not in these terms)");
    expect(aboutText(d, { term: "delivery" })).toBe("The delivery");
    expect(aboutText(d, { term: "something_new" })).toBe("something_new");
  });

  it("says where the money goes for each outcome, with the amount", () => {
    const d = deal();
    expect(outcomeText(d, "REFUND")).toBe(`Everything held (${birr(d.terms.quote.buyerPays)}) goes back to the buyer`);
    expect(outcomeText(d, "RELEASE")).toBe(`The money is released to the seller (${birr(d.terms.quote.sellerReceives)} after the fee)`);
    expect(DISPUTE_REASON_LABEL["BUYER_NOT_CONFIRMING"]).toBe("The buyer has the item but will not confirm it");
  });
});

describe("the progress timeline", () => {
  it("marks steps done, current and still to come", () => {
    expect(STEPS.map((s) => stepOf("ACTIVE", s.state))).toEqual(["done", "done", "current", "todo", "todo", "todo"]);
    expect(stepOf("DELIVERED", "INSPECTING")).toBe("current");
    expect(STEPS.map((s) => stepOf("COMPLETED", s.state))).toEqual(["done", "done", "done", "done", "done", "done"]);
    expect(stepOf("CANCELLED", "PROPOSED")).toBe("todo");
  });
});

describe("the web server's settings", () => {
  it("needs a session secret and refuses live mode", () => {
    expect(readWebConfig({ SESSION_SECRET: SECRET })).toEqual({
      apiUrl: "http://127.0.0.1:8080",
      sessionSecret: SECRET,
      mode: "test",
      publicUrl: "http://127.0.0.1:5173",
      secureCookies: false,
    });
    // Cookies are HTTPS-only when the web app itself is served over HTTPS, whatever address the API has.
    expect(readWebConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: "https://app.example.et", API_URL: "http://api:8080" }).secureCookies).toBe(true);
    expect(readWebConfig({ SESSION_SECRET: SECRET, API_URL: "https://api.example.et" }).secureCookies).toBe(false);
    for (const bad of ["app.example.et", "https://app.example.et/", "https://app.example.et/x", "ftp://app.example.et", "https://exa mple"])
      expect(() => readWebConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: bad })).toThrow("PUBLIC_URL");
    expect(() => readWebConfig({})).toThrow("SESSION_SECRET");
    expect(() => readWebConfig({ SESSION_SECRET: "short" })).toThrow("SESSION_SECRET");
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, MODE: "live" })).toThrow("live mode");
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, API_URL: "http://api/with/path" })).toThrow("API_URL");
  });
});

describe("signing in (test mode)", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the person in a signed cookie that cannot be edited", async () => {
    const { currentUser, signIn, signOut, requireUser } = await import("./session.server.js");
    const signedIn = await signIn(new Request("http://web/sign-in"), "almaz", "/deals/new");
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe("/deals/new");
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie).toMatch(/^escrow_session=/);
    expect(signedIn.headers.get("set-cookie")).toMatch(/HttpOnly/i);

    const withCookie = new Request("http://web/", { headers: { cookie } });
    expect(await currentUser(withCookie)).toBe("almaz");
    expect(await requireUser(withCookie)).toBe("almaz");

    const [name = "", value = ""] = cookie.split("=");
    const edited = `${name}=${value.slice(0, -3)}abc`;
    expect(await currentUser(new Request("http://web/", { headers: { cookie: edited } }))).toBeNull();

    const out = await signOut(withCookie);
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it("sends someone who is not signed in to sign in, and back afterwards", async () => {
    const { requireUser } = await import("./session.server.js");
    const thrown = await requireUser(new Request("http://web/deals/abc")).catch((response: unknown) => response);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("location")).toBe("/sign-in?back=%2Fdeals%2Fabc");
  });

  it("accepts only plain names and follows only same-site paths", async () => {
    const { isValidName, safeBack } = await import("./session.server.js");
    expect(isValidName("almaz_1")).toBe(true);
    for (const bad of ["", "has space", "x".repeat(101), "<script>"]) expect(isValidName(bad)).toBe(false);
    expect(safeBack("/deals/1?x=1#a")).toBe("/deals/1?x=1#a");
    for (const bad of [null, "https://evil.example", "//evil.example", "deals"]) expect(safeBack(bad)).toBe("/");
    // Spellings a browser reads as another site: a backslash for a slash, a tab or line break inside "//".
    for (const bad of ["/\\evil.example", "/\\/evil.example", "/\t/evil.example", "/\n/evil.example", "//["]) expect(safeBack(bad)).toBe("/");
    // Dot segments that the reading removes, leaving two slashes in front (review of #58 and #59).
    for (const bad of ["/.//evil.example", "/x/..//evil.example", "/%2e//evil.example", "/a/../\\evil.example", "/./\\evil.example"])
      expect(safeBack(bad), bad).toBe("/");
    expect(safeBack("/deals/./1/../2")).toBe("/deals/2");
  });

  it("accepts a form only from the web app's own pages", async () => {
    const { requireSameOrigin } = await import("./session.server.js");
    const from = (origin?: string) => new Request("http://web/deals/new", { method: "POST", headers: origin === undefined ? {} : { origin } });
    expect(requireSameOrigin(from("http://127.0.0.1:5173"))).toBeUndefined();
    for (const origin of [undefined, "null", "http://evil.example", "http://127.0.0.1:5174"]) {
      const thrown = (() => {
        try {
          requireSameOrigin(from(origin));
          return null;
        } catch (error) {
          return error as Response;
        }
      })();
      expect(thrown?.status).toBe(403);
    }
  });
});

describe("every form", () => {
  it("checks first that it was sent from the web app's own pages", () => {
    const dir = new URL("../routes/", import.meta.url);
    const routes = readdirSync(dir).filter((file) => file.endsWith(".tsx"));
    // Any way of exporting an action counts, and each must be written as "export async function action" so its
    // first line can be checked.
    const anyAction = /export\s+(?:async\s+)?(?:function\s+action\b|const\s+action\b|\{[^}]*\baction\b)/;
    const withAction = routes.filter((file) => anyAction.test(readFileSync(new URL(file, dir), "utf8")));
    for (const file of withAction) expect(readFileSync(new URL(file, dir), "utf8"), file).toContain("export async function action(");
    expect(withAction).toEqual(expect.arrayContaining(["deal.tsx", "deals.new.tsx", "home.tsx", "sign-in.tsx", "sign-out.tsx"]));
    for (const file of withAction) {
      const text = readFileSync(new URL(file, dir), "utf8");
      const firstLine = text.slice(text.indexOf("export async function action")).split("\n")[1]?.trim();
      expect(firstLine, file).toBe("requireSameOrigin(request);");
    }
    // Signing out changes something, so it is a form, never a link: a GET only goes back to the start.
    const signOut = readFileSync(new URL("sign-out.tsx", dir), "utf8");
    expect(signOut.slice(signOut.indexOf("export function loader")).split("\n")[1]?.trim()).toBe('return redirect("/");');
  });
});

describe("calls to the API", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends who is asking and the idempotency key, and returns the answer", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ id: "d1" }), { status: 201 }));
    });
    expect(await api("POST", "/v1/deals", { user: "almaz", body: { a: 1 }, idempotencyKey: "k1" })).toEqual({ ok: true, value: { id: "d1" } });
    expect(seen[0]?.url).toBe("http://127.0.0.1:8080/v1/deals");
    expect(seen[0]?.init.headers).toMatchObject({ "x-test-user": "almaz", "idempotency-key": "k1", "content-type": "application/json" });
    expect(seen[0]?.init.body).toBe('{"a":1}');
  });

  it("passes on a refusal with its code, and copes with an answer it cannot read or no answer at all", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ code: "OVER_LIMITS", title: "x", reasons: [] }), { status: 422 })));
    expect(await api("GET", "/v1/deals/x", { user: "almaz" })).toEqual({ ok: false, problem: { code: "OVER_LIMITS", title: "x", reasons: [], status: 422 } });
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>", { status: 502 })));
    expect(await api("GET", "/v1/deals/x", { user: "almaz" })).toEqual({
      ok: false,
      problem: { status: 502, code: "UNEXPECTED", title: "Something went wrong. Try again." },
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    expect(await api("GET", "/v1/deals/x", { user: "almaz" })).toMatchObject({ ok: false, problem: { code: "API_UNAVAILABLE", status: 503 } });
  });
});
