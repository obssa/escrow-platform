import {
  type Agreement,
  type AgreementError,
  accept,
  acceptanceDeadline,
  checkDealLimits,
  checkPlatformCap,
  confirmPoint,
  type DealState,
  dealMachine,
  err,
  fromJson,
  fundingDeadline,
  holdingMachine,
  isAgreed,
  KEY_POINTS,
  type KeyPoint,
  type Level,
  type LimitReason,
  type Mode,
  type Money,
  missingPoints,
  money,
  ok,
  propose,
  type Quote,
  type QuoteError,
  quote,
  type Result,
  type RuleSet,
  type RuleSetError,
  requestChange,
  ruleSetAt,
  ruleSetVersion,
  type Side,
  toStorable,
  transition,
  unwrap,
} from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { isOrgRole, type OrgPermission, orgMay } from "../organisations/roles.js";
import { actingKey } from "../platform/acting-key.js";
import { type Pool, transactAsPerson, transactFor } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, type Json } from "../platform/idempotency.js";
import { payeeHeldUntil } from "./payee-hold.js";
import { canonicalTerms, fingerprint, price as priceOf, type Terms, type TermsCheck, termsChecks } from "./terms.js";

/**
 * The agreement step of a deal. See docs/08-agreement-and-terms.md.
 *
 * One side proposes structured terms. The other side confirms six key points one by one and
 * only then can accept. Either side can ask for a change, which makes a new version that both
 * must accept again. Only when both have accepted the same version does the deal become AGREED
 * and get a holding the buyer can pay into.
 *
 * Every function here is one transaction, safe to repeat with the same idempotency key, and
 * takes the deal's row lock so two actions on one deal never interleave.
 */

/**
 * Looks up people. The real one arrives with sign-in and identity checks. It is asked inside transactions, which the
 * server ends after 30 seconds idle (platform/db.ts): a remote one must answer well within that, or be asked first.
 */
export interface PartyDirectory {
  /** The person's verification level, or null when there is no such person. */
  levelOf(userId: string): Promise<Level | null>;
}

export interface Context {
  readonly pool: Pool;
  /** Every rule set version. A new deal takes the newest one in force; an existing deal keeps its own. */
  readonly ruleSets: readonly RuleSet[];
  readonly mode: Mode;
  readonly now: () => number;
  readonly parties: PartyDirectory;
}

/** The signed-in person making the request. */
export interface Actor {
  readonly userId: string;
  /**
   * The organisation the person acts for, and what the request needs of their role in it (ADR 0006, section 1). The
   * organisation is then the party: the person is who acted for it.
   */
  readonly organisation?: { readonly id: string; readonly permission: OrgPermission };
  /** The session they signed in with, when they did so for real (not by the test-mode header). */
  readonly session?: { readonly sessionId: string; readonly provenAt: number };
  /** True when named by the test-mode header, which exists only in test mode. */
  readonly test?: true;
  /**
   * The organisation's API key the request came with (ADR 0007, section 1): then `userId` is the key's maker, whose role
   * still decides, and the organisation is the key's own.
   */
  readonly apiKey?: { readonly id: string; readonly organisationId: string };
}

/** Who the actor is in a deal: the organisation they act for, or themselves. */
export const partyOf = (actor: Actor): string => actor.organisation?.id ?? actor.userId;

/** Whose idempotency keys these are: the person's own, apart from the ones they use for each organisation. */
export const scopeOf = (actor: Actor): string =>
  `${actor.organisation === undefined ? actor.userId : `${actor.userId}@${actor.organisation.id}`}${actor.apiKey === undefined ? "" : `#${actor.apiKey.id}`}`;

/**
 * Runs a party's action in one transaction. For an organisation, the transaction acts for it (row-level security shows
 * only its deals) and first checks, inside it, that the person still has a role that allows this: a member removed or
 * moved a moment ago is refused, replays included.
 */
export function transactAs<T, E>(
  pool: Pool,
  actor: Actor,
  work: (tx: Queryable) => Promise<Result<T, E>>,
): Promise<Result<T, E | { readonly code: "FORBIDDEN" }>> {
  const organisation = actor.organisation;
  // A person's own: row-level security shows only their deals (security audit S5, migration 0080).
  if (organisation === undefined) return transactAsPerson(pool, actor.userId, work);
  return transactFor(pool, organisation.id, async (tx): Promise<Result<T, E | { readonly code: "FORBIDDEN" }>> => {
    // FOR SHARE: a removal or change of role waits until this action commits, so it takes effect on the next one.
    const found = await tx.query("SELECT role FROM app.organisation_members WHERE organisation_id = $1 AND member_id = $2 AND removed_at IS NULL FOR SHARE", [
      organisation.id,
      actor.userId,
    ]);
    const role = (found.rows[0] as { role: string } | undefined)?.role;
    if (!isOrgRole(role) || !orgMay(role, organisation.permission)) return err({ code: "FORBIDDEN" });
    if (!(await actingKey(tx, actor.apiKey))) return err({ code: "FORBIDDEN" });
    return work(tx);
  });
}

export type DealError =
  | IdempotencyError
  | { readonly code: "NOT_FOUND" }
  | { readonly code: "UNKNOWN_PARTY"; readonly side: Side }
  | { readonly code: "SAME_PARTY" }
  /** The person no longer has the role in the organisation that this asks for. */
  | { readonly code: "FORBIDDEN" }
  /** A person names an organisation as the other side; buyers reach an organisation through its payment links. */
  | { readonly code: "COUNTERPARTY_IS_ORGANISATION" }
  /** An organisation sells; it does not buy yet (ADR 0006, section 5). */
  | { readonly code: "ORGANISATION_SELLS_ONLY" }
  | { readonly code: "INVALID_TERMS"; readonly problems: readonly string[]; readonly checks: readonly Omit<TermsCheck, "text">[] }
  | { readonly code: "RULES_UNAVAILABLE"; readonly reason: RuleSetError["code"] }
  | { readonly code: "OVER_LIMITS"; readonly reasons: readonly LimitReason[] }
  | { readonly code: "QUOTE_REFUSED"; readonly reason: QuoteError["code"] }
  | { readonly code: "WRONG_STATE"; readonly state: DealState }
  | { readonly code: "ACCEPTANCE_WINDOW_CLOSED" }
  /** The time to pay has passed: the deal is to expire, and cannot be brought back by changing its terms. */
  | { readonly code: "FUNDING_WINDOW_CLOSED" }
  | { readonly code: "UNKNOWN_KEY_POINT" }
  /** The terms changed after the person read them. They must read the new version first. */
  | { readonly code: "TERMS_CHANGED"; readonly version: number }
  /** A deal made from a payment link keeps the link's terms, which its organisation fixed (review of #122). */
  | { readonly code: "LINK_TERMS_FIXED" }
  | AgreementError;

/** An amount as it travels in JSON: whole santim as a string. */
export type MoneyView = { readonly amount: string; readonly currency: string };

export type QuoteView = {
  readonly price: MoneyView;
  readonly fee: MoneyView;
  readonly vat: MoneyView;
  readonly buyerPays: MoneyView;
  readonly sellerReceives: MoneyView;
};

export type SideView = { readonly confirmed: readonly KeyPoint[]; readonly accepted: boolean };

/** What a party sees of a deal. Amounts are strings of santim. */
export type DealView = {
  readonly id: string;
  readonly mode: Mode;
  readonly state: DealState;
  readonly yourSide: Side;
  readonly buyerId: string;
  readonly sellerId: string;
  readonly ruleSetVersion: number;
  readonly terms: { readonly version: number; readonly fingerprint: string; readonly document: Json; readonly quote: QuoteView };
  readonly agreement: {
    readonly buyer: SideView;
    readonly seller: SideView;
    /** Key points you still have to confirm before you can accept. */
    readonly yourMissingPoints: readonly KeyPoint[];
    readonly agreed: boolean;
  };
  readonly acceptanceDeadline: number;
  readonly fundingDeadline: number | null;
  /** When the buyer's checking time ends. Null until the seller has delivered. */
  readonly inspectionEndsAt: number | null;
  readonly holding: { readonly id: string; readonly state: string; readonly amount: MoneyView } | null;
  /** One side's open request to cancel a paid deal, waiting for the other side. Only while the deal is active. */
  readonly cancelRequest: { readonly id: string; readonly askedBy: Side; readonly askedAt: number } | null;
  /**
   * Money going back to the buyer for this deal (a cancel by agreement, or a payment made after the deal could no longer
   * use it), in total, and whether all of it has been returned. Null when there is none.
   */
  readonly moneyBack: { readonly amount: MoneyView; readonly returned: boolean } | null;
  /**
   * For the seller only: their payout for this deal, if the money was released. `notBefore` is when it may go at the
   * earliest; `newDeviceUntil`, when read with getDeal, is until when nothing goes out because a device was trusted or a
   * passkey added on their account lately (docs/04, threat 3). Null for the buyer, and before any release.
   */
  readonly payout: {
    readonly state: string;
    readonly amount: MoneyView;
    readonly notBefore: number;
    readonly newDeviceUntil: number | null;
    /** A person must act before it goes further (stopped, held, or nothing to decide by). Never which reason: that is for staff. */
    readonly withStaff: boolean;
    /** Every payout is paused for now. */
    readonly paused: boolean;
  } | null;
  /** The deal's latest dispute, if it has one: what it is about, under which version of the terms, and in whose words. */
  readonly dispute: {
    readonly id: string;
    readonly state: string;
    readonly openedBy: Side;
    readonly reason: string;
    readonly termsVersion: number;
    readonly about: { readonly point: number } | { readonly term: string };
    readonly statement: string;
    readonly negotiationEndsAt: number;
    /** The offer waiting for an answer, if any. */
    readonly offer: { readonly id: string; readonly kind: string; readonly madeBy: Side; readonly madeAt: number } | null;
    /** A case handler's decision, if one was made: what, on what, why, and until when it may be appealed. */
    readonly decision: {
      readonly outcome: string;
      readonly about: { readonly point: number } | { readonly term: string };
      readonly reason: string;
      readonly note: string;
      readonly appealUntil: number;
    } | null;
    /** An appeal against it, and the final decision once made. */
    readonly appeal: {
      readonly by: Side;
      readonly at: number;
      readonly statement: string;
      /** The final decision, once made by another case handler. The first decision above stays as it was. */
      readonly final: {
        readonly outcome: string;
        readonly about: { readonly point: number } | { readonly term: string };
        readonly reason: string;
        readonly note: string;
      } | null;
    } | null;
  } | null;
};

/* ---- Time: limits count by the day and month in Addis Ababa (UTC+3, no daylight saving) ---- */

const ADDIS_OFFSET_MS = 3 * 3_600_000;
const DAY_MS = 86_400_000;

export function dayStart(now: number): number {
  const local = now + ADDIS_OFFSET_MS;
  return local - (local % DAY_MS) - ADDIS_OFFSET_MS;
}

export function monthStart(now: number): number {
  const local = new Date(now + ADDIS_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - ADDIS_OFFSET_MS;
}

/* ---- Rows ---- */

export const TS = (n: number): string => `to_timestamp($${n}::double precision / 1000)`;
export const MS = (column: string): string => `(extract(epoch FROM ${column}) * 1000)::bigint::text`;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DealRow {
  readonly id: string;
  readonly mode: Mode;
  readonly state: DealState;
  readonly buyer_id: string;
  readonly seller_id: string;
  readonly rule_set_version: number;
  readonly terms_version: number;
  readonly agreement: Agreement;
  readonly acceptance_deadline: string;
  readonly funding_deadline: string | null;
  readonly inspection_ends_at: string | null;
  readonly category: string;
  /** The payment link the deal was made from, if any: its terms are the link's. */
  readonly payment_link_id: string | null;
}

export async function loadDeal(tx: Queryable, ctx: Context, dealId: string, lock: boolean): Promise<DealRow | null> {
  if (!UUID.test(dealId)) return null;
  const result = await tx.query(
    `SELECT id, mode, state, buyer_id, seller_id, rule_set_version, terms_version, agreement,
            ${MS("acceptance_deadline")} AS acceptance_deadline, ${MS("funding_deadline")} AS funding_deadline,
            ${MS("inspection_ends_at")} AS inspection_ends_at, category, payment_link_id
     FROM app.deals WHERE id = $1 AND mode = $2 ${lock ? "FOR UPDATE" : ""}`,
    [dealId, ctx.mode],
  );
  return (result.rows[0] as DealRow | undefined) ?? null;
}

const sideOf = (deal: DealRow, actor: Actor): Side | null => {
  const party = partyOf(actor);
  return party === deal.buyer_id ? "buyer" : party === deal.seller_id ? "seller" : null;
};

export async function view(tx: Queryable, deal: DealRow, yourSide: Side): Promise<DealView> {
  const terms = await tx.query("SELECT version, fingerprint, document, quote FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [
    deal.id,
    deal.terms_version,
  ]);
  const current = terms.rows[0] as { version: number; fingerprint: string; document: Json; quote: QuoteView };
  const holdings = await tx.query(
    "SELECT id, state, amount::text AS amount, currency FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id DESC LIMIT 1",
    [deal.id],
  );
  const holding = holdings.rows[0] as { id: string; state: string; amount: string; currency: string } | undefined;
  const asked = await tx.query(`SELECT id, asked_by, ${MS("created_at")} AS asked_at FROM app.cancel_requests WHERE deal_id = $1 AND state = 'OPEN'`, [
    deal.id,
  ]);
  const request = deal.state === "ACTIVE" ? (asked.rows[0] as { id: string; asked_by: Side; asked_at: string } | undefined) : undefined;
  const disputes = await tx.query(
    `SELECT id, state, opened_by, reason, terms_version, point_index, term, statement, ${MS("negotiation_ends_at")} AS ends,
            outcome, deciding_point, deciding_term, decision_reason, decision_note, ${MS("appeal_until")} AS appeal_until
       FROM app.disputes WHERE deal_id = $1 ORDER BY id DESC LIMIT 1`,
    [deal.id],
  );
  const dispute = disputes.rows[0] as
    | {
        id: string;
        state: string;
        opened_by: Side;
        reason: string;
        terms_version: number;
        point_index: number | null;
        outcome: string | null;
        deciding_point: number | null;
        deciding_term: string | null;
        decision_reason: string | null;
        decision_note: string | null;
        appeal_until: string | null;
        term: string | null;
        statement: string;
        ends: string;
      }
    | undefined;
  const back = await tx.query(
    "SELECT coalesce(sum(amount), 0)::text AS amount, count(*)::int AS refunds, bool_and(state = 'CONFIRMED') AS returned FROM app.refunds WHERE deal_id = $1",
    [deal.id],
  );
  const moneyBack = back.rows[0] as { amount: string; refunds: number; returned: boolean | null };
  // The seller's own payout: what they are owed is theirs to see; the buyer is told only that the money was released.
  const payouts =
    yourSide === "seller"
      ? await tx.query(
          `SELECT p.state, p.amount::text AS amount, ${MS("p.not_before")} AS not_before, (p.state <> 'CONFIRMED' AND (p.attention IS NOT NULL OR p.hold IS NOT NULL)) AS with_staff,
                  (p.state IN ('QUEUED', 'APPROVED') AND (SELECT is_on FROM app.switches WHERE name = 'payouts_paused')) AS paused
             FROM app.payouts p WHERE p.deal_id = $1 ORDER BY p.id DESC LIMIT 1`,
          [deal.id],
        )
      : { rows: [] };
  const payout = payouts.rows[0] as { state: string; amount: string; not_before: string; with_staff: boolean; paused: boolean } | undefined;
  const offers =
    dispute === undefined
      ? { rows: [] }
      : await tx.query(`SELECT id, kind, made_by, ${MS("created_at")} AS made_at FROM app.dispute_offers WHERE dispute_id = $1 AND state = 'OPEN'`, [
          dispute.id,
        ]);
  const appeals =
    dispute === undefined
      ? { rows: [] }
      : await tx.query(
          `SELECT appealed_by, ${MS("created_at")} AS at, statement, final_outcome, final_point, final_term, final_reason, final_note FROM app.dispute_appeals WHERE dispute_id = $1`,
          [dispute.id],
        );
  const appeal = appeals.rows[0] as
    | {
        appealed_by: Side;
        at: string;
        statement: string;
        final_outcome: string | null;
        final_point: number | null;
        final_term: string | null;
        final_reason: string | null;
        final_note: string | null;
      }
    | undefined;
  const offer = offers.rows[0] as { id: string; kind: string; made_by: Side; made_at: string } | undefined;
  const side = (record: Agreement["buyer"]): SideView => ({ confirmed: record.confirmed, accepted: record.acceptedVersion === deal.agreement.version });

  return {
    id: deal.id,
    mode: deal.mode,
    state: deal.state,
    yourSide,
    buyerId: deal.buyer_id,
    sellerId: deal.seller_id,
    ruleSetVersion: deal.rule_set_version,
    terms: { version: current.version, fingerprint: current.fingerprint, document: current.document, quote: current.quote },
    agreement: {
      buyer: side(deal.agreement.buyer),
      seller: side(deal.agreement.seller),
      yourMissingPoints: missingPoints(deal.agreement, yourSide),
      agreed: isAgreed(deal.agreement),
    },
    acceptanceDeadline: Number(deal.acceptance_deadline),
    fundingDeadline: deal.funding_deadline === null ? null : Number(deal.funding_deadline),
    inspectionEndsAt: deal.inspection_ends_at === null ? null : Number(deal.inspection_ends_at),
    holding: holding === undefined ? null : { id: holding.id, state: holding.state, amount: { amount: holding.amount, currency: holding.currency } },
    cancelRequest: request === undefined ? null : { id: request.id, askedBy: request.asked_by, askedAt: Number(request.asked_at) },
    moneyBack: moneyBack.refunds === 0 ? null : { amount: { amount: moneyBack.amount, currency: "ETB" }, returned: moneyBack.returned === true },
    payout:
      payout === undefined
        ? null
        : {
            state: payout.state,
            amount: { amount: payout.amount, currency: "ETB" },
            notBefore: Number(payout.not_before),
            newDeviceUntil: null,
            withStaff: payout.with_staff,
            paused: payout.paused,
          },
    dispute:
      dispute === undefined
        ? null
        : {
            id: dispute.id,
            state: dispute.state,
            openedBy: dispute.opened_by,
            reason: dispute.reason,
            termsVersion: dispute.terms_version,
            about: dispute.point_index === null ? { term: dispute.term as string } : { point: dispute.point_index },
            statement: dispute.statement,
            negotiationEndsAt: Number(dispute.ends),
            offer: offer === undefined ? null : { id: offer.id, kind: offer.kind, madeBy: offer.made_by, madeAt: Number(offer.made_at) },
            decision:
              dispute.outcome === null
                ? null
                : {
                    outcome: dispute.outcome,
                    about: dispute.deciding_point === null ? { term: dispute.deciding_term as string } : { point: dispute.deciding_point },
                    reason: dispute.decision_reason as string,
                    note: dispute.decision_note as string,
                    appealUntil: Number(dispute.appeal_until),
                  },
            appeal:
              appeal === undefined
                ? null
                : {
                    by: appeal.appealed_by,
                    at: Number(appeal.at),
                    statement: appeal.statement,
                    final:
                      appeal.final_outcome === null
                        ? null
                        : {
                            outcome: appeal.final_outcome,
                            about: appeal.final_point === null ? { term: appeal.final_term as string } : { point: appeal.final_point },
                            reason: appeal.final_reason as string,
                            note: appeal.final_note as string,
                          },
                  },
          },
  };
}

/* ---- Records of what happened ---- */

export async function recordEvidence(
  tx: Queryable,
  ctx: Context,
  deal: { readonly id: string; readonly agreement: Agreement },
  side: Side,
  actor: Actor,
  action: "proposed" | "confirmed_point" | "accepted" | "accepted_link",
  point: KeyPoint | null,
  /** For a link's acceptance: when the version was made, and the fingerprint of the link's terms then accepted. */
  accepted?: { readonly at: number; readonly fingerprint: string },
): Promise<void> {
  const level = (await ctx.parties.levelOf(actor.userId)) ?? "L0";
  await tx.query(
    `INSERT INTO app.agreement_evidence (deal_id, version, fingerprint, side, user_id, level, action, point, at, organisation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${TS(9)}, $10)`,
    [
      deal.id,
      deal.agreement.version,
      accepted?.fingerprint ?? deal.agreement.fingerprint,
      side,
      actor.userId,
      level,
      action,
      point,
      accepted?.at ?? ctx.now(),
      actor.organisation?.id ?? null,
    ],
  );
}

export async function recordEvent(
  tx: Queryable,
  ctx: Context,
  dealId: string,
  event: string,
  from: DealState,
  to: DealState,
  actor: Side | "system" | "operator",
  actorId: string,
): Promise<void> {
  await tx.query(`INSERT INTO app.deal_events (deal_id, event, from_state, to_state, actor, actor_id, at) VALUES ($1, $2, $3, $4, $5, $6, ${TS(7)})`, [
    dealId,
    event,
    from,
    to,
    actor,
    actorId,
    ctx.now(),
  ]);
}

/* ---- Limits and the money breakdown, shared by proposing and changing ---- */

async function used(tx: Queryable, ctx: Context, since: number, userId: string | null, exceptDealId: string | null): Promise<Money> {
  // Limits count the money each agreed deal holds: what the buyer pays in, in the current version of its terms, on the
  // day both sides agreed to it. A proposal counts for nothing until it is accepted (security audit, S2; 0077). Every
  // deal on the platform counts, whatever the transaction acts for: the function sees them all and returns only the sum.
  const result = await tx.query(`SELECT app.held_since($1, ${TS(2)}, $3, $4)::text AS total`, [ctx.mode, since, userId, exceptDealId]);
  return unwrap(money(BigInt((result.rows[0] as { total: string }).total)));
}

/**
 * The platform-wide daily cap, checked exactly as the last step before the transaction commits.
 *
 * Every deal agreed on the platform (an acceptance by both sides, a purchase through a link) passes through this one
 * lock, so it is taken as late as possible and held only for one count and the commit. The count includes this
 * transaction's own deal, which counts on the day it was agreed (`now`, the instant the whole transaction uses), even
 * when the clock passes midnight while it waits for the lock. A pass is kept as a decision record; a refusal rolls the
 * whole transaction back, so nothing of it remains.
 * (The first load run found this lock held for the whole transaction made everyone wait in one queue.)
 * The earlier check in `assess` still refuses a deal that is clearly over the cap without waiting here.
 */
export async function withinPlatformCap(tx: Queryable, ctx: Context, rules: RuleSet, now: number, dealId: string): Promise<boolean> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`limits:platform:${ctx.mode}`]);
  const decision = checkPlatformCap(rules, { todayWithThisDeal: await used(tx, ctx, dayStart(now), null, null) });
  if (decision.outcome !== "allow") return false;
  await recordDecision(tx, dealId, decision, now);
  return true;
}

export async function recordDecision(
  tx: Queryable,
  dealId: string,
  decision: { readonly kind: string; readonly ruleSetVersion: number; readonly outcome: string },
  at: number,
): Promise<void> {
  await tx.query(`INSERT INTO app.decisions (deal_id, kind, rule_set_version, outcome, record, at) VALUES ($1, $2, $3, $4, $5::jsonb, ${TS(6)})`, [
    dealId,
    decision.kind,
    decision.ruleSetVersion,
    decision.outcome,
    JSON.stringify(toStorable(decision)),
    at,
  ]);
}

export const OVER_DAILY_CAP: DealError = { code: "OVER_LIMITS", reasons: [{ code: "OVER_LAUNCH_CAP_DAY" }] };

export interface Assessed {
  readonly quote: Quote;
  readonly decision: ReturnType<typeof checkDealLimits>;
  readonly price: Money;
}

/**
 * Checks the terms, the limits of both sides and of the platform, and works out the money breakdown. When terms are
 * written this is an early answer only: a proposal counts for nothing, and the check that holds is made again, exactly,
 * when both sides agree (acceptTerms, S2).
 */
export async function assess(
  tx: Queryable,
  ctx: Context,
  rules: RuleSet,
  terms: Terms,
  buyerId: string,
  sellerId: string,
  exceptDealId: string | null,
  now: number,
): Promise<Result<Assessed, DealError>> {
  const found = termsChecks(terms, rules, now);
  // The English for clients that show it as it is; the codes for clients that word it themselves, in any language.
  if (found.length > 0) return err({ code: "INVALID_TERMS", problems: found.map((c) => c.text), checks: found.map(({ text: _text, ...check }) => check) });
  const price = unwrap(priceOf(terms));

  // The breakdown first: limits count the money the deal will hold, which includes the fee when the buyer pays it.
  const quoted = quote(rules, price, terms.feePayer);
  if (!quoted.ok) return err({ code: "QUOTE_REFUSED", reason: quoted.error.code });
  const decision = await withinLimits(tx, ctx, rules, { held: quoted.value.buyerPays, category: terms.category, buyerId, sellerId, exceptDealId, now });
  if (!decision.ok) return decision;
  return ok({ quote: quoted.value, decision: decision.value, price });
}

/**
 * Both sides' limits and the platform's, for a deal that would hold `held`. Checked when terms are written, and again,
 * exactly, when they are agreed: only agreed deals count (S2), so the check at acceptance is the one that holds.
 * Takes locks so that two deals agreed at the same moment cannot both slip under one person's limit.
 */
async function withinLimits(
  tx: Queryable,
  ctx: Context,
  rules: RuleSet,
  deal: {
    readonly held: Money;
    readonly category: Terms["category"];
    readonly buyerId: string;
    readonly sellerId: string;
    readonly exceptDealId: string | null;
    readonly now: number;
  },
): Promise<Result<ReturnType<typeof checkDealLimits>, DealError>> {
  const { buyerId, sellerId, exceptDealId, now } = deal;
  const buyerLevel = await ctx.parties.levelOf(buyerId);
  if (buyerLevel === null) return err({ code: "UNKNOWN_PARTY", side: "buyer" });
  const sellerLevel = await ctx.parties.levelOf(sellerId);
  if (sellerLevel === null) return err({ code: "UNKNOWN_PARTY", side: "seller" });

  // Each person's limits are exact: their deals are counted under a lock on that person. Always in the same
  // order, so two transactions can never wait on each other. The platform-wide cap is checked separately, at
  // the very end of the transaction (withinPlatformCap), so its lock is held only for a moment.
  for (const key of [buyerId, sellerId].sort().map((id) => `limits:party:${id}`)) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  }

  const today = dayStart(now);
  const month = monthStart(now);
  const decision = checkDealLimits(rules, {
    held: deal.held,
    category: deal.category,
    buyer: { level: buyerLevel, today: await used(tx, ctx, today, buyerId, exceptDealId), thisMonth: await used(tx, ctx, month, buyerId, exceptDealId) },
    seller: { level: sellerLevel, today: await used(tx, ctx, today, sellerId, exceptDealId), thisMonth: await used(tx, ctx, month, sellerId, exceptDealId) },
    platformToday: await used(tx, ctx, today, null, exceptDealId),
  });
  if (decision.outcome !== "allow") return err({ code: "OVER_LIMITS", reasons: decision.reasons });
  return ok(decision);
}

export const quoteView = (q: Quote): QuoteView =>
  toStorable({ price: q.price, fee: q.fee, vat: q.vat, buyerPays: q.buyerPays, sellerReceives: q.sellerReceives }) as QuoteView;

export async function storeVersion(
  tx: Queryable,
  dealId: string,
  agreement: Agreement,
  terms: Terms,
  assessed: Assessed,
  side: Side,
  reason: string,
  now: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO app.deal_terms (deal_id, version, fingerprint, document, quote, proposed_by, reason, created_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, ${TS(8)})`,
    [dealId, agreement.version, agreement.fingerprint, JSON.stringify(canonicalTerms(terms)), JSON.stringify(quoteView(assessed.quote)), side, reason, now],
  );
  await recordDecision(tx, dealId, assessed.decision, now);
}

/* ---- The four actions ---- */

/** One side writes the terms and sends them to the other. The writer's own acceptance is recorded at once. */
export function proposeDeal(
  ctx: Context,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly side: Side; readonly counterpartyId: string; readonly terms: Terms },
): Promise<Result<Answer<DealView>, DealError>> {
  const id = {
    scope: `${scopeOf(actor)} deals.propose`,
    key: input.idempotencyKey,
    request: { side: input.side, counterpartyId: input.counterpartyId, terms: canonicalTerms(input.terms) },
  };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, DealError>> => {
      const party = partyOf(actor);
      if (input.counterpartyId === party || input.counterpartyId === actor.userId) return err({ code: "SAME_PARTY" });
      if (actor.organisation !== undefined && input.side !== "seller") return err({ code: "ORGANISATION_SELLS_ONLY" });
      if (await isOrganisation(tx, ctx, input.counterpartyId)) return err({ code: "COUNTERPARTY_IS_ORGANISATION" });
      // An organisation never deals with its own members: that would be one side on both.
      if (actor.organisation !== undefined && (await isMember(tx, actor.organisation.id, input.counterpartyId))) return err({ code: "SAME_PARTY" });
      const [buyerId, sellerId] = input.side === "buyer" ? [party, input.counterpartyId] : [input.counterpartyId, party];
      const now = ctx.now();

      const rules = ruleSetAt(ctx.ruleSets, now, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE", reason: rules.error.code });
      const assessed = await assess(tx, ctx, rules.value, input.terms, buyerId, sellerId, null, now);
      if (!assessed.ok) return assessed;

      const agreement = unwrap(propose(input.side, fingerprint(input.terms)));
      const state = unwrap(transition(dealMachine, "DRAFT", "send", input.side));
      const inserted = await tx.query(
        `INSERT INTO app.deals (mode, state, buyer_id, seller_id, category, price, currency, rule_set_version, terms_version, terms_fingerprint, agreement, acceptance_deadline, created_at, updated_at, terms_set_at, organisation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, ${TS(12)}, ${TS(13)}, ${TS(13)}, ${TS(13)}, $14) RETURNING id`,
        [
          ctx.mode,
          state,
          buyerId,
          sellerId,
          input.terms.category,
          assessed.value.price.amount.toString(),
          assessed.value.price.currency,
          rules.value.version,
          agreement.version,
          agreement.fingerprint,
          JSON.stringify(agreement),
          acceptanceDeadline(rules.value, now),
          now,
          actor.organisation?.id ?? null,
        ],
      );
      const dealId = (inserted.rows[0] as { id: string }).id;

      await storeVersion(tx, dealId, agreement, input.terms, assessed.value, input.side, "", now);
      await recordEvidence(tx, ctx, { id: dealId, agreement }, input.side, actor, "proposed", null);
      await recordEvent(tx, ctx, dealId, "send", "DRAFT", state, input.side, actor.userId);
      // Not counted yet, so no platform cap here: it is checked, exactly, when the other side accepts (S2).
      return ok(await view(tx, unwrap(await mustLoad(tx, ctx, dealId)), input.side));
    }),
  );
}

async function isOrganisation(tx: Queryable, ctx: Context, party: string): Promise<boolean> {
  return ((await tx.query("SELECT app.is_organisation($1, $2) AS yes", [party, ctx.mode])).rows[0] as { yes: boolean }).yes;
}

export async function isMember(tx: Queryable, organisationId: string, party: string): Promise<boolean> {
  const found = await tx.query("SELECT 1 FROM app.organisation_members WHERE organisation_id = $1 AND member_id = $2 AND removed_at IS NULL", [
    organisationId,
    party,
  ]);
  return found.rows.length > 0;
}

export async function mustLoad(tx: Queryable, ctx: Context, dealId: string): Promise<Result<DealRow, DealError>> {
  const deal = await loadDeal(tx, ctx, dealId, true);
  return deal === null ? err({ code: "NOT_FOUND" }) : ok(deal);
}

/** Loads and locks a deal for one of its two parties. Anyone else is told it does not exist. */
export async function asParty(
  tx: Queryable,
  ctx: Context,
  actor: Actor,
  dealId: string,
): Promise<Result<{ readonly deal: DealRow; readonly side: Side }, DealError>> {
  const loaded = await mustLoad(tx, ctx, dealId);
  if (!loaded.ok) return loaded;
  const side = sideOf(loaded.value, actor);
  if (side === null) return err({ code: "NOT_FOUND" });
  // Someone who joined an organisation after buying from it never acts for it in that deal: one person on both sides
  // (review of #117).
  const other = side === "buyer" ? loaded.value.seller_id : loaded.value.buyer_id;
  if (actor.organisation !== undefined && other === actor.userId) return err({ code: "SAME_PARTY" });
  return ok({ deal: loaded.value, side });
}

async function saveAgreement(tx: Queryable, ctx: Context, deal: DealRow, agreement: Agreement): Promise<DealRow> {
  await tx.query(`UPDATE app.deals SET agreement = $2::jsonb, updated_at = ${TS(3)} WHERE id = $1`, [deal.id, JSON.stringify(agreement), ctx.now()]);
  return { ...deal, agreement };
}

/** One side confirms that it has read and understood one key point of the current version. */
export function confirmKeyPoint(
  ctx: Context,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly point: string; readonly version: number },
): Promise<Result<Answer<DealView>, DealError>> {
  const id = {
    scope: `${scopeOf(actor)} deals.confirm_point`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, point: input.point, version: input.version },
  };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, DealError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return found;
      const { deal, side } = found.value;
      if (deal.state !== "PROPOSED") return err({ code: "WRONG_STATE", state: deal.state });
      if (input.version !== deal.terms_version) return err({ code: "TERMS_CHANGED", version: deal.terms_version });
      const point = KEY_POINTS.find((p) => p === input.point);
      if (point === undefined) return err({ code: "UNKNOWN_KEY_POINT" });

      const already = deal.agreement[side].confirmed.includes(point);
      const confirmed = confirmPoint(deal.agreement, side, point);
      if (!confirmed.ok) return confirmed;
      const saved = await saveAgreement(tx, ctx, deal, confirmed.value);
      if (!already) await recordEvidence(tx, ctx, saved, side, actor, "confirmed_point", point);
      return ok(await view(tx, saved, side));
    }),
  );
}

/**
 * One side accepts the current version. Refused until that side has confirmed every key point.
 * When both sides have accepted the same version, the deal becomes AGREED and gets its holding.
 */
export function acceptTerms(
  ctx: Context,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly version: number },
): Promise<Result<Answer<DealView>, DealError>> {
  const id = { scope: `${scopeOf(actor)} deals.accept`, key: input.idempotencyKey, request: { dealId: input.dealId, version: input.version } };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, DealError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return found;
      const { deal, side } = found.value;
      const now = ctx.now();
      if (deal.state !== "PROPOSED") return err({ code: "WRONG_STATE", state: deal.state });
      if (now > Number(deal.acceptance_deadline)) return err({ code: "ACCEPTANCE_WINDOW_CLOSED" });
      if (input.version !== deal.terms_version) return err({ code: "TERMS_CHANGED", version: deal.terms_version });

      const accepted = accept(deal.agreement, side);
      if (!accepted.ok) return accepted;
      let saved = await saveAgreement(tx, ctx, deal, accepted.value);
      await recordEvidence(tx, ctx, saved, side, actor, "accepted", null);

      if (isAgreed(saved.agreement)) {
        const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
        if (!rules.ok) return err({ code: "RULES_UNAVAILABLE", reason: rules.error.code });
        // The limits and the cap bind as they stand today as well as under the deal's own rule set: a proposal made
        // under an older one, with higher limits, is held to both, so a lowered limit binds from the day it starts
        // (review of #196). Everything else about the deal keeps its own version (docs/03, section 5.3).
        const today = ruleSetAt(ctx.ruleSets, now, ctx.mode);
        if (!today.ok) return err({ code: "RULES_UNAVAILABLE", reason: today.error.code });
        const binding = today.value.version === rules.value.version ? [rules.value] : [rules.value, today.value];
        // Only agreed deals count against limits (S2): this is the check that holds. Over a limit, the acceptance is
        // refused and nothing of it is kept; the proposal stays open, to be accepted once there is room or changed.
        const held = await heldBy(tx, deal.id, saved.agreement.version);
        for (const set of binding) {
          const limits = await withinLimits(tx, ctx, set, {
            held,
            category: deal.category as Terms["category"],
            buyerId: deal.buyer_id,
            sellerId: deal.seller_id,
            exceptDealId: deal.id,
            now,
          });
          if (!limits.ok) return limits;
          await recordDecision(tx, deal.id, limits.value, now);
        }
        const state = unwrap(transition(dealMachine, deal.state, "both_accepted", "system"));
        const deadline = fundingDeadline(rules.value, now);
        // From now it counts, on today's totals.
        await tx.query(`UPDATE app.deals SET state = $2, funding_deadline = ${TS(3)}, updated_at = ${TS(4)}, terms_set_at = ${TS(4)} WHERE id = $1`, [
          deal.id,
          state,
          deadline,
          now,
        ]);
        await recordEvent(tx, ctx, deal.id, "both_accepted", deal.state, state, "system", "");
        await openHolding(tx, ctx, saved);
        for (const set of binding) if (!(await withinPlatformCap(tx, ctx, set, now, deal.id))) return err(OVER_DAILY_CAP);
        saved = { ...saved, state, funding_deadline: String(deadline) };
      }
      return ok(await view(tx, saved, side));
    }),
  );
}

/** What the buyer pays in under one version of a deal's terms: the money it holds once agreed. */
async function heldBy(tx: Queryable, dealId: string, version: number): Promise<Money> {
  const terms = await tx.query("SELECT quote FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [dealId, version]);
  return unwrap(fromJson((terms.rows[0] as { quote: QuoteView }).quote.buyerPays));
}

/** Creates the holding the buyer pays into, with the amounts of the version both sides accepted. */
export async function openHolding(tx: Queryable, ctx: Context, deal: DealRow): Promise<void> {
  const terms = await tx.query("SELECT quote FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [deal.id, deal.agreement.version]);
  const q = (terms.rows[0] as { quote: QuoteView }).quote;
  const amount = (value: MoneyView): string => unwrap(fromJson(value)).amount.toString();
  await tx.query(
    `INSERT INTO app.holdings (deal_id, state, terms_version, currency, amount, seller_receives, fee, vat, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${TS(9)}, ${TS(9)})`,
    [
      deal.id,
      holdingMachine.initial,
      deal.agreement.version,
      q.buyerPays.currency,
      amount(q.buyerPays),
      amount(q.sellerReceives),
      amount(q.fee),
      amount(q.vat),
      ctx.now(),
    ],
  );
}

/**
 * One side asks for different terms. This makes a new version, voids the old one, and records the
 * asker's acceptance of the new one. The other side must confirm every key point again and accept.
 * Allowed only before any money has been paid.
 */
export function requestTermsChange(
  ctx: Context,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly terms: Terms; readonly reason: string },
): Promise<Result<Answer<DealView>, DealError>> {
  const id = {
    scope: `${scopeOf(actor)} deals.change_terms`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, terms: canonicalTerms(input.terms), reason: input.reason },
  };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<DealView, DealError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return found;
      const { deal, side } = found.value;
      const now = ctx.now();
      // The link's terms are the organisation's, the same for every buyer; a change would also take the deal back to
      // proposed, out of reach of the one-unpaid-deal rule (review of #122). Not suited: cancel before paying.
      if (deal.payment_link_id !== null) return err({ code: "LINK_TERMS_FIXED" });
      if (deal.state !== "PROPOSED" && deal.state !== "AGREED") return err({ code: "WRONG_STATE", state: deal.state });
      if (deal.state === "PROPOSED" && now > Number(deal.acceptance_deadline)) return err({ code: "ACCEPTANCE_WINDOW_CLOSED" });
      if (deal.state === "AGREED" && deal.funding_deadline !== null && now > Number(deal.funding_deadline)) return err({ code: "FUNDING_WINDOW_CLOSED" });
      if (input.reason.trim().length < 1 || input.reason.length > 500)
        return err({
          code: "INVALID_TERMS",
          problems: ["a reason of 1 to 500 characters is needed for a change"],
          checks: [{ code: "REASON_LENGTH", min: 1, max: 500 }],
        });

      const rules = ruleSetVersion(ctx.ruleSets, deal.rule_set_version, ctx.mode);
      if (!rules.ok) return err({ code: "RULES_UNAVAILABLE", reason: rules.error.code });
      const assessed = await assess(tx, ctx, rules.value, input.terms, deal.buyer_id, deal.seller_id, deal.id, now);
      if (!assessed.ok) return assessed;
      const changed = requestChange(deal.agreement, side, fingerprint(input.terms));
      if (!changed.ok) return changed;

      let state: DealState = deal.state;
      if (deal.state === "AGREED") {
        // Back to PROPOSED, and the unpaid holding of the old version is closed. A holding with money in it cannot be closed.
        const closed = await tx.query(
          "UPDATE app.holdings SET state = 'CLOSED', updated_at = $2::timestamptz WHERE deal_id = $1 AND state = 'UNFUNDED' RETURNING id",
          [deal.id, new Date(now).toISOString()],
        );
        const open = await tx.query(
          "SELECT 1 FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' UNION ALL SELECT 1 FROM app.payments WHERE deal_id = $1 AND state IN ('CREATED', 'PENDING')",
          [deal.id],
        );
        if (closed.rows.length !== 1 || open.rows.length > 0) return err({ code: "WRONG_STATE", state: deal.state });
        state = unwrap(transition(dealMachine, deal.state, "change_terms", side));
        await recordEvent(tx, ctx, deal.id, "change_terms", deal.state, state, side, actor.userId);
      }

      await tx.query(
        `UPDATE app.deals SET state = $2, category = $3, price = $4, terms_version = $5, terms_fingerprint = $6, agreement = $7::jsonb,
                acceptance_deadline = ${TS(8)}, funding_deadline = NULL, updated_at = ${TS(9)}, terms_set_at = ${TS(9)} WHERE id = $1`,
        [
          deal.id,
          state,
          input.terms.category,
          assessed.value.price.amount.toString(),
          changed.value.version,
          changed.value.fingerprint,
          JSON.stringify(changed.value),
          acceptanceDeadline(rules.value, now),
          now,
        ],
      );
      const saved: DealRow = {
        ...deal,
        state,
        agreement: changed.value,
        terms_version: changed.value.version,
        acceptance_deadline: String(acceptanceDeadline(rules.value, now)),
        funding_deadline: null,
      };
      await storeVersion(tx, deal.id, changed.value, input.terms, assessed.value, side, input.reason, now);
      await recordEvidence(tx, ctx, saved, side, actor, "proposed", null);
      // Changed terms are a proposal again, which counts for nothing until accepted; the cap is checked then (S2).
      return ok(await view(tx, saved, side));
    }),
  );
}

/* ---- Reading ---- */

/** A deal as one of its two parties sees it. */
export async function getDeal(ctx: Context, actor: Actor, dealId: string): Promise<Result<DealView, DealError>> {
  // For an organisation, read as it, so its membership is checked and only its deals are seen.
  const found = await transactAs(ctx.pool, actor, async (tx): Promise<Result<{ readonly deal: DealRow; readonly seen: DealView }, DealError>> => {
    const deal = await loadDeal(tx, ctx, dealId, false);
    const side = deal === null ? null : sideOf(deal, actor);
    if (deal === null || side === null) return err({ code: "NOT_FOUND" });
    return ok({ deal, seen: await view(tx, deal, side) });
  });
  if (!found.ok) return found;
  const { deal, seen } = found.value;
  // A payout not yet paid: whether, and until when, a new device on the seller's own account holds it. The page says a
  // payout already handed over is on its way, without promising a wait, but still warns them (reviews of #86 and #87).
  if (seen.payout === null || !["QUEUED", "APPROVED", "AWAITING_APPROVAL", "SUBMITTED"].includes(seen.payout.state)) return ok(seen);
  const held = await payeeHeldUntil(ctx, deal.seller_id);
  if (held.reason !== null) return ok({ ...seen, payout: { ...seen.payout, withStaff: true } });
  return ok({ ...seen, payout: { ...seen.payout, newDeviceUntil: held.until > ctx.now() ? held.until : null } });
}

export type AgreementRecord = {
  readonly dealId: string;
  readonly versions: readonly {
    readonly version: number;
    readonly fingerprint: string;
    readonly document: Json;
    readonly quote: QuoteView;
    readonly proposedBy: Side;
    readonly reason: string;
    readonly at: number;
  }[];
  readonly evidence: readonly {
    readonly version: number;
    readonly fingerprint: string;
    readonly side: Side;
    readonly userId: string;
    readonly level: Level;
    readonly action: string;
    readonly point: KeyPoint | null;
    readonly at: number;
  }[];
  readonly events: readonly { readonly event: string; readonly from: DealState; readonly to: DealState; readonly actor: string; readonly at: number }[];
  /**
   * For a deal made from a payment link: the link version the organisation accepted, by whom and when. Its fingerprint
   * is the one on the seller's `accepted_link` evidence, of the link's own terms (review of #122).
   */
  readonly link: { readonly linkId: string; readonly version: number; readonly fingerprint: string; readonly madeBy: string; readonly at: number } | null;
};

/**
 * The full record of how a deal was agreed, for staff handling a case: every version of the terms,
 * who confirmed which point and accepted which version, and every state change, oldest first.
 * The caller must already have checked that the staff member may see it.
 */
export async function getAgreementRecord(ctx: Context, dealId: string): Promise<Result<AgreementRecord, DealError>> {
  const deal = await loadDeal(ctx.pool, ctx, dealId, false);
  if (deal === null) return err({ code: "NOT_FOUND" });
  const versions = await ctx.pool.query(
    `SELECT version, fingerprint, document, quote, proposed_by AS "proposedBy", reason, ${MS("created_at")} AS at FROM app.deal_terms WHERE deal_id = $1 ORDER BY version`,
    [dealId],
  );
  const evidence = await ctx.pool.query(
    `SELECT version, fingerprint, side, user_id AS "userId", level, action, point, ${MS("at")} AS at FROM app.agreement_evidence WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const events = await ctx.pool.query(
    `SELECT event, from_state AS "from", to_state AS "to", actor, ${MS("at")} AS at FROM app.deal_events WHERE deal_id = $1 ORDER BY id`,
    [dealId],
  );
  const timed = <T>(rows: readonly unknown[]): T[] => rows.map((row) => ({ ...(row as object), at: Number((row as { at: string }).at) }) as T);
  // Link versions are the organisation's rows, kept apart by row-level security: read for staff across organisations.
  const link =
    deal.payment_link_id === null
      ? []
      : unwrap(
          await transactFor(ctx.pool, "*", async (tx) =>
            ok(
              (
                await tx.query(
                  `SELECT v.link_id AS "linkId", v.version, v.fingerprint, v.made_by AS "madeBy", ${MS("v.made_at")} AS at
                     FROM app.deals d JOIN app.payment_link_versions v ON v.link_id = d.payment_link_id AND v.version = d.payment_link_version
                    WHERE d.id = $1`,
                  [dealId],
                )
              ).rows,
            ),
          ),
        );
  return ok({
    dealId,
    versions: timed(versions.rows),
    evidence: timed(evidence.rows),
    events: timed(events.rows),
    link: timed<NonNullable<AgreementRecord["link"]>>(link)[0] ?? null,
  });
}
