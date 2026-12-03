/**
 * What each member of an organisation may do (docs/04, Organisations; docs/adr/0006-organisations-and-payment-links.md).
 * The one place this lives, as staff permissions live in http/auth.ts.
 */

export const ORG_ROLES = ["owner", "admin", "finance", "developer", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const ORG_PERMISSIONS = {
  /** See the organisation, its members and its deals. */
  "org.read": ["owner", "admin", "finance", "developer", "viewer"],
  /** Invite members, change their roles, remove them (an admin: never an owner, and never to owner). */
  "members.manage": ["owner", "admin"],
  /** Act in the organisation's deals and make its payment links. */
  "deals.act": ["owner", "admin"],
  /** Download statements and exports; see the payout account. */
  "statements.read": ["owner", "admin", "finance"],
  /** Change where the organisation is paid. */
  "payout_account.manage": ["owner", "finance"],
  /** Make, see and revoke its API keys (ADR 0007, section 1). */
  "keys.manage": ["owner", "admin", "developer"],
} as const satisfies Record<string, readonly OrgRole[]>;

export type OrgPermission = keyof typeof ORG_PERMISSIONS;

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (ORG_ROLES as readonly string[]).includes(value);
}

export function orgMay(role: OrgRole, permission: OrgPermission): boolean {
  return (ORG_PERMISSIONS[permission] as readonly OrgRole[]).includes(role);
}

/** Whether someone in `by` may give `role` to a member who is now `from` (null for someone joining). */
export function mayGiveRole(by: OrgRole, from: OrgRole | null, role: OrgRole): boolean {
  if (!orgMay(by, "members.manage")) return false;
  // Only an owner makes or unmakes an owner.
  if (role === "owner" || from === "owner") return by === "owner";
  return true;
}
