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
