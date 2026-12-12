import { readdirSync, readFileSync } from "node:fs";
import { TERMS_CHECK_CODES } from "@escrow/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, apiStream } from "./api.server.js";
import { readWebConfig } from "./config.server.js";
import {
  aboutText,
  type DealView,
  DISPUTE_REASON_LABEL,
  newDeviceWarning,
  outcomeText,
  type PayoutView,
  payoutNote,
  plainWords,
  STEPS,
  stepOf,
} from "./deal.js";
import { acceptRefusedMessage, birr, bothCalendars, fieldOfPath, limitMessage, problemMessage, status, termsCheckMessage, whenText } from "./format.js";
import { messagesFor } from "./messages.js";

// Obviously not a real secret: long enough for the rule, nothing else.
const SECRET = "s".repeat(32);
const ALMAZ = { kind: "test", userId: "almaz" } as const;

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
    // One line of text: the reader's own calendar first.
    expect(whenText(at)).toBe(`${both.gregorian} (${both.ethiopian})`);
    const am = bothCalendars(at, "am");
    expect(whenText(at, "am")).toBe(`${am.ethiopian} (${am.gregorian})`);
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
    // An acceptance refused for a limit says whose, and that the proposal is still open (review of #196).
    expect(acceptRefusedMessage([{ code: "OVER_DAILY_LIMIT", side: "buyer" }])).toBe(
      "The buyer has reached their limit for today. The proposal stays open: you can accept it once there is room.",
    );
    expect(acceptRefusedMessage([])).toBe("This deal is over a limit. The proposal stays open: you can accept it once there is room.");
    expect(acceptRefusedMessage([{ code: "OVER_LAUNCH_CAP_DAY" }], "am")).toMatch(/[\u1200-\u137F]/);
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
  payout: null,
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
    "PROVIDER_HAS_NO_RECORD",
    "STAFF_STEP_UP_NEEDED",
    "VIEW_REASON_NEEDED",
    // Live updates: the page falls back to checking by itself, and never shows these.
    "LIVE_UNAVAILABLE",
    "LIVE_BUSY",
    "TOO_MANY_LIVE",
    "NOT_APPEALED",
    "NOT_IN_REVIEW",
    "ALREADY_HANDLED",
    "STILL_OPEN",
    "NOT_RETRYABLE",
    "EMPTY_FINGERPRINT",
    "PROVIDER_ANSWER_MISMATCH",
    "INTERNAL",
    // Staff invitations are met only in the back office.
    "INVITE_INVALID",
    "BACK_OFFICE_ONLY",
    "INVITED_BY_THEM",
    "CODE_NEEDED",
    "INVITE_PENDING",
    "OWN_CHANGE",
    "CHANGE_OPEN",
    "CHANGE_CLOSED",
    "CHANGE_STALE",
    // Booking a payout or refund as never made: the back office only (security audit M2-M3, #207).
    "NOT_UNKNOWN",
    "RULING_OPEN",
    "PROVIDER_HAD_IT",
    "TOO_EARLY",
    "PROVIDER_ANSWERED",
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
      publicUrl: "http://localhost:5173",
      secureCookies: false,
      trustForwardedFor: false,
      apiClientSecret: null,
      insecureLocalSandbox: false,
    });
    expect(readWebConfig({ SESSION_SECRET: SECRET, TRUST_FORWARDED_FOR: "1" }).trustForwardedFor).toBe(true);
    expect(readWebConfig({ SESSION_SECRET: SECRET, API_CLIENT_SECRET: "c".repeat(32) }).apiClientSecret).toBe("c".repeat(32));
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, API_CLIENT_SECRET: "short" })).toThrow("API_CLIENT_SECRET");
    // Cookies are HTTPS-only when the web app itself is served over HTTPS, whatever address the API has.
    const deployed = { SESSION_SECRET: SECRET, PUBLIC_URL: "https://app.example.et", TRUST_FORWARDED_FOR: "1", API_CLIENT_SECRET: "c".repeat(32) };
    expect(readWebConfig({ ...deployed, API_URL: "http://api:8080" }).secureCookies).toBe(true);
    // Deployed (HTTPS) without both limit settings, one person could stop everyone signing in: it does not start.
    expect(() => readWebConfig({ ...deployed, TRUST_FORWARDED_FOR: "0" })).toThrow("TRUST_FORWARDED_FOR");
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: "https://app.example.et", TRUST_FORWARDED_FOR: "1" })).toThrow("API_CLIENT_SECRET");
    expect(readWebConfig({ SESSION_SECRET: SECRET, API_URL: "https://api.example.et" }).secureCookies).toBe(false);
    for (const bad of ["app.example.et", "https://app.example.et/", "https://app.example.et/x", "ftp://app.example.et", "https://exa mple"])
      expect(() => readWebConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: bad })).toThrow("PUBLIC_URL");
    expect(() => readWebConfig({})).toThrow("SESSION_SECRET");
    expect(() => readWebConfig({ SESSION_SECRET: "short" })).toThrow("SESSION_SECRET");
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, MODE: "live" })).toThrow("live mode");
    expect(() => readWebConfig({ SESSION_SECRET: SECRET, API_URL: "http://api/with/path" })).toThrow("API_URL");
  });

  it("signs in by a chosen name only in the local sandbox, on this computer alone (S1)", () => {
    const local = { SESSION_SECRET: SECRET, INSECURE_LOCAL_SANDBOX: "1", HOST: "127.0.0.1" };
    expect(readWebConfig(local).insecureLocalSandbox).toBe(true);
    expect(readWebConfig({ ...local, INSECURE_LOCAL_SANDBOX: "" }).insecureLocalSandbox).toBe(false);
    expect(readWebConfig({ ...local, PUBLIC_URL: "http://127.0.0.1:5173", NODE_ENV: "production" }).insecureLocalSandbox).toBe(true);
    expect(() => readWebConfig({ ...local, INSECURE_LOCAL_SANDBOX: "yes" })).toThrow("must be 1");
    expect(() => readWebConfig({ ...local, PUBLIC_URL: "http://app.example.et" })).toThrow("PUBLIC_URL on this computer");
    // Listening on every address (HOST unset means every address), in any NODE_ENV, or behind a proxy: others could reach it.
    expect(() => readWebConfig({ ...local, NODE_ENV: "production", HOST: "0.0.0.0" })).toThrow("HOST=127.0.0.1");
    expect(() => readWebConfig({ ...local, NODE_ENV: "development", HOST: "" })).toThrow("HOST=127.0.0.1");
    expect(() => readWebConfig({ ...local, TRUST_FORWARDED_FOR: "1" })).toThrow("not behind a proxy");
  });
});

describe("signing in (test mode)", () => {
  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("INSECURE_LOCAL_SANDBOX", "1");
    vi.stubEnv("HOST", "127.0.0.1");
    await forgetConfig();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await forgetConfig();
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
    expect(await requireUser(withCookie)).toEqual({ kind: "test", userId: "almaz" });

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

  it("keeps a real session and the trusted device in their own cookies, and shows the number partly hidden", async () => {
    const { currentCaller, currentUser, signInAccount, trustedDevice, forgetDevice, keepPending, pendingSignIn, phoneLabel } = await import(
      "./session.server.js"
    );
    const accountId = "01900000-0000-7000-8000-000000000000";
    const signedIn = await signInAccount(
      new Request("http://web/sign-in/pin"),
      { accountId, session: "s".repeat(43), device: "d".repeat(43) },
      "09•• ••• 567",
      "/deals/new",
    );
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([302, "/deals/new"]);
    const cookies = signedIn.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies.every((cookie) => /HttpOnly/i.test(cookie))).toBe(true);
    expect(cookies[1]).toMatch(/^escrow_device=.*Max-Age=15552000/);
    const cookie = cookies.map((c) => c.split(";")[0]).join("; ");
    const withCookie = new Request("http://web/", { headers: { cookie } });
    expect(await currentCaller(withCookie)).toEqual({ kind: "account", userId: accountId, token: "s".repeat(43) });
    expect(await currentUser(withCookie)).toBe("09•• ••• 567");
    expect(await trustedDevice(withCookie)).toEqual({ token: "d".repeat(43), label: "09•• ••• 567" });
    expect(await trustedDevice(new Request("http://web/"))).toBeNull();
    expect(await forgetDevice()).toMatch(/^escrow_device=; Max-Age=0/);
    // A sign-in on its way is kept, then forgotten.
    const kept = (await keepPending(new Request("http://web/"), { challengeId: "c1", label: "09•• ••• 567", phone: "+251911234567" })).split(";")[0] ?? "";
    expect(await pendingSignIn(new Request("http://web/", { headers: { cookie: kept } }))).toEqual({
      challengeId: "c1",
      label: "09•• ••• 567",
      phone: "+251911234567",
    });
    const forgotten = (await keepPending(new Request("http://web/", { headers: { cookie: kept } }), null)).split(";")[0] ?? "";
    expect(await pendingSignIn(new Request("http://web/", { headers: { cookie: forgotten } }))).toBeNull();
    expect([phoneLabel("+251911234567"), phoneLabel("+251712345678")]).toEqual(["09•• ••• 567", "07•• ••• 678"]);
    // Signing in on a device already trusted sets no device cookie; nobody signed in is nobody.
    const again = await signInAccount(new Request("http://web/"), { accountId, session: "s".repeat(43), device: null }, "09•• ••• 567", "/");
    expect(again.headers.getSetCookie()).toHaveLength(1);
    expect([await currentCaller(new Request("http://web/")), await currentUser(new Request("http://web/"))]).toEqual([null, null]);
    expect(await trustedDevice(new Request("http://web/", { headers: { cookie: "escrow_device=not-signed" } }))).toBeNull();
    expect(await pendingSignIn(new Request("http://web/"))).toBeNull();
  });

  it("limits sign-in tries by address, behind a proxy only when told to trust it", async () => {
    const { addressKey, addressOf, rememberedAddresses, withinLimit } = await import("./session.server.js");
    // Counted as the API counts them: an IPv4 address also when written as IPv6, an IPv6 one by its /64, no zone.
    expect([addressKey("::ffff:1.2.3.4"), addressKey("::ffff:7b7b:7b7b"), addressKey("fe80::1%eth0"), addressKey("2001:DB8:1:2::9")]).toEqual([
      "1.2.3.4",
      "123.123.123.123",
      "fe80:0:0:0::/64",
      "2001:db8:1:2::/64",
    ]);
    const kind = `test-${Math.random()}`;
    const from = (forwarded?: string) => new Request("http://web/", { headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded } });
    expect(addressOf(from("203.0.113.9, 10.0.0.1"))).toBe("direct");
    // The proxy adds the address it saw at the end; what comes before, the client may have written.
    expect([addressOf(from("6.6.6.6, 203.0.113.9"), true), addressOf(from(), true), addressOf(from(" "), true)]).toEqual(["203.0.113.9", "direct", "direct"]);
    // Some load balancers add the port.
    expect([addressOf(from("203.0.113.9:5678"), true), addressOf(from("[2001:db8::1]:443"), true), addressOf(from("[2001:db8::1]"), true)]).toEqual([
      "203.0.113.9",
      "2001:db8::1",
      "2001:db8::1",
    ]);
    // Only a real address counts: anything else the client chose is one shared bucket.
    expect([addressOf(from("1.2.3.4, not-an-address"), true), addressOf(from(`x${"y".repeat(5000)}`), true), addressOf(from("2001:db8::1"), true)]).toEqual([
      "direct",
      "direct",
      "2001:db8::1",
    ]);
    // An IPv6 address counts by its /64 network; at most fifty thousand are remembered.
    expect([withinLimit(`v6-${kind}`, "2001:db8:1:2::a", 1, 1_000, 0), withinLimit(`v6-${kind}`, "2001:db8:1:2::b", 1, 1_000, 0)]).toEqual([true, false]);
    for (let n = 0; n < 50_010; n += 1) withinLimit(`many-${kind}`, `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, 1, 1_000, 0);
    expect(rememberedAddresses()).toBeLessThanOrEqual(50_000);
    expect([withinLimit(kind, "a", 2, 1_000, 0), withinLimit(kind, "a", 2, 1_000, 10), withinLimit(kind, "a", 2, 1_000, 20)]).toEqual([true, true, false]);
    expect([withinLimit(kind, "b", 2, 1_000, 20), withinLimit(kind, "a", 2, 1_000, 1_001)]).toEqual([true, true]);
  });

  it("signs the person out here when the API no longer knows their session, and comes back after signing in", async () => {
    const { throwIfSignedOut } = await import("./session.server.js");
    await expect(throwIfSignedOut(new Request("http://web/deals/d1"), { status: 404 })).resolves.toBeUndefined();
    const thrown = await throwIfSignedOut(new Request("http://web/deals/d1"), { status: 401 }).catch((error: unknown) => error as Response);
    expect((thrown as Response).headers.get("location")).toBe("/sign-in?back=%2Fdeals%2Fd1");
    expect((thrown as Response).headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it("comes back after signing in to the page itself, never to the router's data address (review of #135)", async () => {
    const { pageAddress } = await import("./session.server.js");
    expect(pageAddress("http://localhost:5173/business/0193/deals.data?view=going&_routes=routes%2Fbusiness.org.deals")).toBe(
      "/business/0193/deals?view=going",
    );
    expect(pageAddress("http://localhost:5173/_root.data?index")).toBe("/");
    // How this version of the router asks for a path ending in "/", the home page among them (review of #137).
    expect(pageAddress("http://localhost:5173/_.data?_routes=root%2Croutes%2Fhome")).toBe("/");
    expect(pageAddress("http://localhost:5173/business/_.data?_routes=routes%2Fbusiness")).toBe("/business/");
    expect(pageAddress("http://localhost:5173/deals/1?org=0193")).toBe("/deals/1?org=0193");
    expect(pageAddress("http://localhost:5173/deals/1.data?index&org=0193")).toBe("/deals/1?org=0193");
    // A very long query is not carried to the sign-in page and back.
    expect(pageAddress(`http://localhost:5173/business?x=${"a".repeat(600)}`)).toBe("/business");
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
    expect(requireSameOrigin(from("http://localhost:5173"))).toBeUndefined();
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
    expect(await api("POST", "/v1/deals", { user: ALMAZ, body: { a: 1 }, idempotencyKey: "k1" })).toEqual({ ok: true, value: { id: "d1" } });
    expect(seen[0]?.url).toBe("http://127.0.0.1:8080/v1/deals");
    expect(seen[0]?.init.headers).toMatchObject({ "x-test-user": "almaz", "idempotency-key": "k1", "content-type": "application/json" });
    expect(seen[0]?.init.body).toBe('{"a":1}');
    // A real session goes as a bearer token, never as the test header; signing in sends neither.
    await api("GET", "/v1/auth/sessions", { user: { kind: "account", userId: "01900000-0000-7000-8000-000000000000", token: "t".repeat(43) } });
    expect(seen[1]?.init.headers).toEqual({ accept: "application/json", authorization: `Bearer ${"t".repeat(43)}` });
    await api("POST", "/v1/auth/codes", { body: { phone: "0911" } });
    expect(seen[2]?.init.headers).toEqual({ accept: "application/json", "content-type": "application/json" });
    // Without the shared secret, the person's address is not named: the API would not believe it.
    await api("POST", "/v1/auth/codes", { body: { phone: "0911" }, address: "203.0.113.9" });
    expect(Object.keys(seen[3]?.init.headers ?? {})).not.toContain("x-client-address");
    // With it, the address goes along when this server knows it, and the secret shows who sends it.
    vi.resetModules();
    vi.stubEnv("API_CLIENT_SECRET", "c".repeat(32));
    const fresh = await import("./api.server.js");
    await fresh.api("POST", "/v1/auth/codes", { body: { phone: "0911" }, address: "203.0.113.9" });
    expect(seen[4]?.init.headers).toMatchObject({ "x-escrow-client": "c".repeat(32), "x-client-address": "203.0.113.9" });
    await fresh.api("POST", "/v1/auth/codes", { body: { phone: "0911" }, address: "direct" });
    expect(seen[5]?.init.headers).toMatchObject({ "x-escrow-client": "c".repeat(32) });
    expect(Object.keys(seen[5]?.init.headers ?? {})).not.toContain("x-client-address");
  });

  it("passes on a refusal with its code, and copes with an answer it cannot read or no answer at all", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ code: "OVER_LIMITS", title: "x", reasons: [] }), { status: 422 })));
    expect(await api("GET", "/v1/deals/x", { user: ALMAZ })).toEqual({ ok: false, problem: { code: "OVER_LIMITS", title: "x", reasons: [], status: 422 } });
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>", { status: 502 })));
    expect(await api("GET", "/v1/deals/x", { user: ALMAZ })).toEqual({
      ok: false,
      problem: { status: 502, code: "UNEXPECTED", title: "Something went wrong. Try again." },
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    expect(await api("GET", "/v1/deals/x", { user: ALMAZ })).toMatchObject({ ok: false, problem: { code: "API_UNAVAILABLE", status: 503 } });
  });

  it("hands a deal's live stream on as it comes, for the organisation too, and nothing else (ADR 0010)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const READY = "event: ready\ndata: {}\n\n";
    const stream = () => new Response(READY, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(stream());
    });
    const leaving = new AbortController();
    const opened = await apiStream("/v1/deals/d1/live", { user: ALMAZ, organisation: "o1", signal: leaving.signal });
    expect(await opened?.text()).toBe(READY);
    expect(seen[0]?.url).toBe("http://127.0.0.1:8080/v1/deals/d1/live");
    expect(seen[0]?.init).toMatchObject({ headers: { accept: "text/event-stream", "x-test-user": "almaz", "x-escrow-organisation": "o1" }, redirect: "error" });
    // Ends when the browser goes: the request's own signal, with no time limit of its own.
    expect(seen[0]?.init.signal).toBe(leaving.signal);
    // A refusal, an answer that is not a stream, or no answer at all: nothing to hand on.
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ code: "LIVE_BUSY" }), { status: 503 })));
    expect(await apiStream("/v1/deals/d1/live", { user: ALMAZ, signal: leaving.signal })).toBeNull();
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
    expect(await apiStream("/v1/deals/d1/live", { user: ALMAZ, signal: leaving.signal })).toBeNull();
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    expect(await apiStream("/v1/deals/d1/live", { user: ALMAZ, signal: leaving.signal })).toBeNull();
  });
});

describe("what the seller is told about their payout", () => {
  const payout = (change: Partial<PayoutView> = {}): PayoutView => ({
    state: "QUEUED",
    amount: { amount: "1000000", currency: "ETB" },
    notBefore: 0,
    newDeviceUntil: null,
    withStaff: false,
    paused: false,
    ...change,
  });
  it("says paid, with staff, on its way, or why it waits, most important first, and nothing more than is true", () => {
    expect(payoutNote(payout({ state: "CONFIRMED", newDeviceUntil: 99 }), 10)).toEqual({ key: "paid" });
    expect(payoutNote(payout({ state: "NEEDS_ATTENTION" }), 10)).toEqual({ key: "withStaff" });
    // Stopped or held for a person, even while handed to the provider: never "on its way".
    expect(payoutNote(payout({ state: "SUBMITTED", withStaff: true }), 10)).toEqual({ key: "staffChecking" });
    expect(payoutNote(payout({ withStaff: true, newDeviceUntil: 50 }), 10)).toEqual({ key: "withStaff" });
    // Already handed over: a new device since does not stop it, so it is never said to wait.
    expect(payoutNote(payout({ state: "SUBMITTED", newDeviceUntil: 50 }), 10)).toEqual({ key: "onItsWay" });
    // Overlapping waits: the latest time it may go, and whether staff check it after.
    expect(payoutNote(payout({ newDeviceUntil: 50, notBefore: 80 }), 10)).toEqual({ key: "newDevice", at: 80 });
    expect(payoutNote(payout({ state: "AWAITING_APPROVAL", newDeviceUntil: 50 }), 10)).toEqual({ key: "newDeviceThenCheck", at: 50 });
    expect(payoutNote(payout({ newDeviceUntil: 5 }), 10)).toEqual({ key: "sending" });
    expect(payoutNote(payout({ state: "AWAITING_APPROVAL" }), 10)).toEqual({ key: "checking" });
    expect(payoutNote(payout({ notBefore: 80 }), 10)).toEqual({ key: "later", at: 80 });
    expect(payoutNote(payout({ paused: true }), 10)).toEqual({ key: "paused" });
  });

  it("warns of a new device whatever else it says, unless the note itself says so or it is paid", () => {
    const sent = payout({ state: "SUBMITTED", newDeviceUntil: 50 });
    expect(newDeviceWarning(sent, payoutNote(sent, 10), 10)).toBe(true);
    const staff = payout({ withStaff: true, newDeviceUntil: 50 });
    expect(newDeviceWarning(staff, payoutNote(staff, 10), 10)).toBe(true);
    const waiting = payout({ newDeviceUntil: 50 });
    expect(newDeviceWarning(waiting, payoutNote(waiting, 10), 10)).toBe(false);
    const paid = payout({ state: "CONFIRMED", newDeviceUntil: 50 });
    expect(newDeviceWarning(paid, payoutNote(paid, 10), 10)).toBe(false);
    expect(newDeviceWarning(sent, payoutNote(sent, 60), 60)).toBe(false);
  });
});

describe("mistakes in the terms, in the reader's language", () => {
  it("has words in English and Amharic for every code the API can send, and none for a code it cannot", () => {
    for (const code of TERMS_CHECK_CODES) {
      expect(termsCheckMessage({ code, min: 1, max: 12 }, "en"), code).toMatch(/\w/);
      expect(termsCheckMessage({ code, min: 1, max: 12 }, "am"), code).toMatch(/[\u1200-\u137F]/);
    }
    // The API uses only codes from the shared list (its types require it); this reads its source as a second guard.
    const source = readFileSync(new URL("../../../api/src/deals/terms.ts", import.meta.url), "utf8");
    for (const [, code] of source.matchAll(/add\("([A-Z_]+)"/g)) expect(TERMS_CHECK_CODES as readonly string[]).toContain(code);
    expect(termsCheckMessage({ code: "CHECKING_TIME", min: 1, max: 168 }, "en")).toBe("The time for the buyer to check it must be 1 to 168 hours.");
    expect(termsCheckMessage({ code: "SOMETHING_NEW" }, "am")).toBeNull();
  });

  it("names the form's own field for a request the API could not read", () => {
    expect(fieldOfPath("terms.acceptancePoints.3")).toBe("points");
    expect(fieldOfPath("terms.price.amount")).toBe("price");
    expect(fieldOfPath("counterpartyId")).toBe("otherPerson");
    expect(fieldOfPath("terms.unknown")).toBeNull();
  });

  it("answers a label that is a question rather than checking it, and words a check that carries no numbers", () => {
    const en = messagesFor("en").newDeal;
    const am = messagesFor("am").newDeal;
    expect(en.checkField("Who pays the fee?")).toBe("Answer “Who pays the fee?”");
    expect(en.checkField("Price")).toBe("Check “Price”.");
    expect(am.checkField("ማን?")).toContain("መልስ");
    expect(am.checkField("ዋጋ")).toContain("ያረጋግጡ");
    expect(termsCheckMessage({ code: "POINTS_REPEAT" })).toBe("Write each point only once.");
    expect(termsCheckMessage({ code: "TITLE_LENGTH" })).toMatch(/\w/);
  });
});

describe("the pages' security headers", () => {
  it("are the same in the web app and the back office, with HSTS only over https", async () => {
    expect(readFileSync(new URL("./security.ts", import.meta.url), "utf8")).toBe(
      readFileSync(new URL("../../../backoffice/app/lib/security.ts", import.meta.url), "utf8"),
    );
    const { securityHeaders } = await import("./security.js");
    const plain = securityHeaders("abc123", false);
    expect(plain["Content-Security-Policy"]).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(plain["Content-Security-Policy"]).toContain("form-action 'self'");
    expect(plain["Strict-Transport-Security"]).toBeUndefined();
    expect(securityHeaders("abc123", true)["Strict-Transport-Security"]).toBe("max-age=31536000; includeSubDomains");
  });
});

describe("a name signed in by the local sandbox, elsewhere", () => {
  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("INSECURE_LOCAL_SANDBOX", "1");
    vi.stubEnv("HOST", "127.0.0.1");
    await forgetConfig();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await forgetConfig();
  });

  it("a name signed in by the local sandbox counts for nothing on an app that is not one (S1)", async () => {
    const { currentCaller, signIn } = await import("./session.server.js");
    const cookie = ((await signIn(new Request("http://web/sign-in"), "almaz", "/")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const withCookie = new Request("http://web/", { headers: { cookie } });
    // The cookie works in the sandbox, so its refusal below is the setting's doing.
    expect(await currentCaller(withCookie)).toEqual({ kind: "test", userId: "almaz" });
    vi.stubEnv("INSECURE_LOCAL_SANDBOX", "");
    await forgetConfig();
    expect(await currentCaller(withCookie)).toBeNull();
  });
});

/** Forgets the settings the session module read: the same copy of the module it imported, whatever a test reset before. */
async function forgetConfig(): Promise<void> {
  (await import("./config.server.js")).forgetConfig();
}
