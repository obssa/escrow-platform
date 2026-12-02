import type { MoneyView } from "./deal.js";

/**
 * The business screens (R3 step 6; ADR 0006): an organisation's dashboard and deals, for its members. Everything here is
 * read from the API, which checks membership and roles; the screens only show what it returns.
 */

export type OrgRole = "owner" | "admin" | "finance" | "developer" | "viewer";

/** An organisation the person belongs to, and their role in it (`GET /v1/orgs`). */
export interface Membership {
  readonly id: string;
  readonly name: string;
  readonly role: OrgRole;
}

/** A count of deals and their money, in santim (`GET /v1/orgs/:id/summary`). */
export interface Tally {
  readonly deals: number;
  readonly amount: string;
}

export interface OrgSummary {
  readonly unpaid: Tally;
  readonly held: Tally;
  readonly payingOut: Tally;
  readonly paidOut30Days: Tally;
  readonly disputed: number;
  readonly linksOn: number;
}

/** One row of the deals table (`GET /v1/orgs/:id/deals`). Amounts are santim. */
export interface OrgDealRow {
  readonly id: string;
  readonly state: string;
  readonly title: string;
  readonly price: string;
  readonly sellerReceives: string;
  readonly paymentLinkId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OrgDealPage {
  readonly deals: readonly OrgDealRow[];
  readonly next: string | null;
}

/** The views of the deals table, in the order its tabs show them; the API knows the same names. */
export const DEAL_VIEWS = ["all", "unpaid", "going", "disputed", "completed", "ended"] as const;
export type DealView = (typeof DEAL_VIEWS)[number];

/** An organisation's id: a UUID, as the API checks it. Anything else is never sent on. */
export const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A page's place in the deals table, as the API gives it (`next`). */
const AFTER = /^\d{1,15}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function dealViewOf(value: string | null): DealView {
  return (DEAL_VIEWS as readonly string[]).includes(value ?? "") ? (value as DealView) : "all";
}

export function afterOf(value: string | null): string | null {
  return value !== null && AFTER.test(value) ? value : null;
}

/** The query that asks the API for one page of one view. */
export function dealsQuery(view: DealView, after: string | null): string {
  const query = new URLSearchParams();
  if (view !== "all") query.set("view", view);
  if (after !== null) query.set("after", after);
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

/** The organisation a deal page acts for: `?org=` with a well-formed id, or none. */
export function actingFor(url: URL): string | null {
  const org = url.searchParams.get("org");
  return org !== null && ORG_ID.test(org) ? org : null;
}

/** An organisation's deal, opened as that organisation. */
export function orgDealPath(orgId: string, dealId: string): string {
  return `/deals/${encodeURIComponent(dealId)}?org=${encodeURIComponent(orgId)}`;
}

export const etb = (amount: string): MoneyView => ({ amount, currency: "ETB" });

/** Whether the role may make deals and links (the API's "deals.act"); it decides, this only hides what it would refuse. */
export function mayAct(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** Whether the role may manage members (the API's "members.manage"). */
export function mayManageMembers(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}
