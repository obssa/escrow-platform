import { describe, expect, it } from "vitest";
import {
  addisDay,
  csvField,
  csvOf,
  dealsCsv,
  decimalOf,
  exportFileName,
  exportKindOf,
  mayExport,
  movementsCsv,
  netOf,
  periodOf,
  presetPeriod,
  stamp,
} from "./statement.js";

/** Statements (R3 step 7): periods, amounts and the CSV files. */

describe("a period", () => {
  it("is real days in Addis Ababa, the first not after the last, at most a year", () => {
    expect(periodOf("2026-12-01", "2026-12-31")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(periodOf("2026-01-01", "2027-01-01")).not.toBeNull();
    for (const [from, to] of [
      ["2026-01-01", "2027-01-02"],
      ["2026-12-02", "2026-12-01"],
      ["2026-02-30", "2026-03-01"],
      ["2026-12-1", "2026-12-02"],
      [null, "2026-12-02"],
      ["2026-12-01", null],
    ] as const)
      expect(periodOf(from, to)).toBeNull();
  });

  it("has the usual choices, by the day in Addis Ababa", () => {
    // 21:30 UTC on 31 Dec is already 1 Jan in Addis Ababa.
    const newYear = Date.UTC(2026, 11, 31, 21, 30);
    expect(addisDay(newYear)).toBe("2027-01-01");
    expect(presetPeriod("thisMonth", newYear)).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    expect(presetPeriod("lastMonth", newYear)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(presetPeriod("thisYear", newYear)).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    const march = Date.UTC(2028, 2, 15, 9);
    expect(presetPeriod("lastMonth", march)).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(presetPeriod("thisMonth", march)).toEqual({ from: "2028-03-01", to: "2028-03-15" });
  });
});

describe("amounts", () => {
  it("are written from whole santim digit by digit, never through a float", () => {
    expect(decimalOf("950000")).toBe("9500.00");
    expect(decimalOf("5")).toBe("0.05");
    expect(decimalOf("0")).toBe("0.00");
    expect(decimalOf("-1205")).toBe("-12.05");
    expect(decimalOf("90071992547409931")).toBe("900719925474099.31");
    for (const bad of ["", "1.5", "1e5", "abc", "--1"]) expect(decimalOf(bad)).toBeNull();
  });

  it("leave on each account its credits less its debits", () => {
    expect(netOf({ account: "deal_held", debit: "300", credit: "1000" })).toBe("700");
    expect(netOf({ account: "deal_held", debit: "1000", credit: "1000" })).toBe("0");
  });
});

describe("the CSV files", () => {
  it("quote what needs quoting and never let a field run as a formula", () => {
    expect(csvField("Phone")).toBe("Phone");
    expect(csvField('A "good" one, boxed')).toBe('"A ""good"" one, boxed"');
    expect(csvField("two\nlines")).toBe('"two\nlines"');
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    // After spaces some importers trim, after a line break, or in full-width forms (review of #134).
    expect(csvField("  =HYPERLINK(1)")).toBe("'  =HYPERLINK(1)");
    expect(csvField("\n=1+1")).toBe(`"'\n=1+1"`);
    for (const sign of ["＝", "＋", "－", "＠"]) expect(csvField(`${sign}1`)).toBe(`'${sign}1`);
    expect(csvField("Itel A70 - 64 GB")).toBe("Itel A70 - 64 GB");
    expect(csvField("+1")).toBe("'+1");
    expect(csvField("-1")).toBe("'-1");
    expect(csvField("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvField("\tx")).toBe("'\tx");
    expect(csvField("=1,2")).toBe('"\'=1,2"');
    expect(csvOf([["a", "b"], ["c"]])).toBe("﻿a,b\r\nc\r\n");
  });

  it("write the deals, one line each, with their amounts in birr", () => {
    const text = dealsCsv(
      [
        {
          id: "d1",
          createdAt: Date.UTC(2026, 11, 3, 11, 5),
          state: "COMPLETED",
          title: "=cmd",
          price: "950000",
          buyerPays: "950000",
          sellerFee: "21850",
          sellerReceives: "928150",
          paymentLinkId: null,
        },
      ],
      { headings: ["Date", "Deal", "State", "Item", "Price", "Buyer pays", "Fee", "You receive", "Link"], state: (s) => s.toLowerCase() },
    );
    expect(text.split("\r\n")).toEqual([
      "﻿Date,Deal,State,Item,Price,Buyer pays,Fee,You receive,Link",
      "2026-12-03 14:05,d1,completed,'=cmd,9500.00,9500.00,218.50,9281.50,",
      "",
    ]);
  });

  it("write the movements, each amount under debit or credit", () => {
    const text = movementsCsv(
      [
        { at: Date.UTC(2026, 11, 3, 9), entry: "7", dealId: "d1", event: "funding_confirmed", account: "deal_held", direction: "credit", amount: "950000" },
        { at: Date.UTC(2026, 11, 3, 10), entry: "8", dealId: "d1", event: "release_decided", account: "deal_held", direction: "debit", amount: "950000" },
      ],
      { headings: ["Date", "Entry", "Deal", "Event", "Account", "Debit", "Credit"], event: (e) => `E:${e}`, account: (a) => `A:${a}` },
    );
    expect(text.split("\r\n").slice(1, 3)).toEqual([
      "2026-12-03 12:00,7,d1,E:funding_confirmed,A:deal_held,,9500.00",
      "2026-12-03 13:00,8,d1,E:release_decided,A:deal_held,9500.00,",
    ]);
  });

  it("are named by what they hold and their period; times are Addis Ababa's", () => {
    expect(exportFileName("deals", "2026-12-01", "2026-12-31")).toBe("statement-deals-2026-12-01-to-2026-12-31.csv");
    expect(stamp(Date.UTC(2026, 11, 31, 22))).toBe("2027-01-01 01:00");
    expect(exportKindOf("movements")).toBe("movements");
    expect(exportKindOf("people")).toBeNull();
  });
});

describe("who may export", () => {
  it("is an owner, admin or finance member, as the API decides", () => {
    expect(["owner", "admin", "finance", "developer", "viewer"].map(mayExport)).toEqual([true, true, true, false, false]);
  });
});
