import { describe, expect, it } from "vitest";
import { API_SCOPES, chosen, ENTITY_ID, keyLabel, mayManageKeys, PAGE_AFTER, prettyBody, scopesGivable, WEBHOOK_EVENTS } from "./developers.js";

/** The developer screens' rules (R4 step 5): the same as the API's, so the screens offer only what it allows. */

describe("the developer screens", () => {
  it("are for owners, admins and developers", () => {
    expect(["owner", "admin", "finance", "developer", "viewer"].filter((role) => mayManageKeys(role as never))).toEqual(["owner", "admin", "developer"]);
  });

  it("offer only the scopes a member's role allows them to give", () => {
    expect(scopesGivable("owner")).toEqual(API_SCOPES);
    expect(scopesGivable("admin")).toEqual(API_SCOPES);
    expect(scopesGivable("developer")).toEqual(["deals.read", "links.read", "webhooks.manage"]);
    expect(scopesGivable("finance")).toEqual(["deals.read", "links.read", "statements.read"]);
    expect(scopesGivable("viewer")).toEqual(["deals.read", "links.read"]);
  });

  it("take from a form only known scopes and events, each once, in their own order", () => {
    expect(chosen(["links.read", "deals.read", "deals.read", "nope", 3], API_SCOPES)).toEqual(["deals.read", "links.read"]);
    expect(chosen(["refund.paid", "deal.agreed"], WEBHOOK_EVENTS)).toEqual(["deal.agreed", "refund.paid"]);
    expect(chosen([], WEBHOOK_EVENTS)).toEqual([]);
  });

  it("name a key by its name and last four characters, and lay a body out for reading", () => {
    expect(keyLabel({ name: "Shop", lastFour: "a1B2" })).toBe("Shop (…a1B2)");
    expect(prettyBody('{"type":"deal.funded","data":{"dealId":"x"}}')).toBe('{\n  "type": "deal.funded",\n  "data": {\n    "dealId": "x"\n  }\n}');
    expect(prettyBody("not json")).toBe("not json");
  });

  it("read ids and page places only as the API gives them", () => {
    expect(ENTITY_ID.test("0193a8f0-0000-7000-8000-0000000000aa")).toBe(true);
    for (const bad of ["", "nope", "../x", "0193A8F0-0000-7000-8000-0000000000AA"]) expect(ENTITY_ID.test(bad), bad).toBe(false);
    expect(PAGE_AFTER.test("1796000000000.0193a8f0-0000-7000-8000-0000000000aa")).toBe(true);
    expect(PAGE_AFTER.test("x.y")).toBe(false);
  });
});
