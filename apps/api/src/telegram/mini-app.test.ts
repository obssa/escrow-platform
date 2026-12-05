import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, START, terms, value } from "../../test/kit.js";
import { initData, opened } from "../../test/telegram-init-data.js";
import { proposeDeal } from "../deals/agreement-flow.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer } from "../http/server.js";
import { allMigrations } from "../platform/migrations.js";
import { handleUpdate, makeLinkCode } from "./telegram.js";

/** The Mini App's deals (R5 step 4; docs/adr/0008-telegram.md), with Telegram's data made as Telegram makes it. */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { clock, context, key, person, proposed } = kit;
const now = () => Math.floor(START / 1_000);

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: testAuthenticator() });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(() => {
  clock.now = START;
});

let lastUpdate = 70_000;
async function link(who: string, telegramUserId: number): Promise<void> {
  const code = value(await makeLinkCode(context(), { userId: who }, { idempotencyKey: key() })).response.code as string;
  lastUpdate += 1;
  const said = { update_id: lastUpdate, message: { text: `/start ${code}`, from: { id: telegramUserId }, chat: { id: telegramUserId, type: "private" } } };
  expect(await handleUpdate(context(), said)).toBe("linked");
}

const post = (url: string, data: string) =>
  app.inject({ method: "POST", url, headers: { "content-type": "application/json" }, payload: JSON.stringify({ initData: data }) });

describe("the Mini App", () => {
  it("shows a linked person their deals, newest moves first, and one deal as the web app does", async () => {
    const first = await proposed();
    // The same person buys in one and sells in the other.
    const who = first.buyer;
    const second = value(
      await proposeDeal(context(), { userId: person() }, { idempotencyKey: key(), side: "buyer", counterpartyId: who, terms: terms() }),
    ).response;
    await link(who, 601);
    const list = await post("/v1/telegram/mini-app/deals", initData(opened(601, now())));
    expect(list.statusCode).toBe(200);
    const deals = JSON.parse(list.body).deals as { id: string; side: string; state: string; title: string; price: string }[];
    expect(deals.map((deal) => [deal.id, deal.side, deal.state])).toEqual([
      [second.id, "seller", "PROPOSED"],
      [first.deal.id, "buyer", "PROPOSED"],
    ]);
    expect(deals[0]).toMatchObject({ title: "Samsung Galaxy A54, 128 GB, black", price: "100000" });

    const one = await post(`/v1/telegram/mini-app/deals/${first.deal.id}`, initData(opened(601, now())));
    expect(one.statusCode).toBe(200);
    expect(JSON.parse(one.body)).toMatchObject({ id: first.deal.id, yourSide: "buyer" });
    // Not one of theirs: as if it were not there.
    const other = await proposed();
    expect((await post(`/v1/telegram/mini-app/deals/${other.deal.id}`, initData(opened(601, now())))).statusCode).toBe(404);
  });

  it("refuses data it cannot believe, an account linked to nobody, and a service without Telegram", async () => {
    await link(person(), 602);
    const forged = initData(opened(602, now()), { token: ["12345678", "x".repeat(35)].join(":") });
    const refused = await post("/v1/telegram/mini-app/deals", forged);
    expect([refused.statusCode, JSON.parse(refused.body).code]).toEqual([401, "TELEGRAM_DATA_INVALID"]);
    clock.now = START + 2 * 3_600_000;
    expect(JSON.parse((await post("/v1/telegram/mini-app/deals", initData(opened(602, now())))).body).code).toBe("TELEGRAM_DATA_INVALID");
    clock.now = START;
    const stranger = await post("/v1/telegram/mini-app/deals", initData(opened(699, now())));
    expect([stranger.statusCode, JSON.parse(stranger.body).code]).toEqual([403, "TELEGRAM_NOT_LINKED"]);
    const nobody = await post(`/v1/telegram/mini-app/deals/${(await proposed()).deal.id}`, initData(opened(699, now())));
    expect(nobody.statusCode).toBe(403);
    // The body is only the data: anything else is refused before it is read.
    const extra = await app.inject({
      method: "POST",
      url: "/v1/telegram/mini-app/deals",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ initData: "x", userId: "someone" }),
    });
    expect(extra.statusCode).toBe(400);

    const off = buildServer({ ctx: context({ telegram: { ...context().telegram, botToken: null } }), auth: testAuthenticator() });
    const unset = await off.inject({
      method: "POST",
      url: "/v1/telegram/mini-app/deals",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ initData: initData(opened(602, now())) }),
    });
    expect([unset.statusCode, JSON.parse(unset.body).code]).toEqual([503, "TELEGRAM_UNAVAILABLE"]);
    await off.close();
  });
});
