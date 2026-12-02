import type { MoneyView } from "./deal.js";
import { birr } from "./format.js";
import type { Lang } from "./i18n.js";
import { messagesFor } from "./messages.js";

/** A payment link as anyone with it is shown (`GET /v1/links/:code`; ADR 0006, section 3). */
export interface PublicLink {
  readonly code: string;
  readonly seller: { readonly name: string };
  readonly version: number;
  readonly fingerprint: string;
  readonly terms: {
    readonly category: string;
    readonly item: { readonly title: string; readonly condition: string; readonly included: string };
    readonly price: MoneyView;
    readonly feePayer: "buyer" | "seller" | "split";
    readonly delivery: { readonly method: string; readonly hours: number };
    readonly inspectionHours: number;
    readonly acceptancePoints: readonly string[];
    readonly returnRule: string;
  };
  readonly quote: {
    readonly price: MoneyView;
    readonly fee: MoneyView;
    readonly vat: MoneyView;
    readonly buyerPays: MoneyView;
    readonly sellerReceives: MoneyView;
  };
  readonly endsAt: number | null;
  readonly unavailable: "disabled" | "ended" | "sold_out" | "paused" | null;
}

/** A link's public code: ten characters, no 0, 1, i, l or o (the API's own check, so nothing else is ever asked for). */
export const LINK_CODE = /^[2-9a-hjkmnp-z]{10}$/;

/** The link's deal in plain words, for the buyer, from fixed sentence templates (docs/08, section 3). */
export function linkPlainWords(link: PublicLink, lang: Lang = "en"): string {
  const t = messagesFor(lang).link;
  return t.plain(link.terms.item.title, link.seller.name, birr(link.quote.buyerPays), t.within(link.terms.delivery.hours), link.terms.inspectionHours);
}

/** The link's own address, for sharing and its QR code. */
export function linkAddress(publicUrl: string, code: string): string {
  return `${publicUrl}/l/${code}`;
}
