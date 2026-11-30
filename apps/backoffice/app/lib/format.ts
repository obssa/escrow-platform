import { formatMoney, fromJson } from "@escrow/domain";

/**
 * Amounts and dates as staff read them. The staff views give amounts as whole santim in a string; they are turned into
 * birr only through the Money type, never through a floating-point number. Dates are shown in both calendars, Addis
 * Ababa time (docs/05, principle 10).
 */

/** "ETB 58,000.00" from whole santim as a string. A dash for anything unreadable, never a wrong number. */
export function birr(santim: unknown): string {
  if (typeof santim !== "string") return "—";
  const money = fromJson({ amount: santim, currency: "ETB" });
  return money.ok ? formatMoney(money.value) : "—";
}

/** The same for an amount the API gives with its currency ({ amount, currency }). */
export function birrOf(value: unknown): string {
  if (typeof value !== "object" || value === null) return "—";
  const { amount, currency } = value as { amount?: unknown; currency?: unknown };
  if (typeof amount !== "string" || typeof currency !== "string") return "—";
  const money = fromJson({ amount, currency });
  return money.ok ? formatMoney(money.value) : "—";
}

const gregorian = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Africa/Addis_Ababa",
});
const ethiopian = new Intl.DateTimeFormat("en-GB-u-ca-ethiopic", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Addis_Ababa" });

/** "30 Nov 2026, 10:00 · 21 Hidar 2019". A dash when there is no time. */
export function when(at: unknown): string {
  if (typeof at !== "number" || !Number.isFinite(at)) return "—";
  const date = new Date(at);
  // The era name ("AM", Amete Mihret) is left out: next to a time it reads as "morning".
  const ethiopianDate = ethiopian
    .formatToParts(date)
    .filter((part) => part.type !== "era")
    .map((part) => part.value)
    .join("")
    .trim();
  return `${gregorian.format(date)} · ${ethiopianDate}`;
}

/** A value from a staff view as text: a dash for nothing, the text itself otherwise. */
export function text(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  return typeof value === "string" ? value : JSON.stringify(value);
}
