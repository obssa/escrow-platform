import {
  accept,
  acceptanceDeadline,
  confirmPoint,
  dealMachine,
  err,
  fundingDeadline,
  isAgreed,
  KEY_POINTS,
  type MoneyJson,
  ok,
  propose,
  type Result,
  ruleSetAt,
  transition,
  unwrap,
} from "@escrow/domain";
import { LINK_CODE, receivesAsAccepted } from "../organisations/payment-links.js";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import {
  type Actor,
  assess,
  type Context,
  type DealError,
  type DealView,
  isMember,
  MS,
  mustLoad,
  OVER_DAILY_CAP,
  openHolding,
  recordEvent,
  recordEvidence,
  storeVersion,
  TS,
  view,
  withinPlatformCap,
} from "./agreement-flow.js";
import { dealTermsFromLink, fingerprint, type LinkTerms } from "./terms.js";

/**
 * Buying through a payment link (R3 step 4; docs/adr/0006-organisations-and-payment-links.md, section 3).
 *
 * The organisation accepted the link's terms when the version was made. The buyer, signed in as themselves, has read
 * them and confirmed each key point on the link's page; here the deal is made from the link's current version, with the
 * organisation as the seller, the buyer's confirmations and acceptance recorded, and it is AGREED at once, with its
 * holding, ready to pay. One transaction, acting for the link's organisation (row-level security lets only that make
 * its deal), safe to repeat with the same idempotency key.
 */

export type LinkDealError =
  | DealError
  /** Paused: under today's rules the organisation would receive less than it accepted; someone in it must confirm again. */
  | { readonly code: "LINK_UNAVAILABLE"; readonly reason: "disabled" | "ended" | "sold_out" | "paused" }
  /** This buyer already has a deal from this link that is not paid yet: that one is paid or cancelled first. */
  | { readonly code: "UNPAID_DEAL_OPEN"; readonly dealId: string }
  /** What the buyer would pay is not what they were shown (the rules changed since): they must read it again. */
  | { readonly code: "QUOTE_CHANGED" }
  /** Paying is paused in an incident (docs/04, section 9): no deal is made that could not be paid. */
  | { readonly code: "FUNDING_PAUSED" };

export async function buyFromLink(
  ctx: Context,
  actor: Actor,
  input: {
    readonly idempotencyKey: string;
    readonly code: string;
    /** The version of the link's terms the buyer read. */
    readonly version: number;
    /** The key points the buyer confirmed, one by one, on the link's page: all of them. */
    readonly confirmed: readonly string[];
    /** What the buyer was shown they would pay. */
    readonly buyerPays: MoneyJson;
  },
): Promise<Result<Answer<DealView>, LinkDealError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  // An organisation buys nothing yet (ADR 0006, section 5).
  if (actor.organisation !== undefined) return err({ code: "ORGANISATION_SELLS_ONLY" });
  if (!LINK_CODE.test(input.code)) return err({ code: "NOT_FOUND" });
  const of = await ctx.pool.query("SELECT app.organisation_of_payment_link($1, $2) AS id", [input.code, ctx.mode]);
  const organisationId = (of.rows[0] as { id: string | null }).id;
  if (organisationId === null) return err({ code: "NOT_FOUND" });

  const id = {
    scope: `${actor.userId} links.buy`,
    key: input.idempotencyKey,
    request: { code: input.code, version: input.version, confirmed: [...input.confirmed].sort(), buyerPays: { ...input.buyerPays } },
  };
  // The buyer is not a member: the transaction acts for the organisation only to make its deal from its link.
  return transactFor(ctx.pool, organisationId, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, LinkDealError>> => {
      const now = ctx.now();
      const locked = await tx.query(
        `SELECT id, version, max_deals, deals_made, (extract(epoch FROM ends_at) * 1000)::bigint::text AS ends_at, disabled_at IS NOT NULL AS disabled
           FROM app.payment_links WHERE code = $1 AND mode = $2 AND organisation_id = $3 FOR UPDATE`,
        [input.code, ctx.mode, organisationId],
      );
      const link = locked.rows[0] as
        | { id: string; version: number; max_deals: number | null; deals_made: number; ends_at: string | null; disabled: boolean }
        | undefined;
      if (link === undefined) return err({ code: "NOT_FOUND" });
      if (link.disabled) return err({ code: "LINK_UNAVAILABLE", reason: "disabled" });
      if (link.ends_at !== null && Number(link.ends_at) <= now) return err({ code: "LINK_UNAVAILABLE", reason: "ended" });
      // A deal from a link is made to be paid at once: while paying is paused, none is made, so none waits unpayable.
      const paused = await tx.query("SELECT is_on FROM app.switches WHERE name = 'funding_paused'");
      if ((paused.rows[0] as { is_on: boolean }).is_on) return err({ code: "FUNDING_PAUSED" });
      // Its places are taken by its deals still going: one cancelled or expired gives its place back (review of #118).
      // Counted under the link's row lock, which every deal made from it takes first.
      const going = await tx.query(
        `SELECT count(*)::int AS taken, (array_agg(id ORDER BY id) FILTER (WHERE buyer_id = $2 AND state IN ('PROPOSED', 'AGREED')))[1] AS unpaid
           FROM app.deals WHERE payment_link_id = $1 AND state NOT IN ('CANCELLED', 'EXPIRED')`,
        [link.id, actor.userId],
      );
      const { taken, unpaid } = going.rows[0] as { taken: number; unpaid: string | null };
      // One unpaid deal per buyer per link, so nobody holds its places without paying.
      if (unpaid !== null) return err({ code: "UNPAID_DEAL_OPEN", dealId: unpaid });
      if (link.max_deals !== null && taken >= link.max_deals) return err({ code: "LINK_UNAVAILABLE", reason: "sold_out" });
      if (input.version !== link.version) return err({ code: "TERMS_CHANGED", version: link.version });
      if (input.confirmed.some((point) => !(KEY_POINTS as readonly string[]).includes(point))) return err({ code: "UNKNOWN_KEY_POINT" });
      const missing = KEY_POINTS.filter((point) => !input.confirmed.includes(point));
      if (missing.length > 0) return err({ code: "POINTS_NOT_CONFIRMED", missing });

      const buyerId = actor.userId;
      // An organisation never deals with its own members: that would be one side on both.
      if (buyerId === organisationId || (await isMember(tx, organisationId, buyerId))) return err({ code: "SAME_PARTY" });

      const versionRow = await tx.query(
        `SELECT terms, fingerprint, made_by, ${MS("made_at")} AS made_at, seller_receives::text AS seller_receives
           FROM app.payment_link_versions WHERE link_id = $1 AND version = $2`,
        [link.id, link.version],
      );
      const accepted = versionRow.rows[0] as { terms: LinkTerms; fingerprint: string; made_by: string; made_at: string; seller_receives: string | null };
      const { terms: linkTerms, made_by: madeBy } = accepted;
      const terms = dealTermsFromLink(linkTerms, now);

      const rules = ruleSetAt(ctx.ruleSets, now, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE", reason: rules.error.code });
      const assessed = await assess(tx, ctx, rules.value, terms, buyerId, organisationId, null, now);
      if (!assessed.ok) return assessed;
      const buyerPays = assessed.value.quote.buyerPays;
      if (input.buyerPays.currency !== buyerPays.currency || input.buyerPays.amount !== buyerPays.amount.toString()) return err({ code: "QUOTE_CHANGED" });
      // The organisation accepted what it would receive when the version was made; never less (review of #118).
      if (!receivesAsAccepted(accepted.seller_receives, assessed.value.quote.sellerReceives.amount)) return err({ code: "LINK_UNAVAILABLE", reason: "paused" });

      // The seller's acceptance is the link's; the buyer confirms every key point and accepts.
      let agreement = unwrap(propose("seller", fingerprint(terms)));
      for (const point of KEY_POINTS) agreement = unwrap(confirmPoint(agreement, "buyer", point));
      agreement = unwrap(accept(agreement, "buyer"));
      if (!isAgreed(agreement)) throw new Error("a deal from a payment link must be agreed by both sides");
      const proposed = unwrap(transition(dealMachine, "DRAFT", "send", "seller"));
      const state = unwrap(transition(dealMachine, proposed, "both_accepted", "system"));

      const inserted = await tx.query(
        `INSERT INTO app.deals (mode, state, buyer_id, seller_id, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement,
           acceptance_deadline, funding_deadline, created_at, updated_at, terms_set_at, organisation_id, payment_link_id, payment_link_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, ${TS(12)}, ${TS(13)}, ${TS(14)}, ${TS(14)}, ${TS(14)}, $15, $16, $17) RETURNING id`,
        [
          ctx.mode,
          state,
          buyerId,
          organisationId,
          terms.category,
          assessed.value.price.amount.toString(),
          assessed.value.price.currency,
          rules.value.version,
          agreement.version,
          agreement.fingerprint,
          JSON.stringify(agreement),
          acceptanceDeadline(rules.value, now),
          fundingDeadline(rules.value, now),
          now,
          organisationId,
          link.id,
          link.version,
        ],
      );
      const dealId = (inserted.rows[0] as { id: string }).id;
      const deal = { id: dealId, agreement };

      await storeVersion(tx, dealId, agreement, terms, assessed.value, "seller", "", now);
      // The organisation's acceptance: the link version's, by the member who made it, when they made it, of the link's
      // own terms (its fingerprint), not of this deal's dates (review of #118).
      const seller: Actor = { userId: madeBy, organisation: { id: organisationId, permission: "deals.act" } };
      await recordEvidence(tx, ctx, deal, "seller", seller, "accepted_link", null, { at: Number(accepted.made_at), fingerprint: accepted.fingerprint });
      for (const point of KEY_POINTS) await recordEvidence(tx, ctx, deal, "buyer", actor, "confirmed_point", point);
      await recordEvidence(tx, ctx, deal, "buyer", actor, "accepted", null);
      await recordEvent(tx, ctx, dealId, "send", "DRAFT", proposed, "seller", madeBy);
      await recordEvent(tx, ctx, dealId, "both_accepted", proposed, state, "system", "");
      await tx.query(`UPDATE app.payment_links SET deals_made = deals_made + 1, updated_at = ${TS(2)} WHERE id = $1`, [link.id, now]);

      const loaded = unwrap(await mustLoad(tx, ctx, dealId));
      await openHolding(tx, ctx, loaded);
      if (!(await withinPlatformCap(tx, ctx, rules.value, now, dealId))) return err(OVER_DAILY_CAP);
      return ok(await view(tx, loaded, "buyer"));
    }),
  );
}
