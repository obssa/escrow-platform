import { describe, expect, it } from "vitest";
import { problemMessage } from "./format.js";
import { MESSAGES } from "./messages.js";
import { INVITE_ID, inviteOf, joinAddress, MEMBER_ID, mayRemove, ORG_ROLES, rolesGivable } from "./team.js";

const CODE = `${"a".repeat(20)}_-B9`;

describe("the team screens' helpers", () => {
  it("offers only the roles the API would let the reader give", () => {
    // An owner gives any role, owners included.
    expect(rolesGivable("owner", null)).toEqual(ORG_ROLES);
    expect(rolesGivable("owner", "owner")).toEqual(ORG_ROLES);
    // An admin never makes nor unmakes an owner.
    expect(rolesGivable("admin", null)).toEqual(["admin", "finance", "developer", "viewer"]);
    expect(rolesGivable("admin", "finance")).toEqual(["admin", "finance", "developer", "viewer"]);
    expect(rolesGivable("admin", "owner")).toEqual([]);
    // Nobody else manages members.
    for (const by of ["finance", "developer", "viewer"] as const) expect(rolesGivable(by, null)).toEqual([]);
  });

  it("lets anyone leave, and only managers remove, an owner only by an owner", () => {
    for (const by of ORG_ROLES) expect(mayRemove(by, by, true)).toBe(true);
    expect(mayRemove("owner", "owner", false)).toBe(true);
    expect(mayRemove("admin", "owner", false)).toBe(false);
    expect(mayRemove("admin", "viewer", false)).toBe(true);
    expect(mayRemove("finance", "viewer", false)).toBe(false);
    expect(mayRemove("viewer", "viewer", false)).toBe(false);
  });

  it("finds the invitation in a pasted code or join link, and nothing else", () => {
    expect(inviteOf(CODE)).toBe(CODE);
    expect(inviteOf(`  ${CODE}\n`)).toBe(CODE);
    expect(inviteOf(joinAddress("https://escrow.test", CODE))).toBe(CODE);
    expect(joinAddress("https://escrow.test", CODE)).toBe(`https://escrow.test/business/join#${CODE}`);
    for (const other of ["", "short", `${CODE}/x`, `https://escrow.test/business/join#`, `${"a".repeat(101)}`, `${CODE} ${CODE}`])
      expect(inviteOf(other), other).toBeNull();
  });

  it("sends on only a member or invitation id the API could have made", () => {
    expect(MEMBER_ID.test("almaz")).toBe(true);
    expect(MEMBER_ID.test("0193a8f0-0000-7000-8000-0000000000bb")).toBe(true);
    for (const bad of ["", ".", "..", "...", "a/b", "../x", "a b", "a?b"]) expect(MEMBER_ID.test(bad), bad).toBe(false);
    expect(INVITE_ID.test("0193a8f0-0000-7000-8000-0000000000bb")).toBe(true);
    expect(INVITE_ID.test("x")).toBe(false);
  });

  it("words every role, result and refusal in both languages", () => {
    for (const lang of ["en", "am"] as const) {
      const b = MESSAGES[lang].business;
      for (const role of ORG_ROLES) expect(b.team.roleMeans[role], role).toBeTruthy();
      for (const done of ["role", "removed", "revoked"] as const) expect(b.team.done[done]).toBeTruthy();
      expect(b.tabs.team).toBeTruthy();
      expect(b.team.membersHeading(2)).toContain("2");
      expect(problemMessage("INVITE_INVALID", lang)).not.toBe(problemMessage("SOMETHING_UNKNOWN", lang));
    }
  });
});
