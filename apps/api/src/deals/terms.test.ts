import { PLACEHOLDER_RULE_SET as rules } from "@escrow/domain";
import { describe, expect, it } from "vitest";
import { canonicalTerms, fingerprint, type Terms, termsChecks, termsProblems } from "./terms.js";

const NOW = Date.UTC(2026, 10, 29, 9, 0, 0);

const terms = (change: Partial<Terms> = {}): Terms => ({
  category: "phone_electronics",
  item: { title: "Samsung Galaxy A54, 128 GB, black", condition: "Used, like new", included: "Charger and box" },
  price: { amount: "5800000", currency: "ETB" },
  feePayer: "seller",
  delivery: { method: "in_person_code", deadline: NOW + 3 * 86_400_000 },
  inspectionHours: 24,
  acceptancePoints: ["Storage is 128 GB", "Screen has no cracks"],
  returnRule: "return_for_refund",
  ...change,
});

describe("terms", () => {
  it("accepts complete terms", () => {
    expect(termsProblems(terms(), rules, NOW)).toEqual([]);
    expect(termsProblems(terms({ item: { title: "Logo design", condition: "New", included: "" } }), rules, NOW)).toEqual([]);
  });

  const cases: readonly [name: string, change: Partial<Terms>, problem: string][] = [
    ["an unknown category", { category: "weapons" as Terms["category"] }, "category is not known"],
    ["an empty title", { item: { title: "  ", condition: "New", included: "" } }, "item title must be 1 to 120 characters"],
    ["a title that is too long", { item: { title: "x".repeat(121), condition: "New", included: "" } }, "item title must be 1 to 120 characters"],
    ["an empty condition", { item: { title: "Phone", condition: "", included: "" } }, "item condition must be 1 to 60 characters"],
    [
      "too much in the included list",
      { item: { title: "Phone", condition: "New", included: "x".repeat(301) } },
      "included items must be at most 300 characters",
    ],
    ["a price that is not a number", { price: { amount: "58,000", currency: "ETB" } }, "price is not a valid amount"],
    ["a price in an unknown currency", { price: { amount: "100", currency: "USD" } }, "price is not a valid amount"],
    ["an unknown fee payer", { feePayer: "nobody" as Terms["feePayer"] }, "fee payer is not known"],
    ["an unknown delivery method", { delivery: { method: "drone" as Terms["delivery"]["method"], deadline: NOW + 1 } }, "delivery method is not known"],
    ["a deadline that has passed", { delivery: { method: "shipped", deadline: NOW } }, "delivery deadline must be in the future"],
    ["a deadline that is not a whole instant", { delivery: { method: "shipped", deadline: Number.NaN } }, "delivery deadline must be in the future"],
    ["a checking time of zero", { inspectionHours: 0 }, "checking time must be 1 to 168 whole hours"],
    ["a checking time beyond the longest allowed", { inspectionHours: 169 }, "checking time must be 1 to 168 whole hours"],
    ["no acceptance points", { acceptancePoints: [] }, "there must be 1 to 12 acceptance points"],
    ["too many acceptance points", { acceptancePoints: Array.from({ length: 13 }, (_, n) => `Point ${n}`) }, "there must be 1 to 12 acceptance points"],
    ["an empty acceptance point", { acceptancePoints: ["Works", " "] }, "each acceptance point must be 1 to 140 characters"],
    ["an acceptance point that is too long", { acceptancePoints: ["x".repeat(141)] }, "each acceptance point must be 1 to 140 characters"],
    ["the same acceptance point twice", { acceptancePoints: ["Screen has no cracks", "screen has no cracks "] }, "acceptance points must not repeat"],
    ["an unknown return rule", { returnRule: "maybe" as Terms["returnRule"] }, "return rule is not known"],
  ];

  it.each(cases)("reports %s", (_name, change, problem) => {
    expect(termsProblems(terms(change), rules, NOW)).toContain(problem);
  });

  it("gives each mistake a code and the numbers its words need, beside the English", () => {
    const found = termsChecks(terms({ inspectionHours: 0, acceptancePoints: [] }), rules, NOW);
    expect(found).toContainEqual({ code: "CHECKING_TIME", text: "checking time must be 1 to 168 whole hours", min: 1, max: 168 });
    expect(found).toContainEqual({ code: "POINTS_COUNT", text: "there must be 1 to 12 acceptance points", min: 1, max: 12 });
    // Every English sentence has its code, and no code is used for two of them.
    const all = cases.flatMap(([, change]) => termsChecks(terms(change), rules, NOW));
    const byText = new Map(all.map((check) => [check.text, check.code]));
    expect(new Set(byText.values()).size).toBe(byText.size);
  });

  it("keeps only the known fields, in a fixed order", () => {
    const withExtra = { ...terms(), note: "pay me outside the app" } as Terms;
    expect(canonicalTerms(withExtra)).toEqual(canonicalTerms(terms()));
    expect(Object.keys(canonicalTerms(terms()) as object)).toEqual([
      "category",
      "item",
      "price",
      "feePayer",
      "delivery",
      "inspectionHours",
      "acceptancePoints",
      "returnRule",
    ]);
  });

  it("gives the same fingerprint to the same terms and a different one when any term changes", () => {
    const base = fingerprint(terms());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint({ ...terms(), returnRule: "return_for_refund", category: "phone_electronics" })).toBe(base);
    const changes: Partial<Terms>[] = [
      { price: { amount: "5800001", currency: "ETB" } },
      { feePayer: "buyer" },
      { inspectionHours: 25 },
      { acceptancePoints: ["Screen has no cracks", "Storage is 128 GB"] },
      { delivery: { method: "shipped", deadline: NOW + 3 * 86_400_000 } },
      { item: { title: "Samsung Galaxy A54, 256 GB, black", condition: "Used, like new", included: "Charger and box" } },
      { returnRule: "no_returns" },
    ];
    for (const change of changes) expect(fingerprint(terms(change))).not.toBe(base);
  });
});
