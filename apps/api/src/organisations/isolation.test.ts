import { readdirSync, readFileSync } from "node:fs";
import { KEY_POINTS, ok } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { freshDatabase, sqlStateOf, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKit, HOUR, START, terms, value } from "../../test/kit.js";
import { type Actor, acceptTerms, confirmKeyPoint, getDeal, proposeDeal } from "../deals/agreement-flow.js";
import { answerCancelRequest, askToCancel } from "../deals/cancel-agreement-flow.js";
import { openDispute } from "../deals/dispute-flow.js";
import { makeOffer } from "../deals/dispute-offer-flow.js";
import { settlePayment, startPayment } from "../deals/funding-flow.js";
import { acceptDelivery, markDelivered, sendPayout } from "../deals/release-flow.js";
import { transact, transactAsPerson, transactFor } from "../platform/db.js";
import { allMigrations } from "../platform/migrations.js";
import { createOrganisation } from "./org-flow.js";

/**
 * The R3 gate in SQL (ADR 0006, section 2): every table that holds an organisation's rows, or hangs off a deal, keeps
 * them apart with row-level security. Acting for one organisation, a query that goes straight to any of them sees and
 * changes only that organisation's rows; a person's own requests and system work see them all, as before.
 */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, levels, destinations, sim } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});

afterAll(async () => {
  await db.close();
});

/** Each table kept apart, and how one of its rows reaches its deal (or, for an organisation's own table, its organisation). */
const THROUGH_DEALS: Readonly<Record<string, string>> = {
  deal_terms: "deal_id",
  agreement_evidence: "deal_id",
  deal_events: "deal_id",
  decisions: "deal_id",
  staff_views: "deal_id",
  holdings: "deal_id",
  payments: "deal_id",
  payouts: "deal_id",
  refunds: "deal_id",
  handover_codes: "deal_id",
  cancel_requests: "deal_id",
  disputes: "deal_id",
  payout_events: "(SELECT p.deal_id FROM app.payouts p WHERE p.id = t.payout_id)",
  refund_events: "(SELECT r.deal_id FROM app.refunds r WHERE r.id = t.refund_id)",
  dispute_events: "(SELECT x.deal_id FROM app.disputes x WHERE x.id = t.dispute_id)",
  dispute_offers: "(SELECT x.deal_id FROM app.disputes x WHERE x.id = t.dispute_id)",
  dispute_appeals: "(SELECT x.deal_id FROM app.disputes x WHERE x.id = t.dispute_id)",
  transfer_attempts:
    "(CASE t.kind WHEN 'payout' THEN (SELECT p.deal_id FROM app.payouts p WHERE p.id = t.owner_id) ELSE (SELECT r.deal_id FROM app.refunds r WHERE r.id = t.owner_id) END)",
};
/** The table each policy goes through, when not the deal itself. */
const PARENTS: Readonly<Record<string, readonly string[]>> = {
  payout_events: ["payouts"],
  refund_events: ["refunds"],
  dispute_events: ["disputes"],
  dispute_offers: ["disputes"],
  dispute_appeals: ["disputes"],
  transfer_attempts: ["payouts", "refunds"],
};
const OWN_TABLES = [
  "organisations",
  "organisation_members",
  "organisation_invites",
  "organisation_events",
  "payment_links",
  "payment_link_versions",
  "organisation_exports",
  "api_keys",
  "webhook_endpoints",
  "webhook_deliveries",
  "webhook_attempts",
];

async function business(name: string) {
  const owner = person();
  const { id } = value(await createOrganisation(context(), { userId: owner }, { idempotencyKey: key(), name })).response;
  levels.set(id, "L2");
  destinations.set(id, { kind: "bank", institution: "cbe", accountNumber: "20001", accountName: name });
  return { owner, id };
}

const acting = (userId: string, id: string): Actor => ({ userId, organisation: { id, permission: "deals.act" } });

async function agreeAs(actor: Actor, dealId: string) {
  const version = value(await getDeal(context(), actor, dealId)).terms.version;
  for (const point of KEY_POINTS) value(await confirmKeyPoint(context(), actor, { idempotencyKey: key(), dealId, point, version }));
  value(await acceptTerms(context(), actor, { idempotencyKey: key(), dealId, version }));
}

/** A deal sold by `seller` (an organisation's member acting for it, or a person), agreed and paid. */
async function paid(seller: Actor) {
  const buyer = person();
  const deal = value(await proposeDeal(context(), seller, { idempotencyKey: key(), side: "seller", counterpartyId: buyer, terms: terms() })).response;
  await agreeAs({ userId: buyer }, deal.id);
  const payment = value(await startPayment(context(), { userId: buyer }, deal.id));
  sim.customerPays(payment.paymentId);
  expect(await settlePayment(context(), payment.paymentId)).toBe("funded");
  sim.takeDueCallbacks();
  return { id: deal.id, buyer };
}

/**
 * What a seller's deals leave behind: one released and paid out (terms, evidence, events, decisions, a payment, a
 * holding, a payout with its events and references), one with a request to cancel, and one with a dispute and an
 * offer in it.
 */
async function trail(seller: Actor): Promise<string[]> {
  const released = await paid(seller);
  value(await markDelivered(context(), seller, { idempotencyKey: key(), dealId: released.id }));
  value(await acceptDelivery(context(), { userId: released.buyer }, { idempotencyKey: key(), dealId: released.id }));
  const payout = (await db.app.query("SELECT id FROM app.payouts WHERE deal_id = $1", [released.id])).rows[0] as { id: string };
  // After the wait that follows an organisation's making.
  clock.now = START + 25 * HOUR;
  expect(await sendPayout(context(), payout.id)).toBe("submitted");
  clock.now = START;

  // Asked to cancel, and agreed by the seller: the buyer's money goes back as a refund.
  const cancelling = await paid(seller);
  const asked = value(await askToCancel(context(), { userId: cancelling.buyer }, { idempotencyKey: key(), dealId: cancelling.id })).response;
  const requestId = asked.cancelRequest?.id as string;
  value(await answerCancelRequest(context(), seller, { idempotencyKey: key(), dealId: cancelling.id, requestId, agree: true }));

  const disputed = await paid(seller);
  value(await markDelivered(context(), seller, { idempotencyKey: key(), dealId: disputed.id }));
  value(
    await openDispute(
      context(),
      { userId: disputed.buyer },
      { idempotencyKey: key(), dealId: disputed.id, reason: "NOT_AS_DESCRIBED", subject: { point: 1 }, statement: "The screen is cracked." },
    ),
  );
  value(await makeOffer(context(), seller, { idempotencyKey: key(), dealId: disputed.id, kind: "REFUND" }));
  return [released.id, cancelling.id, disputed.id];
}

/** Runs `work` as a person's own request (null), as system work ('*'), or acting for an organisation. */
function as<T>(tenant: string | null, work: (tx: Queryable) => Promise<T>): Promise<T> {
  const run = async (tx: Queryable) => ok(await work(tx));
  return (tenant === null ? transact(db.app, run) : transactFor(db.app, tenant, run)).then(value);
}

describe("every table that holds an organisation's rows, or hangs off a deal", () => {
  it("has row-level security switched on, with a policy, and nothing that names a deal or an organisation is left out", async () => {
    const tables = (
      await db.owner.query(
        `SELECT c.relname, c.relrowsecurity, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'r'
            AND (c.relname = 'transfer_attempts' OR EXISTS (
              SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
                 AND a.attname IN ('deal_id', 'organisation_id', 'payout_id', 'refund_id', 'dispute_id')))
          ORDER BY c.relname`,
      )
    ).rows as { relname: string; relrowsecurity: boolean; policies: number }[];
    // Every one is in this test's lists, so each is also tried across organisations below.
    expect(tables.map((t) => t.relname).sort()).toEqual([...Object.keys(THROUGH_DEALS), ...OWN_TABLES.filter((t) => t !== "organisations"), "deals"].sort());
    for (const table of tables)
      expect({ table: table.relname, on: table.relrowsecurity, policy: table.policies > 0 }).toEqual({ table: table.relname, on: true, policy: true });

    // A table that reaches one of these by a foreign key, whatever its column is called, is one of them too.
    const kept = [...Object.keys(THROUGH_DEALS), ...OWN_TABLES, "deals"];
    const referring = (
      await db.owner.query(
        `SELECT DISTINCT src.relname FROM pg_constraint k
           JOIN pg_class src ON src.oid = k.conrelid JOIN pg_class dst ON dst.oid = k.confrelid
           JOIN pg_namespace n ON n.oid = src.relnamespace JOIN pg_namespace m ON m.oid = dst.relnamespace
          WHERE k.contype = 'f' AND n.nspname = 'app' AND m.nspname = 'app' AND dst.relname = ANY($1)`,
        [kept],
      )
    ).rows.map((row) => (row as { relname: string }).relname);
    expect(referring.filter((table) => !kept.includes(table))).toEqual([]);

    // Each policy under a deal is the same rule, for reading and for writing: everything for system work and for
    // transactions acting for nobody (`sees_every_deal`, migration 0080), otherwise only through its parent. A loosened one (`true`, or no parent) fails here even while
    // its table is empty in the tests below.
    const policies = (
      await db.owner.query(
        `SELECT c.relname, p.polcmd, pg_get_expr(p.polqual, p.polrelid) AS seen, pg_get_expr(p.polwithcheck, p.polrelid) AS written
           FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relname = ANY($1)`,
        [Object.keys(THROUGH_DEALS)],
      )
    ).rows as { relname: string; polcmd: string; seen: string | null; written: string | null }[];
    expect(policies.map((p) => p.relname).sort()).toEqual(Object.keys(THROUGH_DEALS).sort());
    for (const policy of policies) {
      const parents = PARENTS[policy.relname] ?? ["deals"];
      expect({ table: policy.relname, all: policy.polcmd, same: policy.seen === policy.written }).toEqual({ table: policy.relname, all: "*", same: true });
      for (const part of ["sees_every_deal()", "EXISTS"]) expect(policy.seen, `${policy.relname}: ${part}`).toContain(part);
      // A person reaches these rows only through the deal: no clause of its own that could let more through (review of #202).
      expect(policy.seen, policy.relname).not.toMatch(/person\(\)|IS NOT NULL|\btrue\b/);
      // The parent by name, schema-qualified or not ("FROM app.deals d").
      for (const parent of parents) expect(policy.seen, `${policy.relname}: ${parent}`).toMatch(new RegExp(`FROM (app\\.)?${parent} `));
    }
  });

  it("reads the ledger, which has no policies of its own, only in the statements, through the organisation's deals", () => {
    // The ledger's lines name holdings and payments, not organisations: organisation code reaches them only through its
    // deals' holdings and payments (ADR 0006, sections 2 and 4). Any other module of it reading the ledger is a choice
    // to make on purpose, with policies for the ledger, so it fails here first.
    const folder = new URL(".", import.meta.url);
    const readers = readdirSync(folder)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /\bledger\.(entries|postings|balances|accounts)\b/.test(readFileSync(new URL(file, folder), "utf8")));
    expect(readers).toEqual(["statements.ts"]);
    const statements = readFileSync(new URL("statements.ts", folder), "utf8");
    // There, the lines are found only from the references of the organisation's own deals' holdings and payments.
    for (const part of [
      "FROM app.deals d JOIN app.holdings h ON h.deal_id = d.id",
      "FROM app.deals d JOIN app.payments p ON p.deal_id = d.id",
      `FROM (${"$"}{REFERENCES}) r`,
    ])
      expect(statements).toContain(part);
    expect(statements.match(/ledger\.entries/g)).toHaveLength(1);
  });

  it("shows a transaction acting for one organisation only its own rows, in every table; a person's own and system work see all", async () => {
    const a = await business("Apart A PLC");
    const b = await business("Apart B PLC");
    const ofA = await trail(acting(a.owner, a.id));
    const ofB = await trail(acting(b.owner, b.id));
    // A deal of nobody's organisation, paid: a person's own.
    const personal = [(await paid({ userId: person() })).id];

    const count = (tenant: string | null, table: string, deals: readonly string[]) =>
      as(tenant, async (tx) =>
        Number(
          ((await tx.query(`SELECT count(*)::int AS n FROM app.${table} t WHERE ${THROUGH_DEALS[table]} = ANY($1::uuid[])`, [deals])).rows[0] as { n: number })
            .n,
        ),
      );
    const total = (tenant: string | null, table: string) =>
      as(tenant, async (tx) => Number(((await tx.query(`SELECT count(*)::int AS n FROM app.${table}`)).rows[0] as { n: number }).n));

    const filled: string[] = [];
    for (const table of Object.keys(THROUGH_DEALS)) {
      const own = await count("*", table, ofA);
      if (own > 0) filled.push(table);
      // Acting for A: all of A's rows, and nothing else at all, however the query is written.
      expect(await count(a.id, table, ofA), table).toBe(own);
      expect(await total(a.id, table), table).toBe(own);
      expect(await count(a.id, table, [...ofB, ...personal]), table).toBe(0);
      // A person's own request and system work see every row, as before the gate.
      expect(await total(null, table), table).toBe(await total("*", table));
      expect(await count("*", table, ofB), table).toBe(own);
      expect(await count(null, table, ofA), table).toBe(own);
    }
    // The trail reached all of these: each was really tried with rows in it. Appeals and handover codes come from flows
    // it does not take: the first test checks their policies are the same as the others'.
    expect(filled).toEqual(
      expect.arrayContaining([
        "refunds",
        "deal_terms",
        "agreement_evidence",
        "deal_events",
        "decisions",
        "holdings",
        "payments",
        "payouts",
        "payout_events",
        "transfer_attempts",
        "cancel_requests",
        "disputes",
        "dispute_events",
        "dispute_offers",
      ]),
    );

    // An organisation's own tables: acting for B, nothing of A's.
    for (const table of OWN_TABLES) {
      const column = table === "organisations" ? "id" : "organisation_id";
      const seen = await as(b.id, async (tx) =>
        ((await tx.query(`SELECT DISTINCT ${column}::text AS org FROM app.${table}`)).rows as { org: string }[]).map((r) => r.org),
      );
      expect(
        seen.every((org) => org === b.id),
        table,
      ).toBe(true);
    }
  });

  it("lets a transaction acting for one organisation change or add nothing of another's", async () => {
    const a = await business("Apart C PLC");
    const b = await business("Apart D PLC");
    const ofB = await trail(acting(b.owner, b.id));
    // Changing: B's rows are not there to change.
    for (const table of ["payouts", "holdings", "payments", "disputes", "cancel_requests"]) {
      const there = await as("*", async (tx) => (await tx.query(`SELECT 1 FROM app.${table} WHERE deal_id = ANY($1::uuid[])`, [ofB])).rows.length);
      expect(there, table).toBeGreaterThan(0);
      const changed = await as(
        a.id,
        async (tx) => (await tx.query(`UPDATE app.${table} SET deal_id = deal_id WHERE deal_id = ANY($1::uuid[]) RETURNING 1`, [ofB])).rows.length,
      );
      expect(changed, table).toBe(0);
    }
    // Adding: a row on B's deal is refused, as one on a deal of nobody's organisation is.
    const event = "INSERT INTO app.deal_events (deal_id, event, from_state, to_state, actor, actor_id, at) VALUES ($1, 'x', 'A', 'B', 'system', '', now())";
    const tried = (tenant: string, dealId: string) => sqlStateOf(transactFor(db.app, tenant, async (tx) => ok(await tx.query(event, [dealId]))));
    expect(await tried(a.id, ofB[0] as string)).toBe("42501");
    const mine = (await paid({ userId: person() })).id;
    expect(await tried(a.id, mine)).toBe("42501");
  });
});

/** Runs `work` in a transaction acting for one person (migration 0080). */
function asPerson<T>(person: string, work: (tx: Queryable) => Promise<T>): Promise<T> {
  return transactAsPerson(db.app, person, async (tx) => ok(await work(tx))).then(value);
}

describe("a person's own rows (security audit, Dec 2026, S5)", () => {
  const count = (who: string, table: string, deals: readonly string[]) =>
    asPerson(who, async (tx) =>
      Number(
        ((await tx.query(`SELECT count(*)::int AS n FROM app.${table} t WHERE ${THROUGH_DEALS[table]} = ANY($1::uuid[])`, [deals])).rows[0] as { n: number }).n,
      ),
    );
  const total = (who: string, table: string) =>
    asPerson(who, async (tx) => Number(((await tx.query(`SELECT count(*)::int AS n FROM app.${table}`)).rows[0] as { n: number }).n));
  const all = (table: string, deals: readonly string[]) =>
    as("*", async (tx) =>
      Number(
        ((await tx.query(`SELECT count(*)::int AS n FROM app.${table} t WHERE ${THROUGH_DEALS[table]} = ANY($1::uuid[])`, [deals])).rows[0] as { n: number }).n,
      ),
    );

  it("shows a transaction acting for a person only the deals they are a party to, and what hangs off them, in every table", async () => {
    const seller = person();
    const ofSeller = await trail({ userId: seller });
    const ofOther = await trail({ userId: person() });
    const shop = await business("Own Rows PLC");
    const fromShop = await paid(acting(shop.owner, shop.id));
    const buyerOf = (dealId: string) =>
      as("*", async (tx) => ((await tx.query("SELECT buyer_id FROM app.deals WHERE id = $1", [dealId])).rows[0] as { buyer_id: string }).buyer_id);
    const firstBuyer = await buyerOf(ofSeller[0] as string);

    expect(await total(seller, "deals")).toBe(ofSeller.length);
    // A buyer from an organisation sees that deal: they are a party to it.
    expect(await total(fromShop.buyer, "deals")).toBe(1);
    for (const table of Object.keys(THROUGH_DEALS)) {
      const own = await all(table, ofSeller);
      // The seller: all of their deals' rows, and nothing else at all, however the query is written.
      expect(await count(seller, table, ofSeller), table).toBe(own);
      expect(await total(seller, table), table).toBe(own);
      expect(await count(seller, table, [...ofOther, fromShop.id]), table).toBe(0);
      // One of their buyers: only the deal they bought in.
      const bought = await all(table, [ofSeller[0] as string]);
      expect(await total(firstBuyer, table), table).toBe(bought);
      expect(await count(fromShop.buyer, table, [fromShop.id]), table).toBe(await all(table, [fromShop.id]));
    }
  });

  it("lets a transaction acting for a person change or add nothing on another's deal, nor make a deal they are not in", async () => {
    const mine = person();
    const theirs = await trail({ userId: person() });
    for (const table of ["payouts", "holdings", "payments", "disputes", "cancel_requests"]) {
      const changed = await asPerson(
        mine,
        async (tx) => (await tx.query(`UPDATE app.${table} SET deal_id = deal_id WHERE deal_id = ANY($1::uuid[]) RETURNING 1`, [theirs])).rows.length,
      );
      expect(changed, table).toBe(0);
    }
    const moved = await asPerson(
      mine,
      async (tx) => (await tx.query("UPDATE app.deals SET updated_at = now() WHERE id = ANY($1::uuid[]) RETURNING 1", [theirs])).rows.length,
    );
    expect(moved).toBe(0);
    const event = "INSERT INTO app.deal_events (deal_id, event, from_state, to_state, actor, actor_id, at) VALUES ($1, 'x', 'A', 'B', 'system', '', now())";
    expect(await sqlStateOf(transactAsPerson(db.app, mine, async (tx) => ok(await tx.query(event, [theirs[0]]))))).toBe("42501");
    // A person id is a party id: no control characters, at most 100 characters.
    expect(() => transactAsPerson(db.app, "", async () => ok(null))).toThrow(/a person is/);
    expect(() => transactAsPerson(db.app, "x".repeat(101), async () => ok(null))).toThrow(/a person is/);
  });

  it("refuses a person's own transaction a new deal between two others", async () => {
    const mine = person();
    await trail({ userId: person() });
    // Another's deal, copied whole under a new id: every column valid, only the parties not this person.
    const row = (await db.owner.query("SELECT to_jsonb(d) AS row FROM app.deals d WHERE organisation_id IS NULL LIMIT 1")).rows[0] as { row: object };
    const state = await sqlStateOf(
      transactAsPerson(db.app, mine, async (tx) =>
        ok(
          await tx.query(`INSERT INTO app.deals SELECT (jsonb_populate_record(NULL::app.deals, $1::jsonb || jsonb_build_object('id', uuidv7()))).*`, [
            JSON.stringify(row.row),
          ]),
        ),
      ),
    );
    expect(state).toBe("42501");
  });

  it("keeps apart by person every table that names an account or a person, but those left out on purpose", async () => {
    // Sign-in codes come before anyone is known; the rest are named in docs/02 ("Person isolation").
    const LEFT_OUT: readonly string[] = [];
    const tables = (
      await db.owner.query(
        `SELECT c.relname, c.relrowsecurity,
                (SELECT string_agg(coalesce(pg_get_expr(p.polqual, p.polrelid), ''), ' ') FROM pg_policy p WHERE p.polrelid = c.oid) AS rules
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'r'
            AND (c.relname = 'accounts' OR EXISTS (
              SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped AND a.attname IN ('account_id', 'person_id')))
          ORDER BY c.relname`,
      )
    ).rows as { relname: string; relrowsecurity: boolean; rules: string | null }[];
    const kept = tables.filter((t) => !LEFT_OUT.includes(t.relname));
    expect(kept.map((t) => t.relname)).toEqual([
      "accounts",
      "auth_events",
      "devices",
      "passkey_challenges",
      "passkeys",
      "sessions",
      "telegram_link_codes",
      "telegram_links",
    ]);
    for (const table of kept)
      expect({ table: table.relname, on: table.relrowsecurity, person: /person\(\)/.test(table.rules ?? "") }).toEqual({
        table: table.relname,
        on: true,
        person: true,
      });
  });

  it("shows a transaction acting for a person only their own account, sessions, devices, passkeys, sign-in events and Telegram link", async () => {
    const made: string[] = [];
    for (const n of [1, 2]) {
      const account = (await db.owner.query("INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', $1, now()) RETURNING id", [`+25191100000${n}`]))
        .rows[0] as { id: string };
      const hex = (c: string) => c.repeat(64);
      const device = (
        await db.owner.query(
          "INSERT INTO app.devices (account_id, token_hash, trusted_at, expires_at, last_used_at) VALUES ($1, $2, now(), now() + interval '1 day', now()) RETURNING id",
          [account.id, hex(String(n))],
        )
      ).rows[0] as { id: string };
      await db.owner.query(
        "INSERT INTO app.sessions (account_id, device_id, token_hash, proven_by, created_at, last_used_at, proven_at) VALUES ($1, $2, $3, 'pin', now(), now(), now())",
        [account.id, device.id, hex(String(n + 4))],
      );
      await db.owner.query(
        "INSERT INTO app.passkeys (account_id, credential_id, public_key, backed_up, created_at, last_used_at) VALUES ($1, $2, '\\x00', false, now(), now())",
        [account.id, `credential-${n}-0123456789`],
      );
      await db.owner.query(
        "INSERT INTO app.passkey_challenges (mode, account_id, purpose, challenge, expires_at, created_at) VALUES ('test', $1, 'register', $2, now(), now())",
        [account.id, `challenge-${n}-0123456789`],
      );
      await db.owner.query("INSERT INTO app.auth_events (mode, account_id, event, at) VALUES ('test', $1, 'signed_out', now())", [account.id]);
      await db.owner.query("INSERT INTO app.telegram_links (person_id, mode, telegram_user_id, chat_id, linked_at) VALUES ($1, 'test', $2, $2, now())", [
        account.id,
        1000 + n,
      ]);
      await db.owner.query(
        "INSERT INTO app.telegram_link_codes (code_hash, person_id, mode, made_at, expires_at) VALUES ($1, $2, 'test', now(), now() + interval '10 minutes')",
        [String(n).repeat(64), account.id],
      );
      made.push(account.id);
    }
    const [a, b] = made as [string, string];
    /** A column the application may change in each, to try changing another's row. */
    const UPDATABLE: Readonly<Record<string, string>> = {
      accounts: "pin_failures",
      sessions: "last_used_at",
      devices: "last_used_at",
      passkeys: "last_used_at",
      passkey_challenges: "used_at",
      telegram_links: "unlinked_at",
      telegram_link_codes: "used_at",
    };
    const tables: Readonly<Record<string, string>> = {
      accounts: "id",
      sessions: "account_id",
      devices: "account_id",
      passkeys: "account_id",
      passkey_challenges: "account_id",
      auth_events: "account_id",
      telegram_links: "person_id",
      telegram_link_codes: "person_id",
    };
    for (const [table, column] of Object.entries(tables)) {
      const owners = (who: string) =>
        asPerson(who, async (tx) => [...new Set(((await tx.query(`SELECT ${column}::text AS o FROM app.${table}`)).rows as { o: string }[]).map((r) => r.o))]);
      expect(await owners(a), table).toEqual([a]);
      expect(await owners(b), table).toEqual([b]);
      // Changing another's: not there to change (sign-in events are only ever added).
      const settable = UPDATABLE[table];
      if (settable !== undefined) {
        const changed = await asPerson(
          a,
          async (tx) => (await tx.query(`UPDATE app.${table} SET ${settable} = ${settable} WHERE ${column}::text = $1 RETURNING 1`, [b])).rows.length,
        );
        expect(changed, table).toBe(0);
        // The same statement does change the person's own, so the test above is not empty for another reason.
        const own = await asPerson(
          a,
          async (tx) => (await tx.query(`UPDATE app.${table} SET ${settable} = ${settable} WHERE ${column}::text = $1 RETURNING 1`, [a])).rows.length,
        );
        expect(own, table).toBeGreaterThan(0);
      }
      // Sign-in, system work and an organisation's transactions set no person: every row, as before.
      const everyone = await as(null, async (tx) =>
        ((await tx.query(`SELECT DISTINCT ${column}::text AS o FROM app.${table}`)).rows as { o: string }[]).map((r) => r.o),
      );
      expect(everyone, table).toEqual(expect.arrayContaining([a, b]));
    }
    // Adding a sign-in event for another person is refused.
    const adding = transactAsPerson(db.app, a, async (tx) =>
      ok(await tx.query("INSERT INTO app.auth_events (mode, account_id, event, at) VALUES ('test', $1, 'signed_out', now())", [b])),
    );
    expect(await sqlStateOf(adding)).toBe("42501");
    // The payout wait is asked of the database for the payee: another person's transaction still sees it.
    const changedAt = await asPerson(
      a,
      async (tx) => ((await tx.query("SELECT app.person_payout_changed_at($1::uuid) IS NOT NULL AS known", [b])).rows[0] as { known: boolean }).known,
    );
    expect(changedAt).toBe(true);
  });
});
