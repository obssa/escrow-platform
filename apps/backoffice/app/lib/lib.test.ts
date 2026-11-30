import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.server.js";
import { readConfig } from "./config.server.js";
import { isRole, isStaffId, queueLine, ROLE_LABEL, ROLES, subjects, TOPIC, topicOf } from "./staff.js";

const SECRET = "s".repeat(32);
const staff = { staffId: "finance_1", role: "finance" } as const;

describe("the back office's settings", () => {
  it("needs a session secret and refuses live mode until real staff sign-in", () => {
    expect(readConfig({ SESSION_SECRET: SECRET })).toEqual({
      apiUrl: "http://127.0.0.1:8080",
      sessionSecret: SECRET,
      mode: "test",
      publicUrl: "http://127.0.0.1:5174",
      secureCookies: false,
    });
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
    const withAction = routes.filter((file) => readFileSync(new URL(file, dir), "utf8").includes("export async function action"));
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
    expect([safeBack(null), safeBack("/work?x=1#a"), safeBack("//evil.example"), safeBack("https://evil.example")]).toEqual(["/", "/work?x=1#a", "/", "/"]);
    // Spellings a browser reads as another site: a backslash for a slash, a tab or line break inside "//".
    for (const bad of ["/\\evil.example", "/\\/evil.example", "/\t/evil.example", "/\n/evil.example", "//[", "work"]) expect(safeBack(bad)).toBe("/");
  });

  it("accepts a form only from the back office's own pages", async () => {
    const { requireSameOrigin } = await import("./session.server.js");
    const from = (origin?: string) => new Request("http://bo/work", { method: "POST", headers: origin === undefined ? {} : { origin } });
    expect(requireSameOrigin(from("http://127.0.0.1:5174"))).toBeUndefined();
    for (const origin of [undefined, "null", "http://evil.example", "http://127.0.0.1:5173", "http://127.0.0.1:5174/"]) {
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
});
