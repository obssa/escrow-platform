import { CATEGORIES, FEE_PAYERS, KEY_POINTS } from "@escrow/domain";
import { z } from "zod";
import { END_SESSIONS_REASONS } from "../accounts/staff-sessions.js";
import { DECISION_REASONS } from "../deals/case-flow.js";
import { DISPUTE_REASONS, DISPUTE_TERMS } from "../deals/dispute-flow.js";
import { NOT_MADE_EVIDENCE } from "../deals/not-made-flow.js";
import { REQUEUE_REASONS } from "../deals/sending.js";
import { DELIVERY_METHODS, LIMITS, RETURN_RULES } from "../deals/terms.js";
import { KEYS_OFF_REASONS } from "../organisations/api-keys.js";

/**
 * The shape of each request body. Anything not listed here is refused, so a typo in a field name
 * is an error instead of being silently ignored. The business rules (limits, dates, the rule set)
 * are checked afterwards by the deal code; these schemas only check the form.
 */

/** An amount of money: whole santim as a string of digits, never a number. */
export const money = z
  .object({
    amount: z.string().regex(/^\d{1,18}$/, "must be whole santim as a string of digits"),
    currency: z.literal("ETB"),
  })
  .strict();

export const terms = z
  .object({
    category: z.enum(CATEGORIES),
    item: z
      .object({
        title: z.string().max(LIMITS.title),
        condition: z.string().max(LIMITS.condition),
        included: z.string().max(LIMITS.included),
      })
      .strict(),
    price: money,
    feePayer: z.enum(FEE_PAYERS),
    delivery: z.object({ method: z.enum(DELIVERY_METHODS), deadline: z.number().int().positive() }).strict(),
    inspectionHours: z.number().int(),
    // How many points and how long each is are checked with the terms, so a client is told the limit as a code it can
    // word (review of #94); the body's own size limit keeps the request small.
    acceptancePoints: z.array(z.string()),
    returnRule: z.enum(RETURN_RULES),
  })
  .strict();

export const proposeBody = z
  .object({
    /** Which side the caller is. */
    side: z.enum(["buyer", "seller"]),
    counterpartyId: z.string().min(1).max(100),
    terms,
  })
  .strict();

export const changeTermsBody = z.object({ terms, reason: z.string().max(500) }).strict();

export const pauseBody = z.object({ paused: z.boolean() }).strict();

export const keysOffBody = z.object({ reason: z.enum(KEYS_OFF_REASONS) }).strict();
export const endSessionsBody = z.object({ reason: z.enum(END_SESSIONS_REASONS) }).strict();

/** The handover code the seller enters: exactly six digits. */
export const handoverBody = z.object({ code: z.string().regex(/^\d{6}$/, "six digits") }).strict();

/** Why a person sends a payout or refund again: one of a fixed list of codes, never free text. */
/** Opening a dispute: why, about which agreed point or term (exactly one), and in the opener's words. */
export const disputeBody = z
  .object({
    reason: z.enum(DISPUTE_REASONS),
    point: z.number().int().min(0).max(49).optional(),
    term: z.enum(DISPUTE_TERMS).optional(),
    statement: z.string().trim().min(1).max(2000),
  })
  .strict()
  .refine((body) => (body.point === undefined) !== (body.term === undefined), "name exactly one agreed point or term");

/** A staff member marks a work item handled, saying what they did. */
export const handledBody = z.object({ note: z.string().trim().min(1).max(2000) }).strict();

/** An appeal against a case handler's decision, in the appellant's words. */
export const appealBody = z.object({ statement: z.string().trim().min(1).max(2000) }).strict();

/** An offer that settles a dispute, and the other side's answer to it. */
export const offerBody = z.object({ kind: z.enum(["RELEASE", "REFUND"]) }).strict();
export const offerAnswerBody = z.object({ accept: z.boolean() }).strict();

/** The other side's answer to a request to cancel a paid deal. */
export const cancelAnswerBody = z.object({ agree: z.boolean() }).strict();

/** A case handler's decision: the outcome, exactly one agreed point or term that decides it, a reason and a note. */
export const decideBody = z
  .object({
    outcome: z.enum(["RELEASE", "REFUND"]),
    point: z.number().int().min(0).max(49).optional(),
    term: z.enum(DISPUTE_TERMS).optional(),
    reason: z.enum(DECISION_REASONS),
    note: z.string().trim().min(1).max(2000),
  })
  .strict()
  .refine((body) => (body.point === undefined) !== (body.term === undefined), "name exactly one agreed point or term");

export const requeueBody = z.object({ reason: z.enum(REQUEUE_REASONS) }).strict();
export const notMadeBody = z.object({ evidence: z.enum(NOT_MADE_EVIDENCE) }).strict();

/** Signing in (docs/adr/0005-sign-in.md). Sizes are generous limits only; the account code checks the content. */
export const phoneBody = z.object({ phone: z.string().min(1).max(30) }).strict();
export const codeBody = z.object({ code: z.string().min(1).max(10) }).strict();
export const proofPinBody = z.object({ proof: z.string().min(20).max(100), pin: z.string().min(1).max(10) }).strict();
export const devicePinBody = z.object({ device: z.string().min(20).max(100), pin: z.string().min(1).max(10) }).strict();
export const pinBody = z.object({ pin: z.string().min(1).max(10) }).strict();
/** A passkey's answer, as the browser gives it: its form is checked by the passkey library, its size here. */
export const passkeyBody = z.object({ challengeId: z.string().min(1).max(40), response: z.record(z.string(), z.unknown()) }).strict();
/** Signing in with a passkey: the same, and this browser's trusted device, if it has one. */
export const passkeySignInBody = z
  .object({ challengeId: z.string().min(1).max(40), response: z.record(z.string(), z.unknown()), device: z.string().min(20).max(100).optional() })
  .strict();

/** A staff invitation, as its link carries it. */
export const staffInviteBody = z.object({ invite: z.string().min(20).max(100), code: z.string().min(1).max(40).optional() }).strict();
/** The staff member's new passkey, made on their invitation. */
export const staffEnrolBody = z
  .object({
    invite: z.string().min(20).max(100),
    code: z.string().min(1).max(40).optional(),
    challengeId: z.string().min(1).max(40),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();

/** An administrator puts forward a new staff member: their name and role. */
export const teamInviteBody = z.object({ name: z.string().trim().min(1).max(100), role: z.string().min(1).max(40) }).strict();
/** An administrator puts forward a new role for a staff member. */
export const teamRoleBody = z.object({ role: z.string().min(1).max(40) }).strict();

/** Which version of the terms the person was shown. Confirming or accepting is refused if the terms have changed since. */
export const seenVersionBody = z.object({ version: z.number().int().min(1) }).strict();
/** Telegram's Mini App data, as the page has it (`Telegram.WebApp.initData`); checked by the service, never believed. */
export const miniAppBody = z.object({ initData: z.string().min(1).max(8_192) }).strict();

/** Organisations (R3; docs/adr/0006-organisations-and-payment-links.md). */
export const orgCreateBody = z.object({ name: z.string().min(1).max(100) }).strict();
export const orgRoleBody = z.object({ role: z.string().min(1).max(20) }).strict();
export const orgJoinBody = z.object({ invite: z.string().min(1).max(100) }).strict();

/** Payment links (ADR 0006, section 3): a deal's terms, with delivery a number of hours after buying. */
export const linkTerms = terms
  .omit({ delivery: true })
  .extend({ delivery: z.object({ method: z.enum(DELIVERY_METHODS), hours: z.number().int() }).strict() })
  .strict();
export const linkCreateBody = z
  .object({
    terms: linkTerms,
    maxDeals: z.number().int().min(1).max(100_000).nullable().optional(),
    endsAt: z.number().int().positive().nullable().optional(),
  })
  .strict();
export const linkTermsBody = z.object({ terms: linkTerms }).strict();
/** Buying through a link: the version read, the key points confirmed (all of them) and what the buyer was shown they pay. */
export const linkBuyBody = z
  .object({
    version: z.number().int().min(1),
    confirmed: z.array(z.string().max(40)).max(KEY_POINTS.length * 2),
    buyerPays: money,
  })
  .strict();
