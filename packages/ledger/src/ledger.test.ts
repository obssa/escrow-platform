import { type Money, unwrap } from "@escrow/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, inTransaction, sqlStateOf, type TestDatabase } from "../test/db.js";
import { ACCOUNT_KINDS, accounts } from "./accounts.js";
import { balanceOf, checkCoverage, checkLedger, checkProviderBalance, customerLiabilities } from "./checks.js";
import { credit, debit, type Entry } from "./entry.js";
import {
  bufferToppedUp,
  fundingConfirmed,
  payoutConfirmed,
  payoutSubmitted,
  refundConfirmed,
  refundFailed,
  refundSubmitted,
  releaseDecided,
  returnSubmitted,
  unmatchedPayment,
  unmatchedReceipt,
} from "./events.js";
import { post } from "./post.js";

const santim = (amount: bigint): Money => ({ amount, currency: "ETB" });
const birr = (amount: bigint): Money => santim(amount * 100n);
const none = santim(0n);

/** A database for one describe block. */
function useDatabase(): () => TestDatabase {
  let db: TestDatabase | undefined;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  return () => {
    if (db === undefined) throw new Error("the test database is not ready");
    return db;
  };
}

const fund = (holdingId: string, paymentId: string, amount: Money, charge: Money = none): Entry =>
  unwrap(fundingConfirmed({ paymentId, holdingId, provider: "sim", paid: amount, providerCharge: charge }));

describe("one deal from payment to payout (the worked example in docs/03)", () => {
  const db = useDatabase();

  it("has the same chart of accounts in the database and in the code", async () => {
    const result = await db().app.query("SELECT kind, normal_side, per_subject, tracked, customer_liability FROM ledger.account_kinds ORDER BY kind");
    const inDatabase = Object.fromEntries(
      result.rows.map((r) => [r.kind, { normalSide: r.normal_side, perSubject: r.per_subject, tracked: r.tracked, customerLiability: r.customer_liability }]),
    );
    expect(inDatabase).toEqual(ACCOUNT_KINDS);
  });

  it("starts with clean books", async () => {
    expect(await checkLedger(db().app)).toEqual({
      ok: true,
      unbalancedEntries: [],
      trialBalanceDifference: 0n,
      negativeBalances: [],
      drift: [],
      tamperedEntries: [],
      chartProblems: [],
    });
    expect(await balanceOf(db().app, accounts.dealHeld("h_1"))).toBe(0n);
    expect(await customerLiabilities(db().app)).toBe(0n);
  });

  it("funding: 10,000.00 is held, 9,850.00 arrived and 150.00 is the provider's charge", async () => {
    const posted = unwrap(await post(db().app, fund("h_1", "pay_1", birr(10_000n), birr(150n))));
    expect(posted.created).toBe(true);
    expect(await balanceOf(db().app, accounts.dealHeld("h_1"))).toBe(1_000_000n);
    expect(await balanceOf(db().app, accounts.providerBalance("sim"))).toBe(985_000n);
    expect(await balanceOf(db().app, accounts.providerCharges)).toBe(15_000n);
  });

  it("release: the seller is owed 9,655.00, the fee is 300.00 and VAT is 45.00", async () => {
    const entry = unwrap(releaseDecided({ holdingId: "h_1", held: birr(10_000n), sellerReceives: birr(9_655n), fee: birr(300n), vat: birr(45n) }));
    unwrap(await post(db().app, entry));
    expect(await balanceOf(db().app, accounts.dealHeld("h_1"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.sellerPayable("h_1"))).toBe(965_500n);
    expect(await balanceOf(db().app, accounts.feeRevenue)).toBe(30_000n);
    expect(await balanceOf(db().app, accounts.vatPayable)).toBe(4_500n);
  });

  it("payout: submitted, then confirmed, and nothing is owed any more", async () => {
    unwrap(await post(db().app, unwrap(payoutSubmitted({ holdingId: "h_1", payoutId: "po_1", attempt: 1, amount: birr(9_655n) }))));
    expect(await balanceOf(db().app, accounts.sellerPayable("h_1"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.payoutInTransit("po_1"))).toBe(965_500n);
    expect(await customerLiabilities(db().app)).toBe(965_500n);

    unwrap(await post(db().app, unwrap(payoutConfirmed({ payoutId: "po_1", holdingId: "h_1", provider: "sim", amount: birr(9_655n), providerCharge: none }))));
    expect(await balanceOf(db().app, accounts.payoutInTransit("po_1"))).toBe(0n);
    expect(await customerLiabilities(db().app)).toBe(0n);
    // 9,850.00 arrived, 9,655.00 left: 195.00 stays, which is fee 300.00 + VAT 45.00 - provider charge 150.00.
    expect(await balanceOf(db().app, accounts.providerBalance("sim"))).toBe(19_500n);
  });

  it("ends with clean books and four entries", async () => {
    expect((await checkLedger(db().app)).ok).toBe(true);
    const counted = await db().app.query("SELECT count(*)::int AS entries FROM ledger.entries");
    expect(counted.rows[0].entries).toBe(4);
  });

  it("the provider's report must equal our record, allowing for known timing differences", async () => {
    expect(await checkProviderBalance(db().app, "sim", birr(195n))).toEqual({ ledger: 19_500n, reported: 19_500n, difference: 0n, matches: true });
    expect(await checkProviderBalance(db().app, "sim", birr(190n))).toEqual({ ledger: 19_500n, reported: 19_000n, difference: 500n, matches: false });
    // The provider has not yet shown 5.00 that the ledger already counts.
    expect((await checkProviderBalance(db().app, "sim", birr(190n), 500n)).matches).toBe(true);
  });
});

describe("refunds, top-ups, unmatched money and coverage", () => {
  const db = useDatabase();

  it("a refund that fails goes back to being held, and can be sent again", async () => {
    unwrap(await post(db().app, fund("h_r", "pay_r", birr(2_000n))));
    const step = { holdingId: "h_r", refundId: "rf_1", amount: birr(2_000n) };

    unwrap(await post(db().app, unwrap(refundSubmitted({ ...step, attempt: 1 }))));
    expect(await balanceOf(db().app, accounts.dealHeld("h_r"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.refundInTransit("rf_1"))).toBe(200_000n);

    unwrap(await post(db().app, unwrap(refundFailed({ ...step, attempt: 1 }))));
    expect(await balanceOf(db().app, accounts.dealHeld("h_r"))).toBe(200_000n);
    expect(await balanceOf(db().app, accounts.refundInTransit("rf_1"))).toBe(0n);

    unwrap(await post(db().app, unwrap(refundSubmitted({ ...step, attempt: 2 }))));
    unwrap(await post(db().app, unwrap(refundConfirmed({ refundId: "rf_1", holdingId: "h_r", provider: "sim", amount: birr(2_000n), providerCharge: none }))));
    expect(await balanceOf(db().app, accounts.refundInTransit("rf_1"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.providerBalance("sim"))).toBe(0n);
    expect((await checkLedger(db().app)).ok).toBe(true);
  });

  it("coverage: what the providers hold must be at least what we owe to customers", async () => {
    unwrap(await post(db().app, fund("h_c", "pay_c", birr(1_000n), birr(15n))));
    unwrap(await post(db().app, unwrap(unmatchedReceipt({ receiptId: "rc_1", provider: "sim", amount: birr(70n) }))));
    // Owed: 1,000.00 held + 70.00 unmatched. At the provider: 985.00 + 70.00. The provider's charge opened a gap of 15.00.
    expect(await customerLiabilities(db().app)).toBe(107_000n);
    expect(await checkCoverage(db().app, birr(1_055n))).toEqual({ liabilities: 107_000n, reported: 105_500n, covered: false, shortfall: 1_500n });

    // Our own buffer closes the gap.
    unwrap(await post(db().app, unwrap(bufferToppedUp({ transferId: "t_1", provider: "sim", amount: birr(500n) }))));
    expect(await balanceOf(db().app, accounts.operatingBuffer("sim"))).toBe(50_000n);
    expect(await balanceOf(db().app, accounts.providerBalance("sim"))).toBe(155_500n);
    expect(await checkCoverage(db().app, birr(1_555n))).toEqual({ liabilities: 107_000n, reported: 155_500n, covered: true, shortfall: 0n });
    expect((await checkLedger(db().app)).ok).toBe(true);
  });
});

describe("writing safely", () => {
  const db = useDatabase();

  const count = async (table: "entries" | "postings"): Promise<number> => {
    const result = await db().app.query(`SELECT count(*)::int AS n FROM ledger.${table}`);
    return result.rows[0].n;
  };

  it("posting the same event twice writes it once", async () => {
    const entry = fund("h_i", "pay_i", birr(500n));
    const first = unwrap(await post(db().app, entry));
    const again = unwrap(await post(db().app, entry));
    expect(first.created).toBe(true);
    expect(again).toEqual({ entryId: first.entryId, created: false });
    expect(await balanceOf(db().app, accounts.dealHeld("h_i"))).toBe(50_000n);
  });

  it("refuses a key that was already used for a different entry", async () => {
    const different = fund("h_i", "pay_i", birr(501n));
    expect(await post(db().app, different)).toEqual({ ok: false, error: { code: "KEY_REUSED" } });
    expect(await balanceOf(db().app, accounts.dealHeld("h_i"))).toBe(50_000n);
  });

  it("twenty copies of the same event arriving together are written once", async () => {
    const entry = fund("h_many", "pay_many", birr(900n));
    const results = await Promise.all(Array.from({ length: 20 }, () => post(db().app, entry)));
    const posted = results.map(unwrap);
    expect(posted.filter((p) => p.created)).toHaveLength(1);
    expect(new Set(posted.map((p) => p.entryId)).size).toBe(1);
    expect(await balanceOf(db().app, accounts.dealHeld("h_many"))).toBe(90_000n);
  });

  it("refuses to take held money below zero, and leaves nothing behind", async () => {
    unwrap(await post(db().app, fund("h_low", "pay_low", birr(100n))));
    const before = { entries: await count("entries"), postings: await count("postings") };
    const tooMuch: Entry = {
      idempotencyKey: "release:h_low",
      event: "release_decided",
      reference: "h_low",
      postings: [debit(accounts.dealHeld("h_low"), santim(10_001n)), credit(accounts.sellerPayable("h_low"), santim(10_001n))],
    };
    expect(await post(db().app, tooMuch)).toEqual({ ok: false, error: { code: "INSUFFICIENT_BALANCE" } });
    expect(await balanceOf(db().app, accounts.dealHeld("h_low"))).toBe(10_000n);
    expect(await balanceOf(db().app, accounts.sellerPayable("h_low"))).toBe(0n);
    expect({ entries: await count("entries"), postings: await count("postings") }).toEqual(before);
  });

  it("refuses to give back more than one payment brought in, even when other payments are owed back too (review of #22)", async () => {
    unwrap(await post(db().app, unwrap(unmatchedPayment({ paymentId: "pay_ob1", provider: "sim", paid: birr(100n), providerCharge: none }))));
    unwrap(await post(db().app, unwrap(unmatchedPayment({ paymentId: "pay_ob2", provider: "sim", paid: birr(500n), providerCharge: none }))));
    // Returning 200.00 for the first payment would use money owed for the second.
    const tooMuch = unwrap(returnSubmitted({ paymentId: "pay_ob1", refundId: "rf_ob1", attempt: 1, amount: birr(200n) }));
    expect(await post(db().app, tooMuch)).toEqual({ ok: false, error: { code: "INSUFFICIENT_BALANCE" } });
    unwrap(await post(db().app, unwrap(returnSubmitted({ paymentId: "pay_ob1", refundId: "rf_ob1", attempt: 1, amount: birr(100n) }))));
    expect(await balanceOf(db().app, accounts.owedBack("pay_ob1"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.owedBack("pay_ob2"))).toBe(50_000n);
  });

  it("refuses to pay out money that was never released", async () => {
    const payout = unwrap(payoutSubmitted({ holdingId: "h_never", payoutId: "po_never", attempt: 1, amount: birr(1n) }));
    expect(await post(db().app, payout)).toEqual({ ok: false, error: { code: "INSUFFICIENT_BALANCE" } });
  });

  it("ten releases of the same money arriving together: exactly one wins", async () => {
    unwrap(await post(db().app, fund("h_race", "pay_race", birr(1_000n))));
    const release = (n: number): Entry => ({
      idempotencyKey: `race:${n}`,
      event: "release_decided",
      reference: "h_race",
      postings: [debit(accounts.dealHeld("h_race"), birr(1_000n)), credit(accounts.sellerPayable("h_race"), birr(1_000n))],
    });
    const results = await Promise.all(Array.from({ length: 10 }, (_, n) => post(db().app, release(n))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results) if (!r.ok) expect(r.error).toEqual({ code: "INSUFFICIENT_BALANCE" });
    expect(await balanceOf(db().app, accounts.dealHeld("h_race"))).toBe(0n);
    expect(await balanceOf(db().app, accounts.sellerPayable("h_race"))).toBe(100_000n);
  });

  it("an entry is undone when the transaction it belongs to is rolled back", async () => {
    const attempt = inTransaction(db().app, async (client) => {
      unwrap(await post(client, fund("h_tx", "pay_tx", birr(300n))));
      expect(await balanceOf(client, accounts.dealHeld("h_tx"))).toBe(30_000n);
      throw new Error("the state change failed");
    });
    await expect(attempt).rejects.toThrow("the state change failed");
    expect(await balanceOf(db().app, accounts.dealHeld("h_tx"))).toBe(0n);

    await inTransaction(db().app, async (client) => {
      unwrap(await post(client, fund("h_tx", "pay_tx", birr(300n))));
    });
    expect(await balanceOf(db().app, accounts.dealHeld("h_tx"))).toBe(30_000n);
    expect((await checkLedger(db().app)).ok).toBe(true);
  });
});

describe("what the database itself refuses", () => {
  const db = useDatabase();
  const DENIED = "42501";

  beforeAll(async () => {
    unwrap(await post(db().app, fund("h_p", "pay_p", birr(100n))));
  });

  it("the application cannot write to the ledger tables directly", async () => {
    const app = db().app;
    expect(
      await sqlStateOf(app.query("INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash) VALUES ('k', 'e', '', repeat('0', 64))")),
    ).toBe(DENIED);
    expect(await sqlStateOf(app.query("INSERT INTO ledger.postings VALUES (1, 9, 'deal_held', 'h_p', 'credit', 1, 'ETB')"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("UPDATE ledger.postings SET amount = 1"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("DELETE FROM ledger.entries"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("TRUNCATE ledger.postings"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("UPDATE ledger.balances SET balance = 999999"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("INSERT INTO ledger.account_kinds VALUES ('mine', 'debit', false, false, false)"))).toBe(DENIED);
    expect(await sqlStateOf(app.query("SELECT ledger.check_entry(1)"))).toBe(DENIED);
  });

  it("nobody, not even the owner, can change or delete what was written", async () => {
    const owner = db().owner;
    expect(await sqlStateOf(owner.query("UPDATE ledger.postings SET amount = amount + 1"))).toBe("LG003");
    expect(await sqlStateOf(owner.query("DELETE FROM ledger.postings"))).toBe("LG003");
    expect(await sqlStateOf(owner.query("UPDATE ledger.entries SET event = 'edited'"))).toBe("LG003");
    expect(await sqlStateOf(owner.query("DELETE FROM ledger.entries"))).toBe("LG003");
    expect(await sqlStateOf(owner.query("TRUNCATE ledger.entries, ledger.postings"))).toBe("LG003");
  });

  it("an entry written around the function still cannot commit unless it balances", async () => {
    const owner = db().owner;
    await owner.query("BEGIN");
    await owner.query("INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash) VALUES ('direct:1', 'e', '', repeat('0', 64))");
    await owner.query(
      "INSERT INTO ledger.postings SELECT id, 1, 'deal_held', 'h_p', 'credit', 500, 'ETB' FROM ledger.entries WHERE idempotency_key = 'direct:1'",
    );
    expect(await sqlStateOf(owner.query("COMMIT"))).toBe("LG001");

    // An entry with no postings at all.
    await owner.query("BEGIN");
    await owner.query("INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash) VALUES ('direct:2', 'e', '', repeat('0', 64))");
    expect(await sqlStateOf(owner.query("COMMIT"))).toBe("LG001");

    // A line added to an entry that was already complete is refused at once.
    await owner.query("BEGIN");
    expect(await sqlStateOf(owner.query("INSERT INTO ledger.postings SELECT min(id), 9, 'deal_held', 'h_p', 'credit', 500, 'ETB' FROM ledger.entries"))).toBe(
      "LG005",
    );
    await owner.query("ROLLBACK");

    // Two lines that balance each other, added to a complete entry, are refused too.
    await owner.query("BEGIN");
    expect(
      await sqlStateOf(
        owner.query(
          "INSERT INTO ledger.postings SELECT min(id), 9, 'provider_balance', 'sim', 'debit', 777700, 'ETB' FROM ledger.entries UNION ALL SELECT min(id), 10, 'fee_revenue', '', 'credit', 777700, 'ETB' FROM ledger.entries",
        ),
      ),
    ).toBe("LG005");
    await owner.query("ROLLBACK");

    expect(await balanceOf(db().app, accounts.dealHeld("h_p"))).toBe(10_000n);
    expect((await checkLedger(db().app)).ok).toBe(true);
  });

  it("the function checks everything again, so a caller that skips the code checks gets nowhere", async () => {
    const call = (key: string, postings: unknown) =>
      sqlStateOf(db().app.query("SELECT * FROM ledger.post($1, 'e', '', $2::jsonb)", [key, JSON.stringify(postings)]));
    const line = (kind: string, subject: string, direction: string, amount: string, currency = "ETB") => ({ kind, subject, direction, amount, currency });

    expect(await call("raw:1", [line("provider_balance", "sim", "debit", "100"), line("deal_held", "h_p", "credit", "99")])).toBe("LG001");
    expect(await call("raw:2", [line("provider_balance", "sim", "debit", "100")])).toBe("LG001");
    expect(await call("raw:3", [line("provider_balance", "", "debit", "100"), line("deal_held", "h_p", "credit", "100")])).toBe("LG004");
    expect(await call("raw:4", [line("fee_revenue", "x", "credit", "100"), line("provider_balance", "sim", "debit", "100")])).toBe("LG004");
    expect(await call("raw:5", [line("made_up", "", "debit", "100"), line("deal_held", "h_p", "credit", "100")])).toBe("LG004");
    expect(await call("raw:6", [line("provider_balance", "sim", "debit", "0"), line("deal_held", "h_p", "credit", "0")])).toBe("23514");
    expect(await call("raw:7", [line("provider_balance", "sim", "debit", "-5"), line("deal_held", "h_p", "credit", "-5")])).toBe("23514");
    expect(await call("raw:8", [line("provider_balance", "sim", "debit", "100", "USD"), line("deal_held", "h_p", "credit", "100", "USD")])).toBe("23514");
    expect(await call("raw:9", [line("provider_balance", "sim", "sideways", "100"), line("deal_held", "h_p", "credit", "100")])).toBe("23514");
    expect(await call("", [line("provider_balance", "sim", "debit", "100"), line("deal_held", "h_p", "credit", "100")])).toBe("23514");

    const keys = await db().app.query("SELECT count(*)::int AS n FROM ledger.entries WHERE idempotency_key LIKE 'raw:%'");
    expect(keys.rows[0].n).toBe(0);
    expect(await balanceOf(db().app, accounts.dealHeld("h_p"))).toBe(10_000n);
  });
});

describe("the checks notice damage", () => {
  const db = useDatabase();

  beforeAll(async () => {
    unwrap(await post(db().app, fund("h_d", "pay_d", birr(100n))));
  });

  it("a running balance that no longer matches its postings", async () => {
    await db().owner.query("UPDATE ledger.balances SET balance = balance + 1 WHERE account_subject = 'h_d'");
    const check = await checkLedger(db().app);
    expect(check.ok).toBe(false);
    expect(check.drift).toEqual([{ accountKind: "deal_held", accountSubject: "h_d", stored: 10_001n, recomputed: 10_000n }]);
    expect(check.negativeBalances).toEqual([]);
    await db().owner.query("UPDATE ledger.balances SET balance = balance - 1 WHERE account_subject = 'h_d'");
    expect((await checkLedger(db().app)).ok).toBe(true);
  });

  it("a running balance that has gone missing, and one that has no postings behind it", async () => {
    await db().owner.query("DELETE FROM ledger.balances WHERE account_subject = 'h_d'");
    await db().owner.query("INSERT INTO ledger.balances VALUES ('seller_payable', 'ghost', 'ETB', 77)");
    const check = await checkLedger(db().app);
    expect(check.ok).toBe(false);
    expect(check.drift).toEqual([
      { accountKind: "deal_held", accountSubject: "h_d", stored: null, recomputed: 10_000n },
      { accountKind: "seller_payable", accountSubject: "ghost", stored: 77n, recomputed: null },
    ]);
    await db().owner.query("DELETE FROM ledger.balances WHERE account_subject = 'ghost'");
    await db().owner.query("INSERT INTO ledger.balances VALUES ('deal_held', 'h_d', 'ETB', 10000)");
    expect((await checkLedger(db().app)).ok).toBe(true);
  });

  it("an unbalanced entry and a balance below zero, forced in with the guards switched off", async () => {
    const owner = db().owner;
    // Only a superuser can do this. It stands in for a restore gone wrong or a tampered database.
    await owner.query("SET session_replication_role = replica");
    await owner.query("INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash) VALUES ('forced', 'e', '', repeat('0', 64))");
    await owner.query(
      "INSERT INTO ledger.postings SELECT id, 1, 'deal_held', 'h_forced', 'debit', 300, 'ETB' FROM ledger.entries WHERE idempotency_key = 'forced'",
    );
    await owner.query("ALTER TABLE ledger.balances DROP CONSTRAINT balances_not_negative");
    await owner.query("INSERT INTO ledger.balances VALUES ('refund_in_transit', 'below', 'ETB', -5)");
    await owner.query("SET session_replication_role = DEFAULT");

    const forced = await owner.query("SELECT id::text AS id FROM ledger.entries WHERE idempotency_key = 'forced'");
    const check = await checkLedger(db().app);
    expect(check.ok).toBe(false);
    expect(check.unbalancedEntries).toEqual([BigInt(forced.rows[0].id)]);
    expect(check.trialBalanceDifference).toBe(300n);
    expect(check.negativeBalances).toEqual([
      { accountKind: "deal_held", accountSubject: "h_forced", stored: null, recomputed: -300n },
      { accountKind: "refund_in_transit", accountSubject: "below", stored: -5n, recomputed: null },
    ]);
    expect(check.drift).toHaveLength(2);
  });
});

describe("tampering by the owner of the tables is noticed (independent review, 29 Nov 2026)", () => {
  const db = useDatabase();

  beforeAll(async () => {
    unwrap(await post(db().app, fund("h_t", "pay_t", birr(10_000n), birr(150n))));
    unwrap(
      await post(db().app, unwrap(releaseDecided({ holdingId: "h_t", held: birr(10_000n), sellerReceives: birr(9_655n), fee: birr(300n), vat: birr(45n) }))),
    );
  });

  it("an edit made with the guard switched off is found by its fingerprint", async () => {
    const owner = db().owner;
    expect((await checkLedger(db().app)).ok).toBe(true);
    await owner.query("ALTER TABLE ledger.postings DISABLE TRIGGER postings_append_only");
    // Move money between fee and VAT so the entry still balances.
    await owner.query("UPDATE ledger.postings SET amount = 1 WHERE account_kind = 'vat_payable'");
    await owner.query("UPDATE ledger.postings SET amount = 34499 WHERE account_kind = 'fee_revenue'");
    await owner.query("ALTER TABLE ledger.postings ENABLE TRIGGER postings_append_only");
    const release = await owner.query("SELECT id::text AS id FROM ledger.entries WHERE idempotency_key = 'release:h_t'");

    const check = await checkLedger(db().app);
    expect(check.ok).toBe(false);
    expect(check.unbalancedEntries).toEqual([]);
    expect(check.tamperedEntries).toEqual([BigInt(release.rows[0].id)]);
  });

  it("the chart of accounts cannot be edited, and an edit forced through is found", async () => {
    const owner = db().owner;
    expect(await sqlStateOf(owner.query("UPDATE ledger.account_kinds SET customer_liability = false WHERE kind = 'seller_payable'"))).toBe("LG003");
    expect(await sqlStateOf(owner.query("DELETE FROM ledger.account_kinds WHERE kind = 'fee_revenue'"))).toBe("LG003");
    await owner.query("ALTER TABLE ledger.account_kinds DISABLE TRIGGER account_kinds_fixed");
    await owner.query("UPDATE ledger.account_kinds SET customer_liability = false WHERE kind = 'seller_payable'");
    await owner.query("DELETE FROM ledger.account_kinds WHERE kind = 'provider_pending'");
    await owner.query("INSERT INTO ledger.account_kinds VALUES ('made_up', 'debit', false, false, false)");
    await owner.query("ALTER TABLE ledger.account_kinds ENABLE TRIGGER account_kinds_fixed");
    expect((await checkLedger(db().app)).chartProblems).toEqual([
      "provider_pending is missing",
      "seller_payable differs from the code",
      "made_up is not in the code",
    ]);
  });
});

describe("unmatched money owed back cannot hide a shortfall (independent review, 29 Nov 2026)", () => {
  const db = useDatabase();

  it("an unmatched-receipts balance below zero is reported, and does not shrink what we owe", async () => {
    unwrap(await post(db().app, fund("h_u", "pay_u", birr(9_655n))));
    const owedBefore = await customerLiabilities(db().app);
    // Nothing debits this account yet. A future bug sending unmatched money back twice would look like this.
    const wrong: Entry = {
      idempotencyKey: "bad:1",
      event: "unmatched_refund",
      reference: "",
      postings: [debit(accounts.unallocatedReceipts, birr(5_000n)), credit(accounts.providerBalance("sim"), birr(5_000n))],
    };
    unwrap(await post(db().app, wrong));
    const check = await checkLedger(db().app);
    expect(check.ok).toBe(false);
    expect(check.negativeBalances).toEqual([{ accountKind: "unallocated_receipts", accountSubject: "", stored: null, recomputed: -500_000n }]);
    expect(await customerLiabilities(db().app)).toBe(owedBefore);
  });

  it("the same key with a different event or reference is refused, however the text is split", async () => {
    const parts = (event: string, reference: string): Entry => ({ ...fund("h_k", "pay_k", birr(1n)), idempotencyKey: "split:1", event, reference });
    unwrap(await post(db().app, parts("x\ny", "h9")));
    expect(await post(db().app, parts("x", "y\nh9"))).toEqual({ ok: false, error: { code: "KEY_REUSED" } });
  });
});
