import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.server.js";
import { readConfig } from "./config.server.js";
import { birr, birrOf, text, when } from "./format.js";
import {
  DECISION_REASONS,
  decidingChoice,
  decidingText,
  inviteFromHash,
  inviteLink,
  isRole,
  isStaffId,
  MAY,
  may,
  pageFor,
  queueLine,
  REQUEUE_REASONS,
  ROLE_LABEL,
  ROLES,
  readDeciding,
  reasonText,
  subjects,
  TERM_LABEL,
  TOPIC,
  toneOf,
  toolsFor,
  topicOf,
  VIEW_REASONS,
  viewReasonIn,
} from "./staff.js";

/** A list of words written as a TypeScript array in an API source file, for checking the pages use the same. */
function apiList(file: string, name: string): string[] {
  const source = readFileSync(new URL(`../../../api/src/${file}`, import.meta.url), "utf8");
  const start = source.indexOf(name);
  expect(start, `${name} in ${file}`).toBeGreaterThan(-1);
  const list = source.slice(source.indexOf("[", start), source.indexOf("]", start) + 1);
  return [...list.matchAll(/"([a-z_A-Z]+)"/g)].map((match) => match[1] ?? "");
}

describe("what the pages offer matches what the API allows", () => {
  it("gives each role the same permissions as the API's table", () => {
    for (const [permission, roles] of Object.entries(MAY)) expect([...roles], permission).toEqual(apiList("http/auth.ts", `"${permission}": [`));
  });

  it("offers the same reasons and terms the API accepts", () => {
    expect(DECISION_REASONS.map((reason) => reason.value)).toEqual(apiList("deals/case-flow.ts", "DECISION_REASONS = ["));
    expect(REQUEUE_REASONS.map((reason) => reason.value)).toEqual(apiList("deals/sending.ts", "REQUEUE_REASONS = ["));
    expect(Object.keys(TERM_LABEL)).toEqual(apiList("deals/dispute-flow.ts", "DISPUTE_TERMS = ["));
    expect(VIEW_REASONS.map((reason) => reason.value)).toEqual(apiList("staff/views.ts", "VIEW_REASONS = ["));
  });

  it("asks why before a deal or a case is opened, unless the address already says, once, with a reason on the list", () => {
    expect(viewReasonIn("http://localhost:5174/deals/d1?reason=incident")).toBe("incident");
    expect(viewReasonIn("/disputes/x1.data?reason=work_queue")).toBe("work_queue");
    for (const address of ["/deals/d1", "/deals/d1?reason=", "/deals/d1?reason=curious", "/deals/d1?reason=incident&reason=dispute", "/deals/d1?why=incident"])
      expect(viewReasonIn(address), address).toBeNull();
  });

  it("links a work item to its dispute case or deal, only for roles that may open it", () => {
    expect(pageFor("dispute_handler", { dealId: "d1", disputeId: "x/1" })).toBe("/disputes/x%2F1?reason=work_queue");
    expect(pageFor("finance", { dealId: "d1", disputeId: "x1" })).toBe("/deals/d1?reason=work_queue");
    expect(pageFor("identity_reviewer", { dealId: "d1" })).toBeNull();
    expect(pageFor("finance", { rowId: "r1" })).toBeNull();
    // The invitation rides in the fragment, never in a request line.
    expect(inviteLink("https://office.example", "abc_DEF-123")).toBe("https://office.example/enrol#invite=abc_DEF-123");
    const token = "a".repeat(43);
    expect([inviteFromHash(`#invite=${token}`), inviteFromHash(`invite=${token}`), inviteFromHash("#invite=short"), inviteFromHash("")]).toEqual([
      token,
      token,
      null,
      null,
    ]);
    // A change to staff access opens the staff page, for the roles that approve.
    expect([pageFor("compliance", { changeId: "c1" }), pageFor("support", { changeId: "c1" })]).toEqual(["/team", null]);
    expect(subjects({ changeId: "c1" })).toEqual([{ label: "Staff change", id: "c1" }]);
    expect(topicOf("staff.change_proposed").title).toBe("Change to staff access");
    expect([may("finance", "payout.approve"), may("support", "payout.approve")]).toEqual([true, false]);
  });

  it("offers only the payout and refund tools that fit the state and the role", () => {
    const held = { state: "SUBMITTED", hold: "PROVIDER_REPORTS_EARLIER_ATTEMPT_MADE" };
    expect(toolsFor("finance", "payout", held)).toEqual(["lift", "resolve"]);
    expect(toolsFor("support", "payout", held)).toEqual([]);
    expect(toolsFor("finance", "payout", { state: "AWAITING_APPROVAL", hold: null })).toEqual(["approve"]);
    expect(toolsFor("compliance", "payout", { state: "AWAITING_APPROVAL", hold: null })).toEqual([]);
    expect(toolsFor("finance", "refund", { state: "NEEDS_ATTENTION", hold: null })).toEqual(["requeue"]);
    expect(toolsFor("support", "refund", { state: "NEEDS_ATTENTION", hold: null })).toEqual([]);
    expect(toolsFor("finance", "refund", { state: "AWAITING_APPROVAL", hold: null })).toEqual([]);
    expect(toolsFor("administrator", "payout", { state: "CONFIRMED", hold: undefined })).toEqual([]);
  });

  it("reads back what decides a dispute, and nothing else", () => {
    expect([decidingChoice({ point: 2 }), decidingChoice({ term: "delivery" })]).toEqual(["point:2", "term:delivery"]);
    expect([readDeciding("point:2"), readDeciding("term:delivery")]).toEqual([{ point: 2 }, { term: "delivery" }]);
    for (const bad of ["point:", "point:123", "point:50", "point:-1", "term:", "term:constructor", "term:price", "delivery"])
      expect(readDeciding(bad), bad).toBeNull();
    expect(readDeciding("point:49")).toEqual({ point: 49 });
    // Shown as people count: the stored index 0 is "Point 1".
    expect([decidingText(0, null), decidingText(null, "delivery"), decidingText(null, "new_term"), decidingText(null, null)]).toEqual([
      "Point 1",
      "The delivery",
      "new_term",
      "—",
    ]);
    expect([reasonText("NO_EVIDENCE"), reasonText("NEW_REASON"), reasonText(null)]).toEqual(["No evidence for the complaint", "NEW_REASON", "—"]);
  });

  it("colours each state by how it stands", () => {
    expect([toneOf("NEEDS_ATTENTION"), toneOf("CONFIRMED"), toneOf("FUNDED"), toneOf("CANCELLED"), toneOf("PROPOSED")]).toEqual([
      "danger",
      "ok",
      "held",
      "muted",
      "info",
    ]);
  });
});

describe("amounts and dates for staff", () => {
  it("shows whole santim as birr, and a dash rather than a wrong number", () => {
    expect([birr("5800000"), birr("1"), birr(5800000), birr("1.5"), birr(null)]).toEqual(["ETB 58,000.00", "ETB 0.01", "—", "—", "—"]);
    expect([birrOf({ amount: "2000000", currency: "ETB" }), birrOf({ amount: "1", currency: "USD" }), birrOf({ amount: 1 }), birrOf(null)]).toEqual([
      "ETB 20,000.00",
      "—",
      "—",
      "—",
    ]);
  });

  it("shows a time in both calendars, Addis Ababa time", () => {
    expect(when(Date.UTC(2026, 10, 30, 7, 0))).toBe("30 Nov 2026, 10:00 · 21 Hedar 2019");
    expect([when(null), when(Number.NaN), when("soon")]).toEqual(["—", "—", "—"]);
    expect([text(null), text(""), text("x"), text(3), text(["a"])]).toEqual(["—", "—", "x", "3", '["a"]']);
  });
});

const SECRET = "s".repeat(32);
const staff = { staffId: "finance_1", role: "finance", name: null } as const;

describe("the back office's settings", () => {
  it("needs a session secret and refuses live mode until real staff sign-in", () => {
    expect(readConfig({ SESSION_SECRET: SECRET })).toEqual({
      apiUrl: "http://127.0.0.1:8080",
      sessionSecret: SECRET,
      mode: "test",
      publicUrl: "http://localhost:5174",
      secureCookies: false,
      staffClientSecret: null,
      trustForwardedFor: false,
      insecureLocalSandbox: false,
    });
    // Signs in by a chosen name only in the local sandbox, on this computer alone (S1).
    const local = { SESSION_SECRET: SECRET, INSECURE_LOCAL_SANDBOX: "1", HOST: "127.0.0.1" };
    expect(readConfig(local).insecureLocalSandbox).toBe(true);
    expect(() => readConfig({ ...local, PUBLIC_URL: "https://office.example.et" })).toThrow("PUBLIC_URL on this computer");
    expect(() => readConfig({ ...local, OFFICE_TRUST_FORWARDED_FOR: "1" })).toThrow("not behind a proxy");
    expect(() => readConfig({ ...local, NODE_ENV: "production", HOST: "0.0.0.0" })).toThrow("HOST=127.0.0.1");
    expect(() => readConfig({ ...local, HOST: "" })).toThrow("HOST=127.0.0.1");
    // Cookies are HTTPS-only when the back office itself is served over HTTPS, whatever address the API has.
    expect(readConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: "https://office.example.et", API_URL: "http://api:8080" }).secureCookies).toBe(true);
    expect(readConfig({ SESSION_SECRET: SECRET, API_URL: "https://api.example.et" }).secureCookies).toBe(false);
    for (const bad of ["office.example.et", "https://office.example.et/", "https://office.example.et/path", "ftp://office.example.et", "https://exa mple"])
      expect(() => readConfig({ SESSION_SECRET: SECRET, PUBLIC_URL: bad })).toThrow("PUBLIC_URL");
    expect(() => readConfig({})).toThrow("SESSION_SECRET");
    expect(() => readConfig({ SESSION_SECRET: SECRET, MODE: "live" })).toThrow("live mode");
    expect(() => readConfig({ SESSION_SECRET: SECRET, API_URL: "http://api/with/path" })).toThrow("API_URL");
  });
});

describe("staff and work items in words", () => {
  it("knows the roles and refuses anything else", () => {
    expect(ROLES.every((role) => isRole(role) && ROLE_LABEL[role].length > 0)).toBe(true);
    expect(isRole("owner")).toBe(false);
    expect([isStaffId("finance_1"), isStaffId("not a name!"), isStaffId("")]).toEqual([true, false, false]);
  });

  it("says what each work item is and what to do, and names its subjects in a fixed order", () => {
    expect(Object.keys(TOPIC)).toContain("worker.set_aside");
    expect(topicOf("payout.approval_needed").title).toBe("Payout waiting for approval");
    expect(topicOf("something.new")).toEqual({ title: "something.new", todo: "Look at what it is about." });
    expect([queueLine(null, 0), queueLine(0, 0), queueLine(3, 3), queueLine(60, 50)]).toEqual([
      "the queue could not be read just now.",
      "nothing waiting.",
      "3 waiting, oldest first.",
      "60 waiting, oldest first. Showing the first 50.",
    ]);
    expect(subjects({ payoutId: "p1", dealId: "d1", code: "X", other: 3 })).toEqual([
      { label: "Deal", id: "d1" },
      { label: "Payout", id: "p1" },
    ]);
  });
});

describe("every form", () => {
  it("checks first that it was sent from the back office's own pages", () => {
    const dir = new URL("../routes/", import.meta.url);
    const routes = readdirSync(dir).filter((file) => file.endsWith(".tsx"));
    // Any way of exporting an action counts, and each must be written as "export async function action" so its
    // first line can be checked.
    const anyAction = /export\s+(?:async\s+)?(?:function\s+action\b|const\s+action\b|\{[^}]*\baction\b)/;
    const withAction = routes.filter((file) => anyAction.test(readFileSync(new URL(file, dir), "utf8")));
    for (const file of withAction) expect(readFileSync(new URL(file, dir), "utf8"), file).toContain("export async function action(");
    expect(withAction).toEqual(expect.arrayContaining(["sign-in.tsx", "sign-out.tsx", "work.tsx"]));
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

  it("keeps the staff member and role in a signed cookie that cannot be edited", async () => {
    const { currentStaff, requireStaff, signInForTest, signOut } = await import("./session.server.js");
    const signedIn = await signInForTest(new Request("http://bo/sign-in"), staff, "/");
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([302, "/"]);
    expect(signedIn.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(signedIn.headers.get("set-cookie")).toMatch(/SameSite=Strict/i);
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const withCookie = new Request("http://bo/", { headers: { cookie } });
    expect(await currentStaff(withCookie)).toEqual(staff);
    expect(await requireStaff(withCookie)).toEqual(staff);
    const [name = "", value = ""] = cookie.split("=");
    expect(await currentStaff(new Request("http://bo/", { headers: { cookie: `${name}=${value.slice(0, -3)}abc` } }))).toBeNull();
    expect((await signOut(withCookie)).headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it("sends someone not signed in to sign in, and only back to this site", async () => {
    const { requireStaff, safeBack } = await import("./session.server.js");
    const thrown = await requireStaff(new Request("http://bo/deals/x")).catch((error: unknown) => error);
    expect((thrown as Response).headers.get("location")).toBe("/sign-in?back=%2Fdeals%2Fx");
    // The page as it was asked for, its reason for opening it too, even when asked for as the page's data.
    const withReason = await requireStaff(new Request("http://bo/deals/x.data?reason=work_queue")).catch((error: unknown) => error);
    expect((withReason as Response).headers.get("location")).toBe("/sign-in?back=%2Fdeals%2Fx%3Freason%3Dwork_queue");
    expect([safeBack(null), safeBack("/work?x=1#a"), safeBack("//evil.example"), safeBack("https://evil.example")]).toEqual(["/", "/work?x=1#a", "/", "/"]);
    // Spellings a browser reads as another site: a backslash for a slash, a tab or line break inside "//".
    for (const bad of ["/\\evil.example", "/\\/evil.example", "/\t/evil.example", "/\n/evil.example", "//[", "work"]) expect(safeBack(bad)).toBe("/");
    // Dot segments that the reading removes, leaving two slashes in front (review of #58 and #59).
    for (const bad of ["/.//evil.example", "/x/..//evil.example", "/%2e//evil.example", "/a/../\\evil.example", "/./\\evil.example"])
      expect(safeBack(bad), bad).toBe("/");
    expect(safeBack("/deals/./1/../2")).toBe("/deals/2");
  });

  it("accepts a form only from the back office's own pages", async () => {
    const { requireSameOrigin } = await import("./session.server.js");
    const from = (origin?: string) => new Request("http://bo/work", { method: "POST", headers: origin === undefined ? {} : { origin } });
    expect(requireSameOrigin(from("http://localhost:5174"))).toBeUndefined();
    for (const origin of [undefined, "null", "http://evil.example", "http://localhost:5173", "http://localhost:5174/", "http://127.0.0.1:5174"]) {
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

describe("calling the API as staff", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("names the staff member and role, and sends the key and body", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      seen = { url, init };
      return Promise.resolve(new Response(JSON.stringify({ id: "w1" }), { status: 200 }));
    });
    expect(await api("POST", "/v1/staff/work/w1/handled", staff, { idempotencyKey: "k1", body: { note: "Done." } })).toEqual({ ok: true, value: { id: "w1" } });
    expect(seen?.url).toBe("http://127.0.0.1:8080/v1/staff/work/w1/handled");
    expect(seen?.init.headers).toMatchObject({ "x-test-staff": "finance_1:finance", "idempotency-key": "k1", "content-type": "application/json" });
    expect(seen?.init.body).toBe(JSON.stringify({ note: "Done." }));
  });

  it("turns refusals, odd answers and an unreachable API into a problem", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ code: "STILL_OPEN", title: "Still open" }), { status: 409 })));
    expect(await api("GET", "/v1/staff/work", staff)).toEqual({ ok: false, problem: { status: 409, code: "STILL_OPEN", title: "Still open" } });
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>", { status: 502 })));
    expect(await api("GET", "/v1/staff/work", staff)).toMatchObject({ ok: false, problem: { status: 502, code: "UNEXPECTED" } });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    expect(await api("GET", "/v1/staff/work", staff)).toMatchObject({ ok: false, problem: { status: 503, code: "API_UNAVAILABLE" } });
  });

  it("sends a staff member to confirm with their passkey when the API asks, and back to the work queue when the page is not known", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(JSON.stringify({ code: "STAFF_STEP_UP_NEEDED", title: "Confirm it is you with your passkey first" }), { status: 403 })),
    );
    const thrown = await api("POST", "/v1/staff/payouts/p1/approve", staff, { idempotencyKey: "k2" }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe("/confirm?back=%2F");
    // Without a staff member (signing in), it is only a problem.
    expect(await api("POST", "/v1/staff-auth/step-up", null)).toMatchObject({ ok: false, problem: { code: "STAFF_STEP_UP_NEEDED" } });
  });
});

describe("signing in with a passkey", () => {
  const TOKEN = "t".repeat(43);
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  /** The API, as far as these pages use it: who a session is, and signing out. */
  function apiAnswering(me: Response) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return Promise.resolve(url.endsWith("/me") ? me.clone() : new Response(JSON.stringify({ signedOut: true }), { status: 200 }));
    });
    return calls;
  }

  async function cookieFor(token: string): Promise<string> {
    const { signInWithSession } = await import("./session.server.js");
    const signedIn = await signInWithSession(new Request("http://bo/sign-in"), token, "/deals/1");
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([302, "/deals/1"]);
    return (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }

  it("asks the API who the session is on every request, sends it as a bearer, and never shows the token to the page", async () => {
    const { currentStaff } = await import("./session.server.js");
    const calls = apiAnswering(new Response(JSON.stringify({ staffId: "0198", name: "Hana Tesfaye", role: "finance" }), { status: 200 }));
    const request = new Request("http://bo/", { headers: { cookie: await cookieFor(TOKEN) } });
    const found = await currentStaff(request);
    expect(found).toEqual({ staffId: "0198", name: "Hana Tesfaye", role: "finance" });
    expect(JSON.stringify(found)).not.toContain(TOKEN);
    // Asked once per request, however many loaders ask.
    await currentStaff(request);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    expect(calls[0]?.headers["x-test-staff"]).toBeUndefined();
    // Calls made as them carry the same session, never the test header.
    await api("GET", "/v1/staff/work", found);
    expect(calls[1]?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    expect(calls[1]?.headers["x-test-staff"]).toBeUndefined();
  });

  it("sends them to sign in once the API ends the session, and says so when the API cannot be reached", async () => {
    const { currentStaff } = await import("./session.server.js");
    const cookie = await cookieFor(TOKEN);
    apiAnswering(new Response(JSON.stringify({ code: "UNAUTHENTICATED", title: "Sign-in is required" }), { status: 401 }));
    expect(await currentStaff(new Request("http://bo/", { headers: { cookie } }))).toBeNull();
    apiAnswering(new Response(JSON.stringify({ staffId: "0198", name: "X", role: "owner" }), { status: 200 }));
    expect(await currentStaff(new Request("http://bo/", { headers: { cookie } }))).toBeNull();
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    const thrown = await currentStaff(new Request("http://bo/", { headers: { cookie } })).catch((error: unknown) => error);
    expect((thrown as Response).status).toBe(503);
  });

  it("ends the API session on signing out", async () => {
    const { signOut } = await import("./session.server.js");
    const calls = apiAnswering(new Response("{}", { status: 200 }));
    const out = await signOut(new Request("http://bo/sign-out", { headers: { cookie: await cookieFor(TOKEN) } }));
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect(calls.map((call) => [call.url, call.headers["authorization"]])).toEqual([["http://127.0.0.1:8080/v1/staff-auth/sign-out", `Bearer ${TOKEN}`]]);
  });

  it("says so when the API did not confirm signing out, and ends an old session on signing in again", async () => {
    const { signOut, signInWithSession } = await import("./session.server.js");
    const cookie = await cookieFor(TOKEN);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("connection refused")));
    const unconfirmed = await signOut(new Request("http://bo/sign-out", { headers: { cookie } }));
    // The cookie goes anyway; the page says the session may run until it times out.
    expect(unconfirmed.headers.get("location")).toBe("/sign-in?signed-out=unconfirmed");
    expect(unconfirmed.headers.get("set-cookie")).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    // The API had ended it already: signed out here too.
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ code: "UNAUTHENTICATED", title: "Sign-in is required" }), { status: 401 })));
    expect((await signOut(new Request("http://bo/sign-out", { headers: { cookie } }))).headers.get("location")).toBe("/sign-in");
    // Signing in again in the same browser ends the session before.
    const calls = apiAnswering(new Response("{}", { status: 200 }));
    const NEXT = "n".repeat(43);
    await signInWithSession(new Request("http://bo/sign-in", { headers: { cookie } }), NEXT, "/");
    expect(calls.map((call) => [call.url, call.headers["authorization"]])).toEqual([["http://127.0.0.1:8080/v1/staff-auth/sign-out", `Bearer ${TOKEN}`]]);
  });
});

describe("review of #74: the back office proves itself to the API and names the staff member's address", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("reads its secret and whether to believe the proxy's address", () => {
    expect(readConfig({ SESSION_SECRET: SECRET, STAFF_CLIENT_SECRET: "o".repeat(32), OFFICE_TRUST_FORWARDED_FOR: "1" })).toMatchObject({
      staffClientSecret: "o".repeat(32),
      trustForwardedFor: true,
    });
    expect(() => readConfig({ SESSION_SECRET: SECRET, STAFF_CLIENT_SECRET: "short" })).toThrow("STAFF_CLIENT_SECRET");
    // The web app's setting, in the shared .env file, never makes the back office believe a forwarded address.
    expect(readConfig({ SESSION_SECRET: SECRET, TRUST_FORWARDED_FOR: "1" }).trustForwardedFor).toBe(false);
    expect(() => readConfig({ SESSION_SECRET: SECRET, OFFICE_TRUST_FORWARDED_FOR: "yes" })).toThrow("OFFICE_TRUST_FORWARDED_FOR");
  });

  it("takes the address the proxy added, last, and only when told to", async () => {
    const { addressOf } = await import("./api.server.js");
    const behind = new Request("http://bo/", { headers: { "x-forwarded-for": "6.6.6.6, 198.51.100.9" } });
    expect([addressOf(behind, true), addressOf(behind, false)]).toEqual(["198.51.100.9", null]);
    expect(addressOf(new Request("http://bo/", { headers: { "x-forwarded-for": "not-an-address" } }), true)).toBeNull();
    expect(addressOf(new Request("http://bo/"), true)).toBeNull();
  });

  it("shows its secret on every call, and the address where signing in is counted", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    vi.stubEnv("STAFF_CLIENT_SECRET", "o".repeat(32));
    vi.stubEnv("OFFICE_TRUST_FORWARDED_FOR", "1");
    vi.resetModules();
    const { api: fresh } = await import("./api.server.js");
    const calls: Record<string, string>[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      calls.push(init.headers as Record<string, string>);
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    await fresh("POST", "/v1/staff-auth/options", null, { from: new Request("http://bo/", { headers: { "x-forwarded-for": "198.51.100.9" } }) });
    await fresh("GET", "/v1/staff/work", { staffId: "f_1", role: "finance", name: null });
    expect(calls[0]).toMatchObject({ "x-escrow-office": "o".repeat(32), "x-client-address": "198.51.100.9" });
    expect(calls[1]).toMatchObject({ "x-escrow-office": "o".repeat(32) });
    expect(calls[1]?.["x-client-address"]).toBeUndefined();
  });
});

describe("the page to come back to after confirming with the passkey", () => {
  it("is the page as the staff member sees it, not the address its data was asked at", async () => {
    const { pageAddress } = await import("./session.server.js");
    expect(pageAddress("http://localhost:5174/payouts.data")).toBe("/payouts");
    expect(pageAddress("http://localhost:5174/_root.data?index")).toBe("/");
    expect(pageAddress("http://localhost:5174/_.data?_routes=root")).toBe("/");
    expect(pageAddress("http://localhost:5174/payouts/_.data")).toBe("/payouts/");
    expect(pageAddress("http://localhost:5174/deals/abc.data?_routes=routes%2Fdeal&tab=ledger")).toBe("/deals/abc?tab=ledger");
    expect(pageAddress("http://localhost:5174/team")).toBe("/team");
  });
});

describe("the pages' security headers in the back office", () => {
  it("are strict, with the response's nonce, and HSTS only over https", async () => {
    const { securityHeaders } = await import("./security.js");
    expect(securityHeaders("n0nce", false)["Content-Security-Policy"]).toContain("script-src 'self' 'nonce-n0nce' 'strict-dynamic'");
    expect(securityHeaders("n0nce", false)["X-Frame-Options"]).toBe("DENY");
    expect(securityHeaders("n0nce", false)["Strict-Transport-Security"]).toBeUndefined();
    expect(securityHeaders("n0nce", true)["Strict-Transport-Security"]).toBe("max-age=31536000; includeSubDomains");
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

  it("a name signed in by the local sandbox counts for nothing on a back office that is not one (S1)", async () => {
    const { currentStaff, signInForTest } = await import("./session.server.js");
    const cookie = ((await signInForTest(new Request("http://bo/sign-in"), staff, "/")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    // The cookie works in the sandbox, so its refusal below is the setting's doing. (Each request is asked once, so two.)
    expect(await currentStaff(new Request("http://bo/", { headers: { cookie } }))).toEqual(staff);
    vi.stubEnv("INSECURE_LOCAL_SANDBOX", "");
    await forgetConfig();
    expect(await currentStaff(new Request("http://bo/", { headers: { cookie } }))).toBeNull();
  });
});

/** Forgets the settings the session module read: the same copy of the module it imported, whatever a test reset before. */
async function forgetConfig(): Promise<void> {
  (await import("./config.server.js")).forgetConfig();
}
