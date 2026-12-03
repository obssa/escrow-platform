import { CATEGORIES, type Category, parseDecimal } from "@escrow/domain";
import type { MoneyView } from "./deal.js";

/**
 * The payment-link screens (R3 step 6; ADR 0006, section 3): a link as its organisation sees it, and the form that
 * writes its terms. The API checks the terms again and decides; this only reads the form and says what is missing.
 */

export interface LinkTermsView {
  readonly category: string;
  readonly item: { readonly title: string; readonly condition: string; readonly included: string };
  readonly price: MoneyView;
  readonly feePayer: "buyer" | "seller" | "split";
  readonly delivery: { readonly method: string; readonly hours: number };
  readonly inspectionHours: number;
  readonly acceptancePoints: readonly string[];
  readonly returnRule: string;
}

/** A link as its organisation's members see it (`GET /v1/orgs/:id/links`). */
export interface OrgLink {
  readonly id: string;
  readonly code: string;
  readonly version: number;
  readonly terms: LinkTermsView;
  readonly fingerprint: string;
  readonly maxDeals: number | null;
  readonly dealsMade: number;
  readonly placesTaken: number;
  readonly endsAt: number | null;
  readonly disabled: boolean;
  readonly paused: boolean;
  readonly createdAt: number;
}

export type LinkState = "on" | "paused" | "sold_out" | "ended" | "disabled";

/** Whether a link takes new deals now, and if not, why: the same order of reasons the API gives a buyer. */
export function linkState(link: OrgLink, now: number): LinkState {
  if (link.disabled) return "disabled";
  if (link.endsAt !== null && link.endsAt <= now) return "ended";
  if (link.maxDeals !== null && link.placesTaken >= link.maxDeals) return "sold_out";
  if (link.paused) return "paused";
  return "on";
}

/** The ways a link may be delivered, and the time choices, in days, the form offers. */
export const LINK_DELIVERY_DAYS = [1, 2, 3, 5, 7, 14, 30] as const;
export const LINK_INSPECTION_DAYS = [1, 2, 3, 7] as const;

/** What the form could not read, by the name of its message. */
export type LinkFormProblem = "badPrice" | "noPoints" | "badDelivery" | "badInspection" | "badMaxDeals" | "badEndDate";

export type LinkFormResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problems: readonly LinkFormProblem[] };

type Field = (name: string) => string;

/** A category the API knows, or the first one. */
export function categoryOf(value: string | null): Category {
  return CATEGORIES.find((known) => known === value) ?? "phone_electronics";
}

/** The terms the form wrote, ready for the API (`linkTerms`): delivery is a number of hours after buying. */
export function linkTermsOf(get: Field): LinkFormResult<LinkTermsView> {
  const problems: LinkFormProblem[] = [];
  const price = parseDecimal(get("price"));
  if (!price.ok) problems.push("badPrice");
  const days = Number(get("deliveryDays"));
  if (!(LINK_DELIVERY_DAYS as readonly number[]).includes(days)) problems.push("badDelivery");
  const inspectionHours = Number(get("inspectionHours"));
  if (!(LINK_INSPECTION_DAYS as readonly number[]).includes(inspectionHours / 24)) problems.push("badInspection");
  const points = get("points")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (points.length === 0) problems.push("noPoints");
  if (problems.length > 0 || !price.ok) return { ok: false, problems };
  return {
    ok: true,
    value: {
      category: categoryOf(get("category")),
      item: { title: get("title"), condition: get("condition"), included: get("included") },
      price: { amount: price.value.amount.toString(), currency: "ETB" },
      feePayer: get("feePayer") as LinkTermsView["feePayer"],
      delivery: { method: get("method"), hours: days * 24 },
      inspectionHours,
      acceptancePoints: points,
      returnRule: get("returnRule"),
    },
  };
}

/** The end of the chosen day in Addis Ababa (UTC+3), as an instant. */
export function endOfDay(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const at = Date.parse(`${date}T23:59:00+03:00`);
  // A day that does not exist (30 February) is not quietly read as another one.
  if (Number.isNaN(at) || new Date(at + 3 * 3_600_000).toISOString().slice(0, 10) !== date) return null;
  return at;
}

export const MAX_DEALS_LIMIT = 100_000;

/** How many deals a new link may make, and until when: both optional; blank means no limit. */
export function linkLimitsOf(get: Field, now: number): LinkFormResult<{ readonly maxDeals: number | null; readonly endsAt: number | null }> {
  const problems: LinkFormProblem[] = [];
  const places = get("maxDeals");
  const maxDeals = places === "" ? null : Number(places);
  if (maxDeals !== null && (!/^\d{1,6}$/.test(places) || maxDeals < 1 || maxDeals > MAX_DEALS_LIMIT)) problems.push("badMaxDeals");
  const until = get("endsOn");
  const endsAt = until === "" ? null : endOfDay(until);
  if (until !== "" && (endsAt === null || endsAt <= now)) problems.push("badEndDate");
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { maxDeals, endsAt } };
}

/** The price as the form shows it again: birr, with santim only when there are any. */
export function priceText(price: MoneyView): string {
  const santim = BigInt(price.amount);
  const birr = santim / 100n;
  const rest = santim % 100n;
  return rest === 0n ? birr.toString() : `${birr}.${rest.toString().padStart(2, "0")}`;
}

/** A link's id, as the API makes them. */
export const LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
