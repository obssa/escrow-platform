import { describe, expect, it } from "vitest";
import { actingFor, afterOf, DEAL_VIEWS, dealsQuery, dealViewOf, etb, mayAct, mayManageMembers, ORG_ID, orgDealPath } from "./business.js";
import { MESSAGES } from "./messages.js";

const ORG = "0193a8f0-0000-7000-8000-000000000001";
const DEAL = "0193a8f0-0000-7000-8000-0000000000aa";

describe("the business screens' helpers", () => {
  it("reads a view of the deals table, and anything else as all", () => {
    for (const view of DEAL_VIEWS) expect(dealViewOf(view)).toBe(view);
    for (const other of [null, "", "ALL", "held", "../x"]) expect(dealViewOf(other)).toBe("all");
  });

  it("passes on only a page place the API gave", () => {
    expect(afterOf(`1764662400000.${DEAL}`)).toBe(`1764662400000.${DEAL}`);
    for (const other of [null, "", "1.x", `${"9".repeat(16)}.${DEAL}`, `1.${DEAL}&view=all`]) expect(afterOf(other)).toBeNull();
  });

  it("asks for a view and a page, saying nothing for the defaults", () => {
    expect(dealsQuery("all", null)).toBe("");
    expect(dealsQuery("unpaid", null)).toBe("?view=unpaid");
    expect(dealsQuery("all", `1.${DEAL}`)).toBe(`?after=1.${DEAL}`);
    expect(dealsQuery("ended", `1.${DEAL}`)).toBe(`?view=ended&after=1.${DEAL}`);
  });

  it("acts for an organisation only by a well-formed id", () => {
    expect(actingFor(new URL(`https://x.test/deals/${DEAL}?org=${ORG}`))).toBe(ORG);
    for (const query of ["", "?org=", "?org=nope", `?org=${ORG.toUpperCase()}`, `?org=${ORG}x`])
      expect(actingFor(new URL(`https://x.test/deals/${DEAL}${query}`))).toBeNull();
    expect(ORG_ID.test(ORG)).toBe(true);
    expect(orgDealPath(ORG, DEAL)).toBe(`/deals/${DEAL}?org=${ORG}`);
    expect(orgDealPath(ORG, "a/b")).toBe(`/deals/a%2Fb?org=${ORG}`);
  });

  it("shows actions as the API's roles allow them", () => {
    expect(["owner", "admin", "finance", "developer", "viewer"].filter((role) => mayAct(role as never))).toEqual(["owner", "admin"]);
    expect(["owner", "admin", "finance", "developer", "viewer"].filter((role) => mayManageMembers(role as never))).toEqual(["owner", "admin"]);
    expect(etb("100")).toEqual({ amount: "100", currency: "ETB" });
  });

  it("words every view and role in both languages", () => {
    for (const lang of ["en", "am"] as const) {
      const t = MESSAGES[lang].business;
      for (const view of DEAL_VIEWS) expect(t.deals.views[view]).toBeTruthy();
      for (const role of ["owner", "admin", "finance", "developer", "viewer"]) expect(t.role[role]).toBeTruthy();
      // The number itself is in the words, in every language.
      for (const n of [1, 2, 37]) expect(t.dealCount(n)).toContain(String(n));
    }
    // English says one deal, not one deals.
    expect([MESSAGES.en.business.dealCount(1), MESSAGES.en.business.dealCount(2)]).toEqual(["1 deal", "2 deals"]);
  });
});
