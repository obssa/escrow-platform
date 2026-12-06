import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, HOUR, START, terms, value } from "../../test/kit.js";
import { requestTermsChange } from "../deals/agreement-flow.js";
import { cancelDeal } from "../deals/cancel-flow.js";
import { acceptDelivery, markDelivered, sendPayout, settlePayout } from "../deals/release-flow.js";
import { allMigrations } from "../platform/migrations.js";
import { DEAL_TEXT, handleUpdate, makeLinkCode, OPEN_DEAL, sendTelegram, unlink } from "./telegram.js";

/** Telling people of their deals in Telegram (R5 step 3; docs/adr/0008-telegram.md), against a simulated Telegram. */

let db: TestDatabase;
const kit = createKit(() => db);
const { clock, context, key, person, bot, sim, proposed, agree, active } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  clock.now = START;
  bot.calls.length = 0;
  bot.answer = () => ({ ok: true, result: {} });
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL");
});

let lastUpdate = 50_000;
let lastChat = 9_000;

/** Links a person's Telegram, as the bot's /start would, and forgets what the bot said about it. Gives the chat. */
async function link(who: string): Promise<string> {
  const code = value(await makeLinkCode(context(), { userId: who }, { idempotencyKey: key() })).response.code as string;
  lastUpdate += 1;
  lastChat += 1;
  const chat = lastChat;
  const said = { update_id: lastUpdate, message: { text: `/start ${code}`, from: { id: chat }, chat: { id: chat, type: "private" } } };
  expect(await handleUpdate(context(), said)).toBe("linked");
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL");
  return String(chat);
}

/** The notices waiting, as [person, kind], in the order they were queued. */
async function waiting(dealId: string): Promise<[string, string][]> {
  const rows = await db.owner.query(
    "SELECT payload ->> 'personId' AS who, payload ->> 'kind' AS kind FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL AND payload ->> 'dealId' = $1 ORDER BY id",
    [dealId],
  );
  return (rows.rows as { who: string; kind: string }[]).map((row) => [row.who, row.kind]);
}

describe("telling people of their deals", () => {
  it("tells each linked side of each move, never the one who made it, through to the money sent", async () => {
    const made = await proposed();
    const [buyer, seller] = [made.buyer, made.seller];
    // Linked only after the proposal: nothing was queued for it.
    expect(await waiting(made.deal.id)).toEqual([]);
    const buyerChat = await link(buyer);
    const sellerChat = await link(seller);

    const cheaper = terms({ price: { amount: "90000", currency: "ETB" } });
    value(await requestTermsChange(context(), { userId: buyer }, { idempotencyKey: key(), dealId: made.deal.id, terms: cheaper, reason: "A lower price" }));
    // Only proposed: no move of the deal, but the seller is told of the new terms.
    expect(await waiting(made.deal.id)).toEqual([[seller, "changed"]]);
    // The one who asked has accepted the new version; the seller accepts it.
    await agree(made.deal.id, seller);
    // Agreed by both: the system's move, so both are told.
    expect((await waiting(made.deal.id)).slice(1)).toEqual([
      [buyer, "agreed"],
      [seller, "agreed"],
    ]);

    // What the bot says: the words for the kind, and a button that opens the deal.
    // One to each chat a round: the seller's second waits for the next.
    expect(await sendTelegram(context())).toEqual({ sent: 2, later: 1 });
    expect(bot.calls.find((call) => call.payload["chat_id"] === sellerChat && call.payload["text"] === DEAL_TEXT["changed"])?.payload).toEqual({
      chat_id: sellerChat,
      text: DEAL_TEXT["changed"],
      reply_markup: { inline_keyboard: [[{ text: OPEN_DEAL, url: `https://escrow.example/deals/${made.deal.id}` }]] },
    });
    expect(bot.calls.filter((call) => call.payload["chat_id"] === buyerChat).map((call) => call.payload["text"])).toEqual([DEAL_TEXT["agreed"]]);
  });

  it("tells of payment, delivery, acceptance and the payout, each to the side it concerns", async () => {
    const made = await active();
    const { buyer, seller } = made;
    await link(buyer);
    await link(seller);
    value(await markDelivered(context(), { userId: seller }, { idempotencyKey: key(), dealId: made.deal.id }));
    value(await acceptDelivery(context(), { userId: buyer }, { idempotencyKey: key(), dealId: made.deal.id }));
    const payout = (await db.owner.query("SELECT id FROM app.payouts WHERE deal_id = $1", [made.deal.id])).rows[0] as { id: string };
    clock.now = START + 25 * HOUR;
    expect(await sendPayout(context(), payout.id)).toBe("submitted");
    sim.processOutgoing();
    expect(await settlePayout(context(), payout.id)).toBe("confirmed");
    expect(await waiting(made.deal.id)).toEqual([
      [buyer, "delivered"],
      [seller, "released"],
      [seller, "payout_paid"],
    ]);
  });

  it("is not sent to a person who unlinked after it was queued, and tells only linked people", async () => {
    const made = await proposed();
    await link(made.seller);
    value(await cancelDeal(context(), { userId: made.buyer }, { idempotencyKey: key(), dealId: made.deal.id }));
    expect(await waiting(made.deal.id)).toEqual([[made.seller, "cancelled"]]);
    value(await unlink(context(), { userId: made.seller }, { idempotencyKey: key() }));
    bot.calls.length = 0;
    await sendTelegram(context());
    // Only "unlinked" goes out; the notice of the deal is dropped.
    expect(bot.calls.map((call) => call.payload["text"])).toEqual([expect.stringContaining("unlinked")]);
    expect(await waiting(made.deal.id)).toEqual([]);
  });

  it("sends no button to a web app that is not on https, and sets aside a notice it cannot read", async () => {
    const made = await proposed();
    await link(made.seller);
    value(await cancelDeal(context(), { userId: made.buyer }, { idempotencyKey: key(), dealId: made.deal.id }));
    const local = context({ telegram: { ...context().telegram, webOrigin: "http://localhost:5173" } });
    await sendTelegram(local);
    expect(bot.calls.at(-1)?.payload).toEqual({ chat_id: expect.any(String), text: DEAL_TEXT["cancelled"] });

    const who = person();
    await db.owner.query("INSERT INTO app.outbox (mode, topic, payload) VALUES ('test', 'telegram.send', $1), ('test', 'telegram.send', $2)", [
      JSON.stringify({ personId: who, kind: "toString", dealId: made.deal.id }),
      JSON.stringify({ personId: who, kind: "cancelled", dealId: "not-a-deal" }),
    ]);
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 0 });
    const unread = await db.owner.query("SELECT count(*)::int AS n FROM app.outbox WHERE last_error = 'TELEGRAM_BAD_MESSAGE' AND payload ->> 'personId' = $1", [
      who,
    ]);
    expect(unread.rows).toEqual([{ n: 2 }]);
  });
});
