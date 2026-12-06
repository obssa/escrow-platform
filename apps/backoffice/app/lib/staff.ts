/** Staff roles and what the back office calls things (docs/04). Shared by the server and the pages. */

export const ROLES = ["administrator", "support", "identity_reviewer", "dispute_handler", "finance", "compliance"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  administrator: "Administrator",
  support: "Support",
  identity_reviewer: "Identity reviewer",
  dispute_handler: "Dispute handler",
  finance: "Finance",
  compliance: "Compliance",
};

const STAFF_ID = /^[A-Za-z0-9_-]{1,100}$/;

export function isStaffId(value: string): boolean {
  return STAFF_ID.test(value);
}

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/** What each work item is, in a few words, and what to do about it. */
export const TOPIC: Readonly<Record<string, { readonly title: string; readonly todo: string }>> = {
  "payout.approval_needed": { title: "Payout waiting for approval", todo: "Check the deal, then approve the payout." },
  "payout.attention": { title: "Payout needs attention", todo: "Find out what stopped it; requeue it, or lift or resolve its hold." },
  "refund.attention": { title: "Refund needs attention", todo: "Find out what stopped it; requeue it, or lift or resolve its hold." },
  "payment.attention": { title: "Payment answer that cannot be right", todo: "Check the payment with the provider." },
  "payment.unmatched": { title: "Money that could not be used", todo: "It goes back by itself; check that it does." },
  "worker.set_aside": { title: "Work the system set aside", todo: "Find out why it kept failing, then retry it." },
  "deal.review_needed": { title: "Deal held up for a person", todo: "Look at why, and talk to the people in it if needed." },
  "deal.handover_locked": { title: "Handover code locked", todo: "Help the buyer get a new code if they need one." },
  "dispute.review_needed": { title: "Dispute to decide", todo: "Read the case, agreement first, and decide." },
  "dispute.appealed": { title: "Appeal to decide", todo: "Another case handler decides, not whoever decided first." },
  "staff.change_proposed": { title: "Change to staff access", todo: "Check who it is and why, then approve it or turn it down." },
};

export function topicOf(topic: string): { readonly title: string; readonly todo: string } {
  return TOPIC[topic] ?? { title: topic, todo: "Look at what it is about." };
}

/** The ids a work item names, as short labels, in a fixed order. */
export function subjects(payload: Readonly<Record<string, unknown>>): { readonly label: string; readonly id: string }[] {
  const names: Readonly<Record<string, string>> = {
    dealId: "Deal",
    disputeId: "Dispute",
    payoutId: "Payout",
    refundId: "Refund",
    paymentId: "Payment",
    rowId: "Queued work",
    changeId: "Staff change",
  };
  return Object.entries(names).flatMap(([key, label]) => {
    const id = payload[key];
    return typeof id === "string" ? [{ label, id }] : [];
  });
}

/** How many items wait, as the page says it. Unknown when the queue could not be read. */
export function queueLine(open: number | null, shown: number): string {
  if (open === null) return "the queue could not be read just now.";
  if (open === 0) return "nothing waiting.";
  return `${open} waiting, oldest first.${open > shown ? ` Showing the first ${shown}.` : ""}`;
}

/**
 * What each role may do, for the permissions the pages use: the same lists as the API's table (apps/api/src/http/auth.ts,
 * from docs/04), kept equal by a test. The pages use it only to show the right tools; the API enforces it on every call.
 */
export const MAY = {
  "deal.inspect": ["administrator", "support", "dispute_handler", "finance", "compliance"],
  "dispute.read": ["administrator", "support", "dispute_handler", "compliance"],
  "payouts.read": ["administrator", "support", "finance", "compliance"],
  "ledger.read": ["administrator", "finance", "compliance"],
  "dispute.decide": ["administrator", "dispute_handler"],
  "payout.approve": ["administrator", "finance"],
  "payouts.pause": ["administrator", "finance"],
  "funding.pause": ["administrator", "finance"],
  "org.keys.revoke": ["administrator", "compliance"],
  "account.sessions.end": ["administrator", "support", "compliance"],
  "payout.requeue": ["administrator", "finance"],
  "refund.requeue": ["administrator", "finance"],
  "transfer.lift_hold": ["administrator", "finance"],
  "staff.manage": ["administrator"],
  "staff.approve": ["administrator", "finance", "compliance"],
} as const satisfies Readonly<Record<string, readonly Role[]>>;

export type Permission = keyof typeof MAY;

export function may(role: Role, permission: Permission): boolean {
  return (MAY[permission] as readonly Role[]).includes(role);
}

/** The page about a work item's subject, if this role may open it: the dispute case first, else the deal, else staff. */
export function pageFor(role: Role, payload: Readonly<Record<string, unknown>>): string | null {
  const { disputeId, dealId, changeId } = payload;
  // Opened from the queue, the item is why: the page records it as the reason (docs/04, section 9).
  if (typeof disputeId === "string" && may(role, "dispute.read")) return `/disputes/${encodeURIComponent(disputeId)}?reason=work_queue`;
  if (typeof dealId === "string" && may(role, "deal.inspect")) return `/deals/${encodeURIComponent(dealId)}?reason=work_queue`;
  if (typeof changeId === "string" && may(role, "staff.approve")) return "/team";
  return null;
}

export type Tone = "held" | "ok" | "danger" | "info" | "muted";

const TONES: Readonly<Record<string, Tone>> = {
  // Money sitting with us, waiting on someone.
  ACTIVE: "held",
  DELIVERED: "held",
  INSPECTING: "held",
  RETURNING: "held",
  FUNDED: "held",
  PART_FUNDED: "held",
  RELEASE_PENDING: "held",
  REFUND_PENDING: "held",
  AWAITING_APPROVAL: "held",
  // Something wrong, or a person must act.
  DISPUTED: "danger",
  FROZEN: "danger",
  NEEDS_ATTENTION: "danger",
  FAILED: "danger",
  IN_REVIEW: "danger",
  APPEALED: "danger",
  // Settled.
  ACCEPTED: "ok",
  COMPLETED: "ok",
  RELEASED: "ok",
  REFUNDED: "ok",
  SETTLED: "ok",
  CONFIRMED: "ok",
  FINAL: "ok",
  CLOSED: "ok",
  // Ended without money moving.
  CANCELLED: "muted",
  EXPIRED: "muted",
  WITHDRAWN: "muted",
};

/** The colour of a state's chip. Staff see the state's own name, so the chip only adds how it stands. */
export function toneOf(state: string): Tone {
  return TONES[state] ?? "info";
}

export const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  RELEASE: "Release the money to the seller",
  REFUND: "Refund the buyer",
};

/** Why a case handler decided as they did (apps/api/src/deals/case-flow.ts, DECISION_REASONS). */
export const DECISION_REASONS = [
  { value: "NOT_DELIVERED", label: "It was not delivered" },
  { value: "NOT_AS_AGREED", label: "It is not as agreed" },
  { value: "AS_AGREED", label: "It is as agreed" },
  { value: "NO_EVIDENCE", label: "No evidence for the complaint" },
  { value: "OTHER", label: "Something else (say what in the note)" },
] as const;

/** The parts of the terms a dispute can be about besides an acceptance point (dispute-flow.ts, DISPUTE_TERMS). */
export const TERM_LABEL: Readonly<Record<string, string>> = {
  item: "What is sold",
  condition: "Its condition",
  included: "What comes with it",
  delivery: "The delivery",
};

/**
 * Why a staff member opens a deal or a dispute case, asked before anything is shown and recorded with the view
 * (apps/api/src/staff/views.ts, VIEW_REASONS; docs/04, section 9).
 */
export const VIEW_REASONS = [
  { value: "work_queue", label: "An item in the work queue" },
  { value: "customer_contact", label: "The customer contacted us about it" },
  { value: "dispute", label: "Handling or reviewing a dispute" },
  { value: "money_check", label: "Checking a payout, a refund or the books" },
  { value: "compliance_review", label: "A compliance or risk review" },
  { value: "incident", label: "An incident" },
] as const;

export type ViewReason = (typeof VIEW_REASONS)[number]["value"];

/** The reason a page address gives, if it is one on the list; otherwise the page asks first. */
export function viewReasonIn(address: string): ViewReason | null {
  const given = new URL(address, "http://office.invalid").searchParams.getAll("reason");
  if (given.length !== 1) return null;
  return VIEW_REASONS.find((reason) => reason.value === given[0])?.value ?? null;
}

/** Why a payout or refund is sent again (apps/api/src/deals/sending.ts, REQUEUE_REASONS). */
export const REQUEUE_REASONS = [
  { value: "DESTINATION_FIXED", label: "The account to pay into was added or corrected" },
  { value: "BALANCE_TOPPED_UP", label: "Our balance at the provider was topped up" },
  { value: "PROVIDER_ISSUE_RESOLVED", label: "The provider fixed a fault on its side" },
  { value: "APPROVAL_RECONSIDERED", label: "Put forward again for approval" },
] as const;

export interface Transfer {
  readonly state: string;
  readonly hold: unknown;
}

export type Tool = "approve" | "requeue" | "lift" | "resolve";

/**
 * The tools that fit a payout or refund as it stands, and that this role may use. A held transfer is reconciled first
 * (lift the hold, or resolve it as made); only then can it be sent again. Refunds need no approval.
 */
export function toolsFor(role: Role, kind: "payout" | "refund", transfer: Transfer): Tool[] {
  if (transfer.hold !== null && transfer.hold !== undefined) return may(role, "transfer.lift_hold") ? ["lift", "resolve"] : [];
  if (kind === "payout" && transfer.state === "AWAITING_APPROVAL") return may(role, "payout.approve") ? ["approve"] : [];
  if (transfer.state === "NEEDS_ATTENTION") return may(role, kind === "payout" ? "payout.requeue" : "refund.requeue") ? ["requeue"] : [];
  return [];
}

/** The agreed point or term that decides a dispute, as one form value: "point:0" for the first point, "term:delivery". */
export function decidingChoice(deciding: { readonly point: number } | { readonly term: string }): string {
  return "point" in deciding ? `point:${deciding.point}` : `term:${deciding.term}`;
}

/** The form value read back, or null for anything else. The API checks that the point exists in the terms. */
export function readDeciding(value: string): { readonly point: number } | { readonly term: string } | null {
  const point = /^point:(0|[1-9]\d?)$/.exec(value);
  // The API takes points 0 to 49 (twelve at most are ever agreed); anything above is not a point of these terms.
  if (point?.[1] !== undefined) return Number(point[1]) <= 49 ? { point: Number(point[1]) } : null;
  const term = value.startsWith("term:") ? value.slice("term:".length) : "";
  return Object.hasOwn(TERM_LABEL, term) ? { term } : null;
}

/** What decided a dispute, as staff read it: "Point 2" for the stored index 1, or the term's name. */
export function decidingText(point: unknown, term: unknown): string {
  if (typeof point === "number") return `Point ${point + 1}`;
  if (typeof term === "string") return Object.hasOwn(TERM_LABEL, term) ? (TERM_LABEL[term] ?? term) : term;
  return "—";
}

/** Why a case handler decided as they did, in words; the code itself for anything unknown. */
export function reasonText(code: unknown): string {
  return DECISION_REASONS.find((reason) => reason.value === code)?.label ?? (typeof code === "string" ? code : "—");
}

/**
 * A staff invitation's link. The invitation goes in the fragment, after "#", which browsers never send to a server, so
 * it is in no request line and no access log (review of #74). The command on the server prints the same form.
 */
export function inviteLink(publicUrl: string, invite: string): string {
  return `${publicUrl}/enrol#invite=${encodeURIComponent(invite)}`;
}

/** The invitation in a link's fragment ("#invite=…"), or null when there is none in the expected form. */
export function inviteFromHash(hash: string): string | null {
  const found = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get("invite");
  return found !== null && /^[A-Za-z0-9_-]{20,100}$/.test(found) ? found : null;
}
