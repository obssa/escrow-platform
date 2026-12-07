import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { type ReadsFrom, readFor } from "../platform/replica.js";
import { type Member, memberMay, type OrgContext, type OrgError } from "./org-flow.js";
import { type LinkContext, linksOn } from "./payment-links.js";

/**
 * An organisation's deals and its dashboard (R3 step 6; docs/adr/0006-organisations-and-payment-links.md). For any
 * member: reading is "org.read". Every query acts for the organisation through `transactFor`, so row-level security
 * keeps each organisation to its own deals; holdings and payouts are reached only through those deals.
 */

/** The deal states each view of the list shows. */
export const DEAL_VIEWS = {
  all: null,
  /** Not paid yet: being agreed, or agreed and waiting for the buyer's payment. */
  unpaid: ["DRAFT", "PROPOSED", "AGREED"],
  /** Paid, and going: delivery, checking, a return. */
  going: ["ACTIVE", "DELIVERED", "INSPECTING", "RETURNING", "ACCEPTED"],
  disputed: ["DISPUTED"],
  completed: ["COMPLETED"],
  /** Ended without a sale. */
  ended: ["CANCELLED", "EXPIRED"],
} as const satisfies Record<string, readonly string[] | null>;
export type DealListView = keyof typeof DEAL_VIEWS;

export const ORG_DEALS_PAGE = 50;

export type OrgDealRow = {
  readonly id: string;
  readonly state: string;
  /** The item's title, from the deal's current terms. */
  readonly title: string;
  /** In santim. */
  readonly price: string;
  /** What the organisation receives under the current terms, in santim. */
  readonly sellerReceives: string;
  readonly paymentLinkId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type OrgDealPage = { readonly deals: readonly OrgDealRow[]; readonly next: string | null };

/** A page's place in the list: the last deal's creation time and id, newest first. */
const CURSOR = /^(\d{1,15})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** An organisation's deals, newest first, a page at a time; `after` is the `next` of the page before. */
export async function listOrgDeals(
  ctx: OrgContext & ReadsFrom,
  member: Member,
  organisationId: string,
  input: { readonly view: DealListView; readonly after?: string | undefined },
): Promise<Result<OrgDealPage, OrgError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  const cursor = input.after === undefined ? null : CURSOR.exec(input.after);
  if (input.after !== undefined && cursor === null) return err({ code: "INVALID_REQUEST" });
  const states = DEAL_VIEWS[input.view];
  // The role on the primary, the list where reads go (ADR 0011).
  const may = (tx: Queryable) => memberMay(tx, ctx, organisationId, member, "org.read", "shared");
  return readFor(ctx, organisationId, may, async (tx): Promise<Result<OrgDealPage, OrgError>> => {
    const found = await tx.query(
      `SELECT d.id, d.state, t.document -> 'item' ->> 'title' AS title, d.price::text AS price,
              t.quote -> 'sellerReceives' ->> 'amount' AS seller_receives, d.payment_link_id,
              ${MS("d.created_at")} AS created_at, ${MS("d.updated_at")} AS updated_at
         FROM app.deals d JOIN app.deal_terms t ON t.deal_id = d.id AND t.version = d.terms_version
        WHERE d.organisation_id = $1 AND d.mode = $2
          AND ($3::text[] IS NULL OR d.state = ANY ($3::text[]))
          AND ($4::bigint IS NULL OR (d.created_at, d.id) < (${TS(4)}, $5::uuid))
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT ${ORG_DEALS_PAGE + 1}`,
      [organisationId, ctx.mode, states, cursor === null ? null : Number(cursor[1]), cursor === null ? null : cursor[2]],
    );
    const rows = found.rows as {
      id: string;
      state: string;
      title: string | null;
      price: string;
      seller_receives: string | null;
      payment_link_id: string | null;
      created_at: string;
      updated_at: string;
    }[];
    const deals = rows.slice(0, ORG_DEALS_PAGE).map(
      (row): OrgDealRow => ({
        id: row.id,
        state: row.state,
        title: row.title ?? "",
        price: row.price,
        sellerReceives: row.seller_receives ?? "0",
        paymentLinkId: row.payment_link_id,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }),
    );
    const last = deals.at(-1);
    return ok({ deals, next: rows.length > ORG_DEALS_PAGE && last !== undefined ? `${last.createdAt}.${last.id}` : null });
  });
}

/** A count of deals and their money, in santim. */
export type Tally = { readonly deals: number; readonly amount: string };

export type OrgSummary = {
  /** Deals not paid yet, and their price. */
  readonly unpaid: Tally;
  /**
   * Money held for the organisation's paid deals, not released yet: what it receives once each is. A released deal's
   * holding waits for its payout to arrive, and is counted with the payouts on their way, never here as well.
   */
  readonly held: Tally;
  /** Released to the organisation and on its way: payouts not yet confirmed by the provider. */
  readonly payingOut: Tally;
  /** Payouts the provider confirmed in the last 30 days. */
  readonly paidOut30Days: Tally;
  readonly disputed: number;
  /** Payment links still on. */
  readonly linksOn: number;
};

const DAY = 24 * 3_600_000;
const tally = (row: { deals: string | number; amount: string | null }): Tally => ({ deals: Number(row.deals), amount: row.amount ?? "0" });

/** The organisation's dashboard: what is waiting, held, on its way and paid, from its own deals only. */
export async function orgSummary(ctx: LinkContext & ReadsFrom, member: Member, organisationId: string): Promise<Result<OrgSummary, OrgError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  const may = (tx: Queryable) => memberMay(tx, ctx, organisationId, member, "org.read", "shared");
  return readFor(ctx, organisationId, may, async (tx): Promise<Result<OrgSummary, OrgError>> => {
    const deals = (
      await tx.query(
        `SELECT count(*) FILTER (WHERE state = ANY ($3::text[])) AS unpaid_deals,
                sum(price) FILTER (WHERE state = ANY ($3::text[]))::text AS unpaid_amount,
                count(*) FILTER (WHERE state = 'DISPUTED') AS disputed
           FROM app.deals WHERE organisation_id = $1 AND mode = $2`,
        [organisationId, ctx.mode, DEAL_VIEWS.unpaid],
      )
    ).rows[0] as { unpaid_deals: string; unpaid_amount: string | null; disputed: string };
    const held = (
      await tx.query(
        `SELECT count(DISTINCT d.id) AS deals, sum(h.seller_receives)::text AS amount
           FROM app.holdings h JOIN app.deals d ON d.id = h.deal_id
          WHERE d.organisation_id = $1 AND d.mode = $2 AND h.state IN ('FUNDED', 'FROZEN')`,
        [organisationId, ctx.mode],
      )
    ).rows[0] as { deals: string; amount: string | null };
    const payouts = (
      await tx.query(
        `SELECT count(*) FILTER (WHERE p.state <> 'CONFIRMED') AS going_deals,
                sum(p.amount) FILTER (WHERE p.state <> 'CONFIRMED')::text AS going_amount,
                count(*) FILTER (WHERE p.state = 'CONFIRMED' AND p.updated_at >= ${TS(3)}) AS paid_deals,
                sum(p.amount) FILTER (WHERE p.state = 'CONFIRMED' AND p.updated_at >= ${TS(3)})::text AS paid_amount
           FROM app.payouts p JOIN app.deals d ON d.id = p.deal_id
          WHERE d.organisation_id = $1 AND d.mode = $2`,
        [organisationId, ctx.mode, ctx.now() - 30 * DAY],
      )
    ).rows[0] as { going_deals: string; going_amount: string | null; paid_deals: string; paid_amount: string | null };
    const on = await linksOn(tx, ctx, organisationId);
    return ok({
      unpaid: tally({ deals: deals.unpaid_deals, amount: deals.unpaid_amount }),
      held: tally(held),
      payingOut: tally({ deals: payouts.going_deals, amount: payouts.going_amount }),
      paidOut30Days: tally({ deals: payouts.paid_deals, amount: payouts.paid_amount }),
      disputed: Number(deals.disputed),
      linksOn: on,
    });
  });
}
