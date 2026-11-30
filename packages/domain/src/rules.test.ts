import { describe, expect, it } from "vitest";
import { type Currency, MAX_AMOUNT } from "./money.js";
import { historyProblems, PLACEHOLDER_RULE_SET, type RuleSet, ruleSetAt, ruleSetProblems, ruleSetVersion } from "./rules.js";
import { type Mutable, variant } from "./test-helpers.js";

const signed = (change: (draft: Mutable<RuleSet>) => void = () => {}): RuleSet =>
  variant((r) => {
    r.signedOff = { by: "staff-1", at: 1_000 };
    change(r);
  });

describe("the placeholder rule set", () => {
  it("is sound", () => {
    expect(ruleSetProblems(PLACEHOLDER_RULE_SET)).toEqual([]);
  });

  it("is not signed off, so it can never be used with real money", () => {
    expect(PLACEHOLDER_RULE_SET.signedOff).toBeNull();
    expect(ruleSetAt([PLACEHOLDER_RULE_SET], 10, "live")).toEqual({ ok: false, error: { code: "NOT_SIGNED_OFF", version: 1 } });
  });

  it("gives the lowest level no way to move money", () => {
    expect(PLACEHOLDER_RULE_SET.limits.byLevel.L0).toEqual({ maxDeal: 0n, daily: 0n, monthly: 0n });
  });
});

describe("the rule set checker", () => {
  const cases: readonly [name: string, change: (draft: Mutable<RuleSet>) => void, problem: string][] = [
    [
      "version zero",
      (r) => {
        r.version = 0;
      },
      "version must be a whole number from 1",
    ],
    [
      "a fractional version",
      (r) => {
        r.version = 1.5;
      },
      "version must be a whole number from 1",
    ],
    [
      "an unknown currency",
      (r) => {
        r.currency = "USD" as Currency;
      },
      "currency is not known",
    ],
    [
      "a start before time began",
      (r) => {
        r.effectiveFrom = -1;
      },
      "effectiveFrom is not a valid instant",
    ],
    [
      "a sign-off with no name",
      (r) => {
        r.signedOff = { by: "  ", at: 5 };
      },
      "sign-off has no name",
    ],
    [
      "a sign-off with no time",
      (r) => {
        r.signedOff = { by: "staff-1", at: Number.NaN };
      },
      "sign-off has no valid time",
    ],
    [
      "no fee bands",
      (r) => {
        r.fees.bands = [];
      },
      "fee table has no bands",
    ],
    [
      "a fee rate above 100%",
      (r) => {
        r.fees.bands = [{ upTo: null, basisPoints: 10_001n }];
      },
      "fee band 1 has a rate outside 0% to 100%",
    ],
    [
      "a negative fee rate",
      (r) => {
        r.fees.bands = [{ upTo: null, basisPoints: -1n }];
      },
      "fee band 1 has a rate outside 0% to 100%",
    ],
    [
      "a last band with an upper edge",
      (r) => {
        r.fees.bands = [{ upTo: 500n, basisPoints: 100n }];
      },
      "the last fee band must have no upper edge",
    ],
    [
      "an open band in the middle",
      (r) => {
        r.fees.bands = [
          { upTo: null, basisPoints: 100n },
          { upTo: null, basisPoints: 50n },
        ];
      },
      "fee band 1 has no upper edge but is not the last",
    ],
    [
      "bands out of order",
      (r) => {
        r.fees.bands = [
          { upTo: 500n, basisPoints: 100n },
          { upTo: 500n, basisPoints: 80n },
          { upTo: null, basisPoints: 50n },
        ];
      },
      "fee band 2 does not start above the band before it",
    ],
    [
      "a first band ending at zero",
      (r) => {
        r.fees.bands = [
          { upTo: 0n, basisPoints: 100n },
          { upTo: null, basisPoints: 50n },
        ];
      },
      "fee band 1 does not start above the band before it",
    ],
    [
      "a band edge beyond the largest amount",
      (r) => {
        r.fees.bands = [
          { upTo: MAX_AMOUNT + 1n, basisPoints: 100n },
          { upTo: null, basisPoints: 50n },
        ];
      },
      "fee band 1 does not start above the band before it",
    ],
    [
      "a negative minimum fee",
      (r) => {
        r.fees.minimum = -1n;
      },
      "minimum fee is not a valid amount",
    ],
    [
      "a maximum fee beyond the largest amount",
      (r) => {
        r.fees.maximum = MAX_AMOUNT + 1n;
      },
      "maximum fee is not a valid amount",
    ],
    [
      "a maximum fee below the minimum",
      (r) => {
        r.fees.maximum = r.fees.minimum - 1n;
      },
      "maximum fee is below the minimum fee",
    ],
    [
      "a VAT rate above 100%",
      (r) => {
        r.fees.vatBasisPoints = 10_001n;
      },
      "VAT rate is outside 0% to 100%",
    ],
    [
      "a smallest deal of zero",
      (r) => {
        r.limits.minDeal = 0n;
      },
      "smallest deal must be above zero",
    ],
    [
      "a negative smallest deal",
      (r) => {
        r.limits.minDeal = -5n;
      },
      "smallest deal is not a valid amount",
    ],
    [
      "a deal limit above the daily limit",
      (r) => {
        r.limits.byLevel.L1.maxDeal = r.limits.byLevel.L1.daily + 1n;
      },
      "L1 limits must rise from deal to day to month",
    ],
    [
      "a daily limit above the monthly limit",
      (r) => {
        r.limits.byLevel.B1.daily = r.limits.byLevel.B1.monthly + 1n;
      },
      "B1 limits must rise from deal to day to month",
    ],
    [
      "a negative limit",
      (r) => {
        r.limits.byLevel.L2.maxDeal = -1n;
      },
      "L2 largest deal is not a valid amount",
    ],
    [
      "a daily limit beyond the largest amount",
      (r) => {
        r.limits.byLevel.B2.daily = MAX_AMOUNT + 1n;
      },
      "B2 daily limit is not a valid amount",
    ],
    [
      "a monthly limit beyond the largest amount",
      (r) => {
        r.limits.byLevel.B2.monthly = MAX_AMOUNT + 1n;
      },
      "B2 monthly limit is not a valid amount",
    ],
    [
      "money for the unverified level",
      (r) => {
        r.limits.byLevel.L0 = { maxDeal: 1n, daily: 1n, monthly: 1n };
      },
      "L0 must not be able to move money",
    ],
    [
      "a daily allowance for the unverified level",
      (r) => {
        r.limits.byLevel.L0.daily = 1n;
      },
      "L0 must not be able to move money",
    ],
    [
      "a monthly allowance for the unverified level",
      (r) => {
        r.limits.byLevel.L0.monthly = 1n;
      },
      "L0 must not be able to move money",
    ],
    [
      "a category ceiling below the smallest deal",
      (r) => {
        r.limits.categoryMaxDeal.vehicle = 1n;
      },
      "vehicle ceiling is below the smallest deal",
    ],
    [
      "a negative category ceiling",
      (r) => {
        r.limits.categoryMaxDeal.other = -1n;
      },
      "other ceiling is below the smallest deal",
    ],
    [
      "an acceptance window of zero",
      (r) => {
        r.timers.acceptanceHours = 0;
      },
      "acceptance window must be a whole number of hours above zero",
    ],
    [
      "a fractional funding window",
      (r) => {
        r.timers.fundingHours = 1.5;
      },
      "funding window must be a whole number of hours above zero",
    ],
    [
      "a payment grace of zero",
      (r) => {
        r.timers.paymentGraceMinutes = 0;
      },
      "payment grace must be a whole number of minutes from 1 to 240",
    ],
    [
      "a payment grace of more than four hours",
      (r) => {
        r.timers.paymentGraceMinutes = 241;
      },
      "payment grace must be a whole number of minutes from 1 to 240",
    ],
    [
      "a shortest checking time of zero",
      (r) => {
        r.timers.inspection.minHours = 0;
      },
      "shortest checking time must be a whole number of hours above zero",
    ],
    [
      "a default checking time above the longest",
      (r) => {
        r.timers.inspection.defaultHours = 500;
      },
      "checking time must rise from shortest to default to longest",
    ],
    [
      "a shortest checking time above the default",
      (r) => {
        r.timers.inspection.minHours = 100;
      },
      "checking time must rise from shortest to default to longest",
    ],
    [
      "a longest checking time of zero",
      (r) => {
        r.timers.inspection.maxHours = 0;
      },
      "longest checking time must be a whole number of hours above zero",
    ],
    [
      "a negative approval threshold",
      (r) => {
        r.review.payoutApprovalAbove = -1n;
      },
      "payout approval threshold is not a valid amount",
    ],
    [
      "a negative delay threshold",
      (r) => {
        r.review.payoutDelayAbove = -1n;
      },
      "payout delay threshold is not a valid amount",
    ],
    [
      "a payout delay of zero",
      (r) => {
        r.review.payoutDelayHours = 0;
      },
      "payout delay must be a whole number of hours above zero",
    ],
    [
      "a negative launch cap",
      (r) => {
        r.launchCaps.perDeal = -1n;
      },
      "launch cap per deal is not a valid amount",
    ],
    [
      "a launch cap below the smallest deal",
      (r) => {
        r.launchCaps.perDeal = 1n;
      },
      "launch cap per deal is below the smallest deal",
    ],
    [
      "a deal cap above the day cap",
      (r) => {
        r.launchCaps.perDay = r.launchCaps.perDeal - 1n;
      },
      "launch cap per deal is above the cap per day",
    ],
    [
      "a day cap beyond the largest amount",
      (r) => {
        r.launchCaps.perDay = MAX_AMOUNT + 1n;
      },
      "launch cap per day is not a valid amount",
    ],
    [
      "no payout hold after a new device",
      (r) => {
        r.review.newDeviceHoldHours = 0;
      },
      "payout hold after a new device must be a whole number of hours above zero",
    ],
    [
      "a negotiation time of zero",
      (r) => {
        r.dispute.negotiationHours = 0;
      },
      "negotiation time must be a whole number of hours above zero",
    ],
    [
      "a fractional appeal time",
      (r) => {
        r.dispute.appealHours = 0.5;
      },
      "appeal time must be a whole number of hours above zero",
    ],
    [
      "a minimum fee that eats the smallest deal",
      (r) => {
        r.fees.minimum = r.limits.minDeal;
      },
      "fee and VAT on the smallest deal take the whole price",
    ],
    [
      "a fee and VAT that together equal the smallest deal",
      (r) => {
        r.limits.minDeal = 2_300n;
        r.fees.minimum = 2_000n; // VAT at 15% is 300, so nothing is left for the seller
      },
      "fee and VAT on the smallest deal take the whole price",
    ],
  ];

  it.each(cases)("reports %s", (_name, change, problem) => {
    expect(ruleSetProblems(variant(change))).toContain(problem);
  });

  it("accepts a rule set with no maximum fee, a category ceiling and a sign-off", () => {
    const rules = signed((r) => {
      r.fees.maximum = null;
      r.limits.categoryMaxDeal.vehicle = r.limits.minDeal;
    });
    expect(ruleSetProblems(rules)).toEqual([]);
  });

  it("does not run the smallest-deal fee check on a table that is already broken", () => {
    const broken = variant((r) => {
      r.fees.bands = [
        { upTo: 900n, basisPoints: 100n },
        { upTo: 500n, basisPoints: 20_000n },
        { upTo: null, basisPoints: 50n },
      ];
    });
    expect(() => ruleSetProblems(broken)).not.toThrow();
    expect(ruleSetProblems(broken).length).toBeGreaterThan(0);
  });
});

describe("the version history", () => {
  const v1 = signed();
  const v2 = signed((r) => {
    r.version = 2;
    r.effectiveFrom = 5_000;
  });
  const v3draft = variant((r) => {
    r.version = 3;
    r.effectiveFrom = 9_000;
  });

  it("is sound when each version appears once and starts after the one before", () => {
    expect(historyProblems([v2, v1, v3draft])).toEqual([]);
    expect(historyProblems([])).toEqual([]);
  });

  it("reports a version that appears twice", () => {
    expect(historyProblems([v1, v2, v2])).toEqual(["version 2 appears twice"]);
  });

  it("reports a later version that does not start later", () => {
    const early = signed((r) => {
      r.version = 2;
      r.effectiveFrom = 0;
    });
    expect(historyProblems([v1, early])).toEqual(["version 2 does not start after version 1"]);
  });

  it("reports the mistakes inside each version", () => {
    const bad = signed((r) => {
      r.version = 2;
      r.effectiveFrom = 5_000;
      r.limits.minDeal = 0n;
    });
    expect(historyProblems([v1, bad])).toEqual(["version 2: smallest deal must be above zero"]);
  });

  it("gives a new deal the newest version already in force", () => {
    expect(ruleSetAt([v1, v2, v3draft], 4_999, "live")).toEqual({ ok: true, value: v1 });
    expect(ruleSetAt([v2, v1, v3draft], 5_000, "live")).toEqual({ ok: true, value: v2 });
    expect(ruleSetAt([v1, v2], 99_999, "live")).toEqual({ ok: true, value: v2 });
  });

  it("has no rule set before the first one starts, or when there are none", () => {
    const later = signed((r) => {
      r.effectiveFrom = 100;
    });
    expect(ruleSetAt([later], 99, "test")).toEqual({ ok: false, error: { code: "NO_RULE_SET" } });
    expect(ruleSetAt([], 99, "test")).toEqual({ ok: false, error: { code: "NO_RULE_SET" } });
  });

  it("in live mode refuses an unsigned version instead of falling back to an older one", () => {
    expect(ruleSetAt([v1, v2, v3draft], 9_000, "live")).toEqual({ ok: false, error: { code: "NOT_SIGNED_OFF", version: 3 } });
    expect(ruleSetAt([v1, v2, v3draft], 9_000, "test")).toEqual({ ok: true, value: v3draft });
  });

  it("never hands out an unsound rule set, in either mode", () => {
    const bad = signed((r) => {
      r.limits.minDeal = 0n;
    });
    for (const mode of ["test", "live"] as const) {
      expect(ruleSetAt([bad], 10, mode)).toEqual({
        ok: false,
        error: { code: "INVALID_RULE_SET", version: 1, problems: ["smallest deal must be above zero"] },
      });
    }
  });

  it("finds the version an existing deal was created under, even after newer ones start", () => {
    expect(ruleSetVersion([v1, v2, v3draft], 1, "live")).toEqual({ ok: true, value: v1 });
    expect(ruleSetVersion([v1, v2, v3draft], 3, "test")).toEqual({ ok: true, value: v3draft });
    expect(ruleSetVersion([v1, v2, v3draft], 3, "live")).toEqual({ ok: false, error: { code: "NOT_SIGNED_OFF", version: 3 } });
    expect(ruleSetVersion([v1, v2], 7, "test")).toEqual({ ok: false, error: { code: "NO_RULE_SET" } });
  });
});
