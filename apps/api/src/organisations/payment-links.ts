import { randomInt } from "node:crypto";
import { err, fromJson, ok, quote, type Result, ruleSetAt } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { type Context, MS, type QuoteView, quoteView, TS, UUID } from "../deals/agreement-flow.js";
import { canonicalLinkTerms, type LinkTerms, linkFingerprint, linkTermsChecks, type TermsCheck } from "../deals/terms.js";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent, type Json, validIdempotencyKey } from "../platform/idempotency.js";
import { type Member, memberMay, memberScope, type OrgError } from "./org-flow.js";

/**
 * Payment links (R3 step 4; docs/adr/0006-organisations-and-payment-links.md, section 3).
 *
 * An owner or admin fixes terms once and shares the link. Making it, and each change of its terms, is the organisation's
 * acceptance of them: each version is kept with the member who made it and when (`app.payment_link_versions`). A change
 * makes a new version for deals made after it; a deal keeps the version it was made from. Disabling a link stops new
 * deals; deals already made carry on. Every read and write here acts for the organisation through `transactFor`; a
 * buyer, who is not a member, reads a link only through `app.payment_link_public`, by its code.
 */

export type LinkContext = Pick<Context, "pool" | "mode" | "now" | "ruleSets">;

/** The public code: ten characters a person can read aloud and type (no 0, 1, i, l or o). */
const CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const LINK_CODE = /^[2-9a-hjkmnp-z]{10}$/;
export const LINK_LIMITS = { maxDeals: 100_000 } as const;

/** Links and keys come fifty at a time, newest first; a page's `next` is where the following one starts. */
export const LINKS_PAGE = 50;
/** A page's place: the last row's time, in milliseconds, and its id. */
export const PAGE_CURSOR = /^(\d{1,15})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export type LinkPage = { readonly links: readonly LinkView[]; readonly next: string | null };

export type LinkError =
  | OrgError
  | { readonly code: "INVALID_TERMS"; readonly problems: readonly string[]; readonly checks: readonly Omit<TermsCheck, "text">[] }
  | { readonly code: "RULES_UNAVAILABLE" }
  | { readonly code: "QUOTE_REFUSED"; readonly reason: string }
  /** A disabled link stays as it was: its terms are not changed. */
  | { readonly code: "LINK_DISABLED" };

export type LinkView = {
  readonly id: string;
  readonly code: string;
  readonly version: number;
  readonly terms: Json;
  readonly fingerprint: string;
  readonly maxDeals: number | null;
  /** How many deals it ever made. */
  readonly dealsMade: number;
  /** Its places taken now: its deals still going (cancelled or expired ones give theirs back). */
  readonly placesTaken: number;
  readonly endsAt: number | null;
  readonly disabled: boolean;
  /** Today's rules would give the organisation less than it accepted: buyers are refused until someone confirms it again. */
  readonly paused: boolean;
  readonly createdAt: number;
};

/** What anyone with the link is shown, before signing in. */
export type PublicLinkView = {
  readonly code: string;
  readonly seller: { readonly name: string };
  readonly version: number;
  readonly terms: Json;
  readonly fingerprint: string;
  /** What the buyer pays and the seller receives under today's rules, for a deal made now. */
  readonly quote: QuoteView;
  readonly endsAt: number | null;
  /** Null when a deal can be made from it now. */
  /** Paused: today's rules would give the organisation less than it accepted, until someone in it confirms the link again. */
  readonly unavailable: "disabled" | "ended" | "sold_out" | "paused" | null;
};

function newCode(): string {
  let code = "";
  for (let i = 0; i < 10; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** The terms checked as a deal made now would be, and the money breakdown under today's rules. */
function checked(ctx: LinkContext, terms: LinkTerms): Result<QuoteView, LinkError> {
  const now = ctx.now();
  const rules = ruleSetAt(ctx.ruleSets, now, ctx.mode);
  if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
  const found = linkTermsChecks(terms, rules.value, now);
  if (found.length > 0) return err({ code: "INVALID_TERMS", problems: found.map((c) => c.text), checks: found.map(({ text: _text, ...check }) => check) });
  const price = fromJson(terms.price);
  if (!price.ok) return err({ code: "INVALID_TERMS", problems: ["price is not a valid amount"], checks: [{ code: "PRICE_INVALID" }] });
  const quoted = quote(rules.value, price.value, terms.feePayer);
  return quoted.ok ? ok(quoteView(quoted.value)) : err({ code: "QUOTE_REFUSED", reason: quoted.error.code });
}

const LINK_COLUMNS = `l.id, l.code, l.version, v.terms, v.fingerprint, v.seller_receives::text AS seller_receives, l.max_deals, l.deals_made,
  (SELECT count(*)::int FROM app.deals d WHERE d.payment_link_id = l.id AND d.state NOT IN ('CANCELLED', 'EXPIRED')) AS places_taken, ${MS("l.ends_at")} AS ends_at,
  l.disabled_at IS NOT NULL AS disabled, ${MS("l.created_at")} AS created_at`;

interface LinkRow {
  id: string;
  code: string;
  version: number;
  terms: Json;
  fingerprint: string;
  seller_receives: string | null;
  max_deals: number | null;
  deals_made: number;
  places_taken: number;
  ends_at: string | null;
  disabled: boolean;
  created_at: string;
}

/** Whether a deal made now from these terms would give the organisation less than it accepted (or cannot be made at all). */
function pausedUnder(ctx: LinkContext, row: LinkRow): boolean {
  const quoted = checked(ctx, row.terms as unknown as LinkTerms);
  return !quoted.ok || !receivesAsAccepted(row.seller_receives, BigInt(quoted.value.sellerReceives.amount));
}

const linkView = (ctx: LinkContext, row: LinkRow): LinkView => ({
  id: row.id,
  code: row.code,
  version: row.version,
  terms: row.terms,
  fingerprint: row.fingerprint,
  maxDeals: row.max_deals,
  dealsMade: row.deals_made,
  placesTaken: row.places_taken,
  endsAt: row.ends_at === null ? null : Number(row.ends_at),
  disabled: row.disabled,
  paused: !row.disabled && pausedUnder(ctx, row),
  createdAt: Number(row.created_at),
});

async function loadLink(tx: Queryable, organisationId: string, linkId: string, lock: boolean): Promise<LinkRow | null> {
  if (!UUID.test(linkId)) return null;
  if (lock) {
    const locked = await tx.query("SELECT 1 FROM app.payment_links WHERE id = $1 AND organisation_id = $2 FOR UPDATE", [linkId, organisationId]);
    if (locked.rows.length === 0) return null;
  }
  const found = await tx.query(
    `SELECT ${LINK_COLUMNS} FROM app.payment_links l JOIN app.payment_link_versions v ON v.link_id = l.id AND v.version = l.version
      WHERE l.id = $1 AND l.organisation_id = $2`,
    [linkId, organisationId],
  );
  return (found.rows[0] as LinkRow | undefined) ?? null;
}

/** A new version: the organisation's acceptance of these terms, and of what it receives from each deal under today's rules. */
async function addVersion(
  tx: Queryable,
  ctx: LinkContext,
  linkId: string,
  organisationId: string,
  version: number,
  terms: LinkTerms,
  quoted: QuoteView,
  by: string,
) {
  await tx.query(
    `INSERT INTO app.payment_link_versions (link_id, version, organisation_id, terms, fingerprint, made_by, made_at, seller_receives)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, ${TS(7)}, $8)`,
    [linkId, version, organisationId, JSON.stringify(canonicalLinkTerms(terms)), linkFingerprint(terms), by, ctx.now(), quoted.sellerReceives.amount],
  );
}

/** An owner or admin makes a link: the organisation accepts its terms now, for every deal made from it. */
export function createLink(
  ctx: LinkContext,
  member: Member,
  input: {
    readonly idempotencyKey: string;
    readonly organisationId: string;
    readonly terms: LinkTerms;
    readonly maxDeals?: number | null | undefined;
    readonly endsAt?: number | null | undefined;
  },
): Promise<Result<Answer<LinkView>, LinkError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return Promise.resolve(err({ code: "IDEMPOTENCY_KEY_INVALID" }));
  if (!UUID.test(input.organisationId)) return Promise.resolve(err({ code: "NOT_FOUND" }));
  const maxDeals = input.maxDeals ?? null;
  const endsAt = input.endsAt ?? null;
  if (maxDeals !== null && (!Number.isSafeInteger(maxDeals) || maxDeals < 1 || maxDeals > LINK_LIMITS.maxDeals)) {
    return Promise.resolve(err({ code: "INVALID_REQUEST" }));
  }
  if (endsAt !== null && (!Number.isSafeInteger(endsAt) || endsAt <= ctx.now())) return Promise.resolve(err({ code: "INVALID_REQUEST" }));
  const id = {
    scope: `${memberScope(member)} links.create`,
    key: input.idempotencyKey,
    request: { organisationId: input.organisationId, terms: canonicalLinkTerms(input.terms), maxDeals, endsAt },
  };
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(tx, id, async (): Promise<Result<LinkView, LinkError>> => {
      const may = await memberMay(tx, ctx, input.organisationId, member, "deals.act", "shared");
      if (!may.ok) return may;
      const terms = checked(ctx, input.terms);
      if (!terms.ok) return terms;
      const made = await tx.query(
        `INSERT INTO app.payment_links (organisation_id, mode, code, version, max_deals, ends_at, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, ${TS(5)}, $6, ${TS(7)}, ${TS(7)}) RETURNING id`,
        [input.organisationId, ctx.mode, newCode(), maxDeals, endsAt, member.userId, ctx.now()],
      );
      const linkId = (made.rows[0] as { id: string }).id;
      await addVersion(tx, ctx, linkId, input.organisationId, 1, input.terms, terms.value, member.userId);
      return ok(linkView(ctx, (await loadLink(tx, input.organisationId, linkId, false)) as LinkRow));
    }),
  );
}

/** An owner or admin changes a link's terms: a new version, for deals made from now on. The same terms change nothing. */
export function changeLinkTerms(
  ctx: LinkContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly linkId: string; readonly terms: LinkTerms },
): Promise<Result<Answer<LinkView>, LinkError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return Promise.resolve(err({ code: "IDEMPOTENCY_KEY_INVALID" }));
  if (!UUID.test(input.organisationId)) return Promise.resolve(err({ code: "NOT_FOUND" }));
  const id = {
    scope: `${memberScope(member)} links.change`,
    key: input.idempotencyKey,
    request: { organisationId: input.organisationId, linkId: input.linkId, terms: canonicalLinkTerms(input.terms) },
  };
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(tx, id, async (): Promise<Result<LinkView, LinkError>> => {
      const may = await memberMay(tx, ctx, input.organisationId, member, "deals.act", "shared");
      if (!may.ok) return may;
      const link = await loadLink(tx, input.organisationId, input.linkId, true);
      if (link === null) return err({ code: "NOT_FOUND" });
      if (link.disabled) return err({ code: "LINK_DISABLED" });
      const terms = checked(ctx, input.terms);
      if (!terms.ok) return terms;
      // The same terms change nothing, unless today's rules give the organisation a different amount than it accepted:
      // then the same terms again are its confirmation of the new amount, as a new version (review of #118).
      if (linkFingerprint(input.terms) === link.fingerprint && link.seller_receives === terms.value.sellerReceives.amount) return ok(linkView(ctx, link));
      const version = link.version + 1;
      await addVersion(tx, ctx, link.id, input.organisationId, version, input.terms, terms.value, member.userId);
      await tx.query(`UPDATE app.payment_links SET version = $2, updated_at = ${TS(3)} WHERE id = $1`, [link.id, version, ctx.now()]);
      return ok(linkView(ctx, (await loadLink(tx, input.organisationId, link.id, false)) as LinkRow));
    }),
  );
}

/** An owner or admin disables a link: no new deals from it; deals already made carry on. For good. */
export function disableLink(
  ctx: LinkContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly linkId: string },
): Promise<Result<Answer<LinkView>, LinkError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return Promise.resolve(err({ code: "IDEMPOTENCY_KEY_INVALID" }));
  if (!UUID.test(input.organisationId)) return Promise.resolve(err({ code: "NOT_FOUND" }));
  const id = {
    scope: `${memberScope(member)} links.disable`,
    key: input.idempotencyKey,
    request: { organisationId: input.organisationId, linkId: input.linkId },
  };
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(tx, id, async (): Promise<Result<LinkView, LinkError>> => {
      const may = await memberMay(tx, ctx, input.organisationId, member, "deals.act", "shared");
      if (!may.ok) return may;
      const link = await loadLink(tx, input.organisationId, input.linkId, true);
      if (link === null) return err({ code: "NOT_FOUND" });
      if (!link.disabled) {
        await tx.query(`UPDATE app.payment_links SET disabled_by = $2, disabled_at = ${TS(3)}, updated_at = ${TS(3)} WHERE id = $1`, [
          link.id,
          member.userId,
          ctx.now(),
        ]);
      }
      return ok(linkView(ctx, (await loadLink(tx, input.organisationId, link.id, false)) as LinkRow));
    }),
  );
}

/**
 * How many of an organisation's links take deals now: the ones its links page shows as on. Not switched off, not past
 * their end, not full, and not paused by a fee change that would pay the organisation less than it accepted.
 */
export async function linksOn(tx: Queryable, ctx: LinkContext, organisationId: string): Promise<number> {
  const found = await tx.query(
    `SELECT ${LINK_COLUMNS} FROM app.payment_links l JOIN app.payment_link_versions v ON v.link_id = l.id AND v.version = l.version
      WHERE l.organisation_id = $1 AND l.disabled_at IS NULL`,
    [organisationId],
  );
  const now = ctx.now();
  return (found.rows as LinkRow[])
    .map((row) => linkView(ctx, row))
    .filter((link) => (link.endsAt === null || link.endsAt > now) && (link.maxDeals === null || link.placesTaken < link.maxDeals) && !link.paused).length;
}

/** An organisation's links, newest first, for any member. */
export async function listLinks(
  ctx: LinkContext,
  member: Member,
  organisationId: string,
  input: { readonly after?: string | undefined } = {},
): Promise<Result<LinkPage, LinkError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  const cursor = input.after === undefined ? null : PAGE_CURSOR.exec(input.after);
  if (input.after !== undefined && cursor === null) return err({ code: "INVALID_REQUEST" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<LinkPage, LinkError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "org.read", "shared");
    if (!may.ok) return may;
    const found = await tx.query(
      `SELECT ${LINK_COLUMNS} FROM app.payment_links l JOIN app.payment_link_versions v ON v.link_id = l.id AND v.version = l.version
        WHERE l.organisation_id = $1 AND ($2::bigint IS NULL OR (l.created_at, l.id) < (${TS(2)}, $3::uuid))
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT ${LINKS_PAGE + 1}`,
      [organisationId, cursor?.[1] ?? null, cursor?.[2] ?? null],
    );
    const links = (found.rows as LinkRow[]).slice(0, LINKS_PAGE).map((row) => linkView(ctx, row));
    const last = links.at(-1);
    return ok({ links, next: found.rows.length > LINKS_PAGE && last !== undefined ? `${last.createdAt}.${last.id}` : null });
  });
}

/** One of the organisation's links, by its id, for any member. */
export async function getLink(ctx: LinkContext, member: Member, organisationId: string, linkId: string): Promise<Result<LinkView, LinkError>> {
  if (!UUID.test(organisationId) || !UUID.test(linkId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<LinkView, LinkError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "org.read", "shared");
    if (!may.ok) return may;
    const link = await loadLink(tx, organisationId, linkId, false);
    return link === null ? err({ code: "NOT_FOUND" }) : ok(linkView(ctx, link));
  });
}

/** What anyone with the link's code is shown: its seller's name, its terms and what a deal made now would cost. */
export async function publicLink(ctx: LinkContext, code: string): Promise<Result<PublicLinkView, { readonly code: "NOT_FOUND" } | LinkError>> {
  if (!LINK_CODE.test(code)) return err({ code: "NOT_FOUND" });
  const found = await ctx.pool.query(
    `SELECT organisation_name, version, terms, fingerprint, ${MS("ends_at")} AS ends_at, disabled, sold_out, seller_receives::text AS seller_receives
       FROM app.payment_link_public($1, $2)`,
    [code, ctx.mode],
  );
  const row = found.rows[0] as
    | {
        organisation_name: string;
        version: number;
        terms: LinkTerms & Json;
        fingerprint: string;
        ends_at: string | null;
        disabled: boolean;
        sold_out: boolean;
        seller_receives: string | null;
      }
    | undefined;
  if (row === undefined) return err({ code: "NOT_FOUND" });
  const endsAt = row.ends_at === null ? null : Number(row.ends_at);
  const price = fromJson(row.terms.price);
  const rules = ruleSetAt(ctx.ruleSets, ctx.now(), ctx.mode);
  if (!rules.ok) return err({ code: "RULES_UNAVAILABLE" });
  if (!price.ok) return err({ code: "NOT_FOUND" });
  const quoted = quote(rules.value, price.value, row.terms.feePayer);
  if (!quoted.ok) return err({ code: "QUOTE_REFUSED", reason: quoted.error.code });
  return ok({
    code,
    seller: { name: row.organisation_name },
    version: row.version,
    terms: row.terms,
    fingerprint: row.fingerprint,
    quote: quoteView(quoted.value),
    endsAt,
    unavailable: row.disabled
      ? "disabled"
      : endsAt !== null && endsAt <= ctx.now()
        ? "ended"
        : row.sold_out
          ? "sold_out"
          : receivesAsAccepted(row.seller_receives, quoted.value.sellerReceives.amount)
            ? null
            : "paused",
  });
}

/** Whether a deal made now gives the organisation at least what it accepted with the link's version (none recorded: no). */
export function receivesAsAccepted(accepted: string | null, now: bigint): boolean {
  return accepted !== null && now >= BigInt(accepted);
}
