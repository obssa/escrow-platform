/**
 * The data both front-end spikes show: one deal as the API returns it (docs/02, section 8.1),
 * held in memory on the server. Used only by the server side of each app.
 *
 * The marker below lets the measuring script check that server-only code never reaches the browser.
 */
export const SERVER_ONLY_MARKER = "spike-server-only-7f3a";

export const KEY_POINTS = ["price", "item", "deadline", "release", "problem", "safety"] as const;
export type KeyPoint = (typeof KEY_POINTS)[number];

export interface Deal {
  readonly id: string;
  readonly state: "PROPOSED" | "AGREED";
  readonly title: string;
  readonly sellerName: string;
  readonly buyerPays: string;
  readonly fee: string;
  readonly vat: string;
  readonly sellerReceives: string;
  readonly inspectionHours: number;
  readonly acceptancePoints: readonly string[];
  readonly confirmed: readonly KeyPoint[];
}

const deals = new Map<string, Deal>();

function fresh(id: string): Deal {
  return {
    id,
    state: "PROPOSED",
    title: "Samsung Galaxy A54, 128 GB, black",
    sellerName: "Abebe",
    buyerPays: "58,000.00",
    fee: "870.00",
    vat: "130.50",
    sellerReceives: "56,999.50",
    inspectionHours: 24,
    acceptancePoints: ["Storage is 128 GB", "Screen has no cracks", "Battery health is above 85%"],
    confirmed: [],
  };
}

/** A short wait, as if the deal came from the API. */
const apiDelay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

export async function getDeal(id: string): Promise<Deal> {
  await apiDelay();
  const deal = deals.get(id) ?? fresh(id);
  deals.set(id, deal);
  return deal;
}

export async function confirmPoint(id: string, point: string): Promise<Deal> {
  const deal = await getDeal(id);
  const known = KEY_POINTS.find((p) => p === point);
  if (known === undefined || deal.confirmed.includes(known)) return deal;
  const next = { ...deal, confirmed: [...deal.confirmed, known] };
  deals.set(id, next);
  return next;
}

export async function acceptTerms(id: string): Promise<Deal> {
  const deal = await getDeal(id);
  if (deal.confirmed.length !== KEY_POINTS.length) return deal;
  const next: Deal = { ...deal, state: "AGREED" };
  deals.set(id, next);
  return next;
}

/** For the measuring script: puts a deal back to the start. */
export function resetDeal(id: string): void {
  deals.delete(id);
}
