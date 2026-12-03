import type { OrgRole } from "./business.js";

/**
 * The team screens (R3 step 6; ADR 0006): an organisation's members and invitations. The API decides who may do what;
 * these mirror its rules (`organisations/roles.ts`) only to hide what it would refuse.
 */

export const ORG_ROLES: readonly OrgRole[] = ["owner", "admin", "finance", "developer", "viewer"];

export interface TeamMember {
  readonly memberId: string;
  /** How the others recognise them: a phone number mostly hidden, or a test-mode name. */
  readonly label: string;
  readonly role: OrgRole;
  readonly addedAt: number;
}

export interface TeamInvite {
  readonly id: string;
  readonly role: OrgRole;
  readonly expiresAt: number;
}

/** One organisation as a member sees it (`GET /v1/orgs/:id`). Invitations only for those who manage members. */
export interface Team {
  readonly id: string;
  readonly name: string;
  readonly role: OrgRole;
  readonly members: readonly TeamMember[];
  readonly invites: readonly TeamInvite[];
}

function manages(by: OrgRole): boolean {
  return by === "owner" || by === "admin";
}

/** The roles someone in `by` may give a member who is now `from` (null for an invitation): only an owner makes or unmakes an owner. */
export function rolesGivable(by: OrgRole, from: OrgRole | null): readonly OrgRole[] {
  if (!manages(by)) return [];
  if (from === "owner" && by !== "owner") return [];
  return ORG_ROLES.filter((role) => role !== "owner" || by === "owner");
}

/** Whether someone in `by` may remove a member in `role`; anyone may leave. One owner always stays (the API counts). */
export function mayRemove(by: OrgRole, role: OrgRole, self: boolean): boolean {
  if (self) return true;
  if (!manages(by)) return false;
  return role !== "owner" || by === "owner";
}

/** An invitation as the API makes them. */
const INVITE = /^[A-Za-z0-9_-]{20,100}$/;

/**
 * The invitation in what someone pasted: the code itself, or the whole join link (its `#` part). Anything else is
 * nothing, so nothing else is ever sent on.
 */
export function inviteOf(text: string): string | null {
  const trimmed = text.trim();
  const hash = trimmed.lastIndexOf("#");
  const code = hash === -1 ? trimmed : trimmed.slice(hash + 1);
  return INVITE.test(code) ? code : null;
}

/** The join link an invitation is shared as. The code is after `#`, so it never reaches a server's logs. */
export function joinAddress(publicUrl: string, invite: string): string {
  return `${publicUrl}/business/join#${invite}`;
}

/** A member id as the API knows them: a test-mode name or an account's id. Anything else is never sent on. */
// Never dots alone: "." or ".." in an address would name another path.
export const MEMBER_ID = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/;
export const INVITE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
