import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.server.js";
import { readConfig } from "./config.server.js";
import { isRole, isStaffId, ROLE_LABEL, ROLES, subjects, TOPIC, topicOf } from "./staff.js";

const SECRET = "s".repeat(32);
const staff = { staffId: "finance_1", role: "finance" } as const;

describe("the back office's settings", () => {
  it("needs a session secret and refuses live mode until real staff sign-in", () => {
    expect(readConfig({ SESSION_SECRET: SECRET })).toEqual({ apiUrl: "http://127.0.0.1:8080", sessionSecret: SECRET, mode: "test", secureCookies: false });
    expect(readConfig({ SESSION_SECRET: SECRET, API_URL: "https://api.example.et" }).secureCookies).toBe(true);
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
    expect(subjects({ payoutId: "p1", dealId: "d1", code: "X", other: 3 })).toEqual([
      { label: "Deal", id: "d1" },
      { label: "Payout", id: "p1" },
    ]);
  });
});

describe("signing in (test mode)", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the staff member and role in a signed cookie that cannot be edited", async () => {
    const { currentStaff, requireStaff, signIn, signOut } = await import("./session.server.js");
    const signedIn = await signIn(new Request("http://bo/sign-in"), staff, "/");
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
    expect([safeBack(null), safeBack("/work"), safeBack("//evil.example"), safeBack("https://evil.example")]).toEqual(["/", "/work", "/", "/"]);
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
});
