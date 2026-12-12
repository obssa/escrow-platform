import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { decideHandover, err, type HoldingState, hoursAfter, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent } from "../platform/idempotency.js";
import { publish } from "../platform/queue.js";
import { type Actor, asParty, type DealRow, type DealView, recordEvent, scopeOf, TS, transactAs, view } from "./agreement-flow.js";
import { type ReleaseContext, type ReleaseError, recordReleaseDecision, releaseHoldings, rulesOf, setDealState } from "./release-flow.js";

/**
 * The handover code for in-person delivery (docs/03-domain-and-money.md, section 7).
 *
 * The buyer asks for a 6-digit code when they meet the seller, and gives it only once they have the item and are
 * satisfied. The seller enters it. A correct code is proof that the buyer accepted: by the rule set it either
 * releases the money at once or starts a short checking time. Only a keyed hash of the code is kept, and five
 * wrong tries lock it; the buyer can ask for a new code, which replaces the old one.
 */

/** Wrong tries allowed against one code before it is locked. */
export const HANDOVER_TRIES = 5;

/** Codes a buyer may ask for on one deal. The last one tells a person; more are refused. */
export const HANDOVER_CODES = 10;

export type HandoverError =
  | ReleaseError
  | { readonly code: "ONLY_THE_BUYER_GETS_THE_CODE" }
  | { readonly code: "ONLY_THE_SELLER_ENTERS_THE_CODE" }
  /** The deal was not agreed as an in-person handover. */
  | { readonly code: "NOT_IN_PERSON" }
  | { readonly code: "NO_CODE_ISSUED" }
  /** Too many wrong tries. The buyer can ask for a new code. */
  | { readonly code: "HANDOVER_LOCKED" }
  /** Too many codes asked for on this deal. A person looks at it. */
  | { readonly code: "HANDOVER_CODES_EXHAUSTED" };

/** The keyed hash of a code, for one deal: the same code for another deal gives another hash. */
function hashOf(ctx: ReleaseContext, dealId: string, code: string, key = ctx.secrets.handoverCode): string {
  return createHmac("sha256", key).update(`${dealId}:${code}`).digest("hex");
}

/**
 * Codes still open (not used, not locked, on a deal still active) that were given out before `before`: while
 * HANDOVER_CODE_SECRET_PREVIOUS is kept, start-up says how many, and the old key may go once none given out before the
 * change is left (review of #200). Without it such a code reads as wrong; nothing moves money, the buyer asks again.
 */
export async function handoverCodesOpenBefore(ctx: Pick<ReleaseContext, "pool">, before: number): Promise<number> {
  const found = await transactFor(ctx.pool, "*", async (tx) => {
    const open = await tx.query(
      `SELECT count(*)::int AS n FROM app.handover_codes c JOIN app.deals d ON d.id = c.deal_id
        WHERE c.used_at IS NULL AND c.locked_at IS NULL AND d.state = 'ACTIVE' AND c.issued_at < ${TS(1)}`,
      [before],
    );
    return ok((open.rows[0] as { n: number }).n);
  });
  return found.ok ? found.value : 0;
}

/**
 * Whether a code entered is the one stored: made with the current key, or with the one before a rotation, so a code
 * the buyer already holds still works while HANDOVER_CODE_SECRET_PREVIOUS is set (security audit, S6). Both are
 * compared every time, so the time taken says nothing about which key made it.
 */
function isTheCode(ctx: ReleaseContext, dealId: string, code: string, stored: string): boolean {
  const kept = Buffer.from(stored, "hex");
  const keys = [ctx.secrets.handoverCode, ctx.secrets.handoverCodePrevious ?? ctx.secrets.handoverCode];
  return keys.map((key) => timingSafeEqual(Buffer.from(hashOf(ctx, dealId, code, key), "hex"), kept)).includes(true);
}

async function inPerson(tx: Queryable, deal: DealRow): Promise<boolean> {
  const terms = await tx.query("SELECT document -> 'delivery' ->> 'method' AS method FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [
    deal.id,
    deal.terms_version,
  ]);
  return (terms.rows[0] as { method: string }).method === "in_person_code";
}

export interface IssuedCode {
  readonly response: { readonly issuedAt: number; readonly issuedCount: number };
  readonly replayed: boolean;
  /**
   * The code, shown to the buyer once. Never stored readable, so a repeat of the same request is answered without it
   * (null): the buyer asks again, with a new request, for a new code.
   */
  readonly code: string | null;
}

/** The buyer asks for the handover code. A new code replaces the last, and resets the wrong tries. */
export async function issueHandoverCode(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string },
): Promise<Result<IssuedCode, HandoverError>> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  let shown: string | null = null;
  const id = { scope: `${scopeOf(actor)} deals.handover_code`, key: input.idempotencyKey, request: { dealId: input.dealId } };
  const answer = await transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<IssuedCode["response"], HandoverError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (side !== "buyer") return err({ code: "ONLY_THE_BUYER_GETS_THE_CODE" });
      if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });
      if (!(await inPerson(tx, deal))) return err({ code: "NOT_IN_PERSON" });
      const issued = await tx.query("SELECT issued_count FROM app.handover_codes WHERE deal_id = $1 FOR UPDATE", [deal.id]);
      const count = (issued.rows[0] as { issued_count: number } | undefined)?.issued_count ?? 0;
      // A seller who locks the code again and again to wear the buyer down meets a limit; a person looks at it.
      if (count >= HANDOVER_CODES) return err({ code: "HANDOVER_CODES_EXHAUSTED" });
      const now = ctx.now();
      const saved = await tx.query(
        `INSERT INTO app.handover_codes (deal_id, code_hash, issued_at, issued_count) VALUES ($1, $2, ${TS(3)}, 1)
         ON CONFLICT (deal_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, issued_at = EXCLUDED.issued_at,
           issued_count = app.handover_codes.issued_count + 1, failed_attempts = 0, locked_at = NULL
         RETURNING issued_count`,
        [deal.id, hashOf(ctx, deal.id, code), now],
      );
      await recordEvent(tx, ctx, deal.id, "handover_code_issued", deal.state, deal.state, "buyer", actor.userId);
      if (count + 1 === HANDOVER_CODES) await publish(tx, ctx.mode, "deal.review_needed", { dealId: deal.id, reasons: ["MANY_HANDOVER_CODES"] });
      shown = code;
      return ok({ issuedAt: now, issuedCount: (saved.rows[0] as { issued_count: number }).issued_count });
    }),
  );
  if (!answer.ok) return answer;
  return ok({ ...answer.value, code: answer.value.replayed ? null : shown });
}

export type Handover =
  /** The code was right: the deal moved on (released at once, or the checking time started). */
  | { readonly accepted: true; readonly deal: DealView }
  /** The code was wrong. */
  | { readonly accepted: false; readonly triesLeft: number };

/**
 * The seller enters the code the buyer gave. A wrong code counts against the tries, and is recorded even though
 * it is refused (it is an answer, not an error), so guessing is never free. The fifth wrong try locks the code and
 * both people are told.
 */
export function enterHandoverCode(
  ctx: ReleaseContext,
  actor: Actor,
  input: { readonly idempotencyKey: string; readonly dealId: string; readonly code: string },
): Promise<Result<Answer<Handover>, HandoverError>> {
  // The code itself is never part of what is stored with the request: only whether it was right.
  const id = {
    scope: `${scopeOf(actor)} deals.handover`,
    key: input.idempotencyKey,
    request: { dealId: input.dealId, code: hashOf(ctx, input.dealId, input.code) },
  };
  return transactAs(ctx.pool, actor, (tx) =>
    idempotent(tx, id, async (): Promise<Result<Handover, HandoverError>> => {
      const found = await asParty(tx, ctx, actor, input.dealId);
      if (!found.ok) return err({ code: "NOT_FOUND" });
      const { deal, side } = found.value;
      if (side !== "seller") return err({ code: "ONLY_THE_SELLER_ENTERS_THE_CODE" });
      if (deal.state !== "ACTIVE") return err({ code: "WRONG_STATE", state: deal.state });
      const stored = await tx.query("SELECT code_hash, failed_attempts, locked_at FROM app.handover_codes WHERE deal_id = $1 AND used_at IS NULL FOR UPDATE", [
        deal.id,
      ]);
      const current = stored.rows[0] as { code_hash: string; failed_attempts: number; locked_at: string | null } | undefined;
      if (current === undefined) return err({ code: "NO_CODE_ISSUED" });
      if (current.locked_at !== null) return err({ code: "HANDOVER_LOCKED" });

      if (!isTheCode(ctx, deal.id, input.code, current.code_hash)) {
        const failed = current.failed_attempts + 1;
        const locked = failed >= HANDOVER_TRIES;
        await tx.query(`UPDATE app.handover_codes SET failed_attempts = $2, locked_at = ${locked ? TS(3) : "NULL"} WHERE deal_id = $1`, [
          deal.id,
          failed,
          ...(locked ? [ctx.now()] : []),
        ]);
        await recordEvent(tx, ctx, deal.id, "handover_code_wrong", deal.state, deal.state, "seller", actor.userId);
        // Both people are told when it locks (by message, once notifications are built).
        if (locked) await publish(tx, ctx.mode, "deal.handover_locked", { dealId: deal.id });
        return ok({ accepted: false, triesLeft: HANDOVER_TRIES - failed });
      }

      const rules = rulesOf(ctx, deal);
      if (!rules.ok) return rules;
      const holdings = await tx.query("SELECT state FROM app.holdings WHERE deal_id = $1 AND state <> 'CLOSED' ORDER BY id", [deal.id]);
      const states = (holdings.rows as { state: HoldingState }[]).map((h) => h.state);
      const decision = decideHandover(rules.value, { deal: deal.state, holding: states.find((s) => s !== "FUNDED") ?? states[0] ?? "CLOSED", flagged: false });
      await recordReleaseDecision(tx, ctx, deal.id, decision);
      if (decision.event === null) return err({ code: "WRONG_STATE", state: deal.state });
      await tx.query(`UPDATE app.handover_codes SET used_at = ${TS(2)} WHERE deal_id = $1`, [deal.id, ctx.now()]);

      if (decision.event === "handover_accept") {
        const accepted = await setDealState(tx, ctx, deal, "handover_accept", "system", actor.userId);
        await releaseHoldings(tx, ctx, accepted, rules.value);
        return ok({ accepted: true, deal: await view(tx, accepted, side) });
      }
      // The rule set wants a short checking time even after a correct code: delivered, and the checking time starts.
      const terms = await tx.query("SELECT (document ->> 'inspectionHours')::int AS hours FROM app.deal_terms WHERE deal_id = $1 AND version = $2", [
        deal.id,
        deal.terms_version,
      ]);
      const endsAt = hoursAfter(ctx.now(), (terms.rows[0] as { hours: number }).hours);
      const delivered = await setDealState(tx, ctx, deal, "deliver", "seller", actor.userId);
      const inspecting = await setDealState(tx, ctx, delivered, "start_inspection", "system", "");
      await tx.query(`UPDATE app.deals SET inspection_ends_at = ${TS(2)} WHERE id = $1`, [deal.id, endsAt]);
      return ok({ accepted: true, deal: await view(tx, { ...inspecting, inspection_ends_at: String(endsAt) }, side) });
    }),
  );
}
