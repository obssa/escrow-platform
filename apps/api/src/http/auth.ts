import type { Mode } from "@escrow/domain";
import type { Actor } from "../deals/agreement-flow.js";

/**
 * Who is calling. See docs/04-security-and-standards.md.
 *
 * The HTTP layer does not know how people sign in. It asks an `Authenticator` who the request is
 * from. The real one (passkeys, sessions, API keys) arrives with sign-in. Until then the only
 * authenticator is the test one below, and the server refuses to start with it in live mode.
 */

export const STAFF_ROLES = ["administrator", "support", "identity_reviewer", "dispute_handler", "finance", "compliance"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export interface Staff {
  readonly staffId: string;
  readonly role: StaffRole;
  /** Set when signed in for real, with a passkey: their name and the session. The test header has neither. */
  readonly name?: string;
  readonly session?: { readonly sessionId: string; readonly steppedUpAt?: number | null };
}

/** What a staff member may do through the API. From the table in docs/04; this is where it is enforced. */
export const STAFF_PERMISSIONS = {
  /** Who they are signed in as, and signing out: every role. */
  "staff.self": ["administrator", "support", "identity_reviewer", "dispute_handler", "finance", "compliance"],
  /** Read how a deal was agreed, when handling a case. */
  "agreement.read": ["administrator", "support", "dispute_handler", "compliance"],
  /** Read a dispute case: the agreement first, then what each side said and did (docs/04: dispute cases). */
  "dispute.read": ["administrator", "support", "dispute_handler", "compliance"],
  /** Read everything about one deal's money: holdings, payments, payouts, refunds, history, decisions. */
  "deal.inspect": ["administrator", "support", "dispute_handler", "finance", "compliance"],
  /** See payouts and refunds: state, attempt, note, hold (docs/04: payouts and the pause switch). */
  "payouts.read": ["administrator", "support", "finance", "compliance"],
  /** Read what customers and case handlers wrote in a dispute: free text that can hold personal details (docs/04). */
  "dispute.words": ["administrator", "dispute_handler", "compliance"],
  /** See ledger entries and balances (docs/04: ledger and reconciliation). */
  "ledger.read": ["administrator", "finance", "compliance"],
  /** See the work queue, and mark an item handled. Each role sees only the items it handles (backoffice/work.ts). */
  "work.handle": ["administrator", "support", "identity_reviewer", "dispute_handler", "finance", "compliance"],
  /** Approve a payout that is waiting for a person. */
  "payout.approve": ["administrator", "finance"],
  /** Stop or allow all payouts. */
  "payouts.pause": ["administrator", "finance"],
  /** Stop or allow new payments being opened (docs/04, section 9). */
  "funding.pause": ["administrator", "finance"],
  /** Revoke every API key of one organisation at once, in an incident (docs/04, section 9). */
  "org.keys.revoke": ["administrator", "compliance"],
  /** End every session of one person and forget their trusted devices, in an account-takeover incident (docs/04, section 9). */
  "account.sessions.end": ["administrator", "support", "compliance"],
  /** Send a payout again after fixing what stopped it. */
  "payout.requeue": ["administrator", "finance"],
  "dispute.decide": ["administrator", "dispute_handler"],
  /** Send a refund again after fixing what stopped it. */
  "refund.requeue": ["administrator", "finance"],
  /**
   * Put forward, approve or turn down that a payout or refund whose outcome stayed unknown was never made: approved by
   * someone other than who put it forward (security audit M2-M3).
   */
  "transfer.rule_not_made": ["administrator", "finance"],
  /** Lift or resolve the hold on a payout or refund, once reconciled with the provider. */
  "transfer.lift_hold": ["administrator", "finance"],
  /** See the staff, put forward invitations and role changes, and disable someone at once (docs/04: staff and roles). */
  "staff.manage": ["administrator"],
  /** See changes to who has access, and approve or turn them down: never one's own (docs/04: second-person approvals). */
  "staff.approve": ["administrator", "finance", "compliance"],
} as const satisfies Record<string, readonly StaffRole[]>;

export type StaffPermission = keyof typeof STAFF_PERMISSIONS;

export function allowed(staff: Staff, permission: StaffPermission): boolean {
  return (STAFF_PERMISSIONS[permission] as readonly StaffRole[]).includes(staff.role);
}

export type RequestHeaders = Readonly<Record<string, string | undefined>>;

/**
 * How a request uses the session: `quiet` is a page waiting to be told of a change (ADR 0010). It does not count as the
 * person using the service, so a page left open does not keep an idle session alive (review of #191).
 */
export interface Use {
  readonly quiet?: boolean;
}

export interface Authenticator {
  /** Modes this authenticator may be used in. */
  readonly modes: readonly Mode[];
  /** The signed-in customer, or null. */
  user(headers: RequestHeaders, use?: Use): Promise<Actor | null>;
  /** The signed-in staff member, or null. */
  staff(headers: RequestHeaders): Promise<Staff | null>;
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Any spelling PostgreSQL reads as a UUID (with or without hyphens, anywhere): never a test identity (review of #74). */
const looksLikeUuid = (id: string): boolean => /^[0-9a-f]{32}$/i.test(id.replaceAll("-", ""));

/**
 * For tests and test mode only: trusts a header naming the caller.
 * `X-Test-User: user_1` for a customer, `X-Test-Staff: staff_1:finance` for staff.
 * It offers no security at all, which is why it declares that it may only be used in test mode.
 */
export function testAuthenticator(): Authenticator {
  return {
    modes: ["test"],
    user: (headers) => {
      const id = headers["x-test-user"];
      // Never the id of a real account (a UUID): the test header cannot act as someone who signed up.
      return Promise.resolve(id !== undefined && ID.test(id) && !looksLikeUuid(id) ? { userId: id, test: true as const } : null);
    },
    staff: (headers) => {
      const [staffId, role, extra] = (headers["x-test-staff"] ?? "").split(":");
      const known = STAFF_ROLES.find((r) => r === role);
      // Never the id of a real staff member (a UUID): the test header cannot act as someone invited for real.
      return Promise.resolve(
        staffId !== undefined && ID.test(staffId) && !looksLikeUuid(staffId) && known !== undefined && extra === undefined ? { staffId, role: known } : null,
      );
    },
  };
}
