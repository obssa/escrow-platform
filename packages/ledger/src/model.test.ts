import { type Money, unwrap } from "@escrow/domain";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../test/db.js";
import { accounts } from "./accounts.js";
import { balanceOf, checkLedger, customerLiabilities } from "./checks.js";
import { credit, debit, type Entry } from "./entry.js";
import { fundingConfirmed, payoutConfirmed, payoutFailed, payoutSubmitted, refundConfirmed, refundFailed, refundSubmitted, releaseDecided } from "./events.js";
import { post } from "./post.js";

/**
 * Model-based test (docs/03, section 10).
 *
 * fast-check invents sequences of money events, including ones that must be refused. Each is sent
 * to the real database and to a few lines of plain arithmetic below (the model). After every single
 * step the two must agree and every standing check must pass.
 */

const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });

const OPS = ["fund", "release", "overdraw", "payoutSubmit", "payoutConfirm", "payoutFail", "refund", "refundConfirm", "refundFail", "replay"] as const;
type Op = (typeof OPS)[number];

interface Step {
  readonly op: Op;
  readonly holding: number;
  readonly amount: bigint;
  readonly charge: bigint;
}

interface Transfer {
  readonly id: string;
  readonly amount: bigint;
}

interface Holding {
  readonly id: string;
  held: bigint;
  payable: bigint;
  /** The amount taken out by the first release, once there has been one. */
  releasedWith: bigint | null;
  readonly payouts: Transfer[];
  readonly refunds: Transfer[];
}

const step = fc.record({
  op: fc.constantFrom<Op>(...OPS, "fund", "fund", "release", "payoutSubmit", "refund"),
  holding: fc.integer({ min: 0, max: 2 }),
  amount: fc.bigInt({ min: 1n, max: 5_000_000n }),
  charge: fc.bigInt({ min: 0n, max: 500n }),
});

describe("any sequence of money events", () => {
  let db: TestDatabase;
  let run = 0;
  let serial = 0;
  const happened = new Set<Op>();
  // Shared accounts and totals build up across every sequence, because the journal is never emptied.
  const totals = { fees: 0n, vat: 0n, charges: 0n, liabilities: 0n };

  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  const next = (prefix: string): string => `${prefix}_${++serial}`;

  async function play(steps: readonly Step[]): Promise<void> {
    run += 1;
    const provider = `prov_${run}`;
    let atProvider = 0n;
    let last: Entry | undefined;
    const holdings: Holding[] = [0, 1, 2].map((n) => ({ id: `h_${run}_${n}`, held: 0n, payable: 0n, releasedWith: null, payouts: [], refunds: [] }));

    const write = async (op: Op, entry: Entry): Promise<void> => {
      expect(unwrap(await post(db.app, entry)).created).toBe(true);
      last = entry;
      happened.add(op);
    };

    for (const s of steps) {
      const h = holdings[s.holding];
      if (h === undefined) throw new Error("no such holding");

      switch (s.op) {
        case "fund": {
          const charge = s.charge % (s.amount + 1n);
          await write(
            s.op,
            unwrap(fundingConfirmed({ paymentId: next("pay"), holdingId: h.id, provider, paid: santim(s.amount), providerCharge: santim(charge) })),
          );
          h.held += s.amount;
          atProvider += s.amount - charge;
          totals.charges += charge;
          totals.liabilities += s.amount;
          break;
        }
        case "release": {
          const fee = (h.held * 150n) / 10_000n;
          const vat = (fee * 15n) / 100n;
          const seller = h.held - fee - vat;
          const built = releaseDecided({ holdingId: h.id, held: santim(h.held), sellerReceives: santim(seller), fee: santim(fee), vat: santim(vat) });
          if (h.held === 0n) {
            expect(built.ok).toBe(false);
            break;
          }
          const result = await post(db.app, unwrap(built));
          if (h.releasedWith === null) {
            expect(unwrap(result).created).toBe(true);
            last = unwrap(built);
            happened.add(s.op);
            h.releasedWith = h.held;
            h.payable += seller;
            h.held = 0n;
            totals.fees += fee;
            totals.vat += vat;
            totals.liabilities -= fee + vat;
          } else if (h.releasedWith === h.held) {
            // The same release again: recognised and not written a second time.
            expect(unwrap(result).created).toBe(false);
          } else {
            expect(result).toEqual({ ok: false, error: { code: "KEY_REUSED" } });
          }
          break;
        }
        case "overdraw": {
          const tooMuch = santim(h.held + s.amount);
          const entry: Entry = {
            idempotencyKey: next("overdraw"),
            event: "release_decided",
            reference: h.id,
            postings: [debit(accounts.dealHeld(h.id), tooMuch), credit(accounts.sellerPayable(h.id), tooMuch)],
          };
          expect(await post(db.app, entry)).toEqual({ ok: false, error: { code: "INSUFFICIENT_BALANCE" } });
          happened.add(s.op);
          break;
        }
        case "payoutSubmit": {
          const id = next("po");
          const built = payoutSubmitted({ holdingId: h.id, payoutId: id, attempt: 1, amount: santim(h.payable) });
          if (h.payable === 0n) {
            expect(built.ok).toBe(false);
            break;
          }
          await write(s.op, unwrap(built));
          h.payouts.push({ id, amount: h.payable });
          h.payable = 0n;
          break;
        }
        case "payoutConfirm": {
          const payout = h.payouts.shift();
          if (payout === undefined) break;
          await write(
            s.op,
            unwrap(payoutConfirmed({ payoutId: payout.id, holdingId: h.id, provider, amount: santim(payout.amount), providerCharge: santim(s.charge) })),
          );
          atProvider -= payout.amount + s.charge;
          totals.charges += s.charge;
          totals.liabilities -= payout.amount;
          break;
        }
        case "payoutFail": {
          const payout = h.payouts.shift();
          if (payout === undefined) break;
          await write(s.op, unwrap(payoutFailed({ holdingId: h.id, payoutId: payout.id, attempt: 1, amount: santim(payout.amount) })));
          h.payable += payout.amount;
          break;
        }
        case "refund": {
          const id = next("rf");
          const built = refundSubmitted({ holdingId: h.id, refundId: id, attempt: 1, amount: santim(h.held) });
          if (h.held === 0n) {
            expect(built.ok).toBe(false);
            break;
          }
          await write(s.op, unwrap(built));
          h.refunds.push({ id, amount: h.held });
          h.held = 0n;
          break;
        }
        case "refundConfirm": {
          const refund = h.refunds.shift();
          if (refund === undefined) break;
          await write(
            s.op,
            unwrap(refundConfirmed({ refundId: refund.id, holdingId: h.id, provider, amount: santim(refund.amount), providerCharge: santim(0n) })),
          );
          atProvider -= refund.amount;
          totals.liabilities -= refund.amount;
          break;
        }
        case "refundFail": {
          const refund = h.refunds.shift();
          if (refund === undefined) break;
          await write(s.op, unwrap(refundFailed({ holdingId: h.id, refundId: refund.id, attempt: 1, amount: santim(refund.amount) })));
          h.held += refund.amount;
          break;
        }
        case "replay": {
          if (last === undefined) break;
          expect(unwrap(await post(db.app, last)).created).toBe(false);
          happened.add(s.op);
          break;
        }
      }

      // After every step: the database agrees with the model, and every standing check passes.
      expect(await balanceOf(db.app, accounts.dealHeld(h.id))).toBe(h.held);
      expect(await balanceOf(db.app, accounts.sellerPayable(h.id))).toBe(h.payable);
      for (const payout of h.payouts) expect(await balanceOf(db.app, accounts.payoutInTransit(payout.id))).toBe(payout.amount);
      for (const refund of h.refunds) expect(await balanceOf(db.app, accounts.refundInTransit(refund.id))).toBe(refund.amount);
      const check = await checkLedger(db.app);
      expect(check, `after ${s.op}`).toEqual({
        ok: true,
        unbalancedEntries: [],
        trialBalanceDifference: 0n,
        negativeBalances: [],
        drift: [],
        tamperedEntries: [],
        chartProblems: [],
      });
    }

    // At the end of the sequence: the shared accounts and the total owed to customers also agree.
    expect(await balanceOf(db.app, accounts.providerBalance(provider))).toBe(atProvider);
    expect(await balanceOf(db.app, accounts.feeRevenue)).toBe(totals.fees);
    expect(await balanceOf(db.app, accounts.vatPayable)).toBe(totals.vat);
    expect(await balanceOf(db.app, accounts.providerCharges)).toBe(totals.charges);
    expect(await customerLiabilities(db.app)).toBe(totals.liabilities);
  }

  it("a fixed sequence through every kind of step", async () => {
    const at = (op: Op, holding = 0, amount = 100_000n, charge = 0n): Step => ({ op, holding, amount, charge });
    await play([
      at("fund", 0, 1_000_000n, 15_000n),
      at("replay"),
      at("overdraw"),
      at("release"),
      at("release"),
      at("payoutSubmit"),
      at("payoutFail"),
      at("payoutSubmit"),
      at("payoutConfirm", 0, 1n, 250n),
      at("fund", 1, 400_000n),
      at("refund", 1),
      at("refundFail", 1),
      at("refund", 1),
      at("refundConfirm", 1),
      at("fund", 0, 1_000_000n),
      at("release"),
      at("fund", 0, 5n),
      at("release"),
      at("release", 2),
      at("payoutSubmit", 2),
      at("refund", 2),
      at("payoutConfirm", 2),
      at("payoutFail", 2),
      at("refundConfirm", 2),
      at("refundFail", 2),
    ]);
    expect([...happened].sort()).toEqual([...OPS].sort());
  });

  it("random sequences: the database equals the model and every check passes after each step", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), play), { numRuns: 50 });
  });
});
