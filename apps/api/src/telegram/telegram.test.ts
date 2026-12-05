import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer } from "../http/server.js";
import { allMigrations } from "../platform/migrations.js";
import { BOT_TEXT, handleUpdate, linkOf, makeLinkCode, sendTelegram, TELEGRAM_LIMITS, tell, unlink } from "./telegram.js";

/** A person's Telegram (R5 step 2; docs/adr/0008-telegram.md), against a simulated Telegram. */

let db: TestDatabase;
let app: FastifyInstance;
const kit = createKit(() => db);
const { clock, context, key, person, bot } = kit;

beforeAll(async () => {
  db = await freshDatabase({ migrations: allMigrations() });
  app = buildServer({ ctx: context(), auth: testAuthenticator() });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(async () => {
  clock.now = START;
  bot.calls.length = 0;
  bot.answer = () => ({ ok: true, result: {} });
  // Each test sends only what it queued.
  await db.owner.query("UPDATE app.outbox SET done_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL");
});

let lastUpdate = 1_000;
const nextUpdate = () => {
  lastUpdate += 1;
  return lastUpdate;
};
const said = (text: string, from: number, chat = from, type = "private") => ({
  update_id: nextUpdate(),
  message: { message_id: 1, text, from: { id: from, is_bot: false, first_name: "A" }, chat: { id: chat, type }, date: 0 },
});

/** The outbox waits by the database's clock: what is waiting is made ready now. */
const ready = () => db.owner.query("UPDATE app.outbox SET available_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL");

async function codeFor(who: string) {
  const made = value(await makeLinkCode(context(), { userId: who }, { idempotencyKey: key() })).response;
  return made.code as string;
}

describe("linking a Telegram account", () => {
  it("gives a one-use code that opens the bot, shown once, and links the account that sends it", async () => {
    const who = person();
    const asked = { idempotencyKey: key() };
    const made = value(await makeLinkCode(context(), { userId: who }, asked)).response;
    expect(made.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.url).toBe(`https://t.me/escrow_test_bot?start=${made.code}`);
    expect(made.expiresAt).toBe(START + TELEGRAM_LIMITS.codeMinutes * 60_000);
    // Asked again: not shown again; never stored in the clear.
    expect(value(await makeLinkCode(context(), { userId: who }, asked)).response).toMatchObject({ code: null, url: null });
    const stored = await db.owner.query("SELECT 1 FROM app.idempotency_keys WHERE response::text LIKE $1", [`%${made.code}%`]);
    expect(stored.rows).toEqual([]);

    expect(await handleUpdate(context(), said(`/start ${made.code}`, 501))).toBe("linked");
    expect(await linkOf(context(), { userId: who })).toEqual({ linked: true, linkedAt: START });
    // Used: a second /start with it is refused.
    expect(await handleUpdate(context(), said(`/start ${made.code}`, 502))).toBe("bad_code");
    expect(await linkOf(context(), { userId: person() })).toEqual({ linked: false, linkedAt: null });

    await sendTelegram(context());
    expect(bot.calls.map((c) => [c.method, c.payload["chat_id"], c.payload["text"]])).toEqual([
      ["sendMessage", "501", BOT_TEXT.linked],
      ["sendMessage", "502", BOT_TEXT.badCode],
    ]);
  });

  it("refuses an old code, and handles each update once, only in private chats", async () => {
    const who = person();
    const code = await codeFor(who);
    clock.now = START + (TELEGRAM_LIMITS.codeMinutes + 1) * 60_000;
    expect(await handleUpdate(context(), said(`/start ${code}`, 601))).toBe("bad_code");
    clock.now = START;
    const fresh = await codeFor(who);
    const update = said(`/start ${fresh}`, 602);
    expect(await handleUpdate(context(), update)).toBe("linked");
    expect(await handleUpdate(context(), update)).toBe("repeat");
    expect(await handleUpdate(context(), said("/start", 603))).toBe("welcome");
    expect(await handleUpdate(context(), said("hello?", 603))).toBe("help");
    expect(await handleUpdate(context(), said(`/start ${await codeFor(person())}`, 604, -100, "group"))).toBe("ignored");
    expect(await handleUpdate(context(), said("/stop@escrow_test_bot", 699))).toBe("unlinked");
    const nobody = { update_id: nextUpdate(), message: { text: "/start", chat: { id: 1, type: "private" } } };
    expect(await handleUpdate(context(), nobody)).toBe("ignored");
    for (const odd of [null, "x", {}, { update_id: "1" }, { update_id: nextUpdate() }, { update_id: nextUpdate(), message: { text: 5 } }])
      expect(await handleUpdate(context(), odd)).toBe("ignored");
  });

  it("keeps one Telegram account per person, and one person per account; /stop and the web app unlink", async () => {
    const first = person();
    const second = person();
    expect(await handleUpdate(context(), said(`/start ${await codeFor(first)}`, 701))).toBe("linked");
    // The same Telegram account links the second person: the first is let go.
    expect(await handleUpdate(context(), said(`/start ${await codeFor(second)}`, 701))).toBe("linked");
    expect([(await linkOf(context(), { userId: first })).linked, (await linkOf(context(), { userId: second })).linked]).toEqual([false, true]);
    // The second person links another account: the first account is let go.
    expect(await handleUpdate(context(), said(`/start ${await codeFor(second)}`, 702))).toBe("linked");
    const active = await db.owner.query("SELECT telegram_user_id::text AS id FROM app.telegram_links WHERE person_id = $1 AND unlinked_at IS NULL", [second]);
    expect(active.rows).toEqual([{ id: "702" }]);

    expect(await handleUpdate(context(), said("/stop", 702))).toBe("unlinked");
    expect((await linkOf(context(), { userId: second })).linked).toBe(false);

    expect(await handleUpdate(context(), said(`/start ${await codeFor(first)}`, 703))).toBe("linked");
    value(await unlink(context(), { userId: first }, { idempotencyKey: key() }));
    expect((await linkOf(context(), { userId: first })).linked).toBe(false);
    const ways = await db.owner.query("SELECT unlinked_by FROM app.telegram_links WHERE telegram_user_id IN (701, 702, 703) ORDER BY linked_at, id");
    expect(ways.rows.map((r) => (r as { unlinked_by: string | null }).unlinked_by)).toEqual(["relinked", "relinked", "bot_stop", "person"]);
  });

  it("is refused when Telegram is not set up, or the request cannot be read", async () => {
    const off = context({ telegram: { ...context().telegram, botToken: null } });
    expect(failure(await makeLinkCode(off, { userId: person() }, { idempotencyKey: key() }))).toEqual({ code: "TELEGRAM_UNAVAILABLE" });
    expect(failure(await makeLinkCode(context(), { userId: person() }, { idempotencyKey: "" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await unlink(context(), { userId: person() }, { idempotencyKey: "" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(await sendTelegram(off)).toEqual({ sent: 0, later: 0 });
  });
});

describe("what the bot says", () => {
  it("goes one to a chat each round, waits when Telegram asks, and lets go of a chat that blocked the bot", async () => {
    const who = person();
    await handleUpdate(context(), said(`/start ${await codeFor(who)}`, 801));
    await handleUpdate(context(), said("hello", 801));
    await handleUpdate(context(), said("/start", 802));
    // One to each chat this round; the second to 801 waits for the next.
    expect(await sendTelegram(context())).toEqual({ sent: 2, later: 1 });
    await ready();
    bot.answer = () => ({ ok: false, status: 429, retryAfterSeconds: 7, description: "Too Many Requests" });
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 1 });
    const waits = await db.owner.query(
      "SELECT last_error, available_at > now() + interval '5 seconds' AS waits FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL",
    );
    expect(waits.rows).toEqual([{ last_error: "TELEGRAM_SLOW_DOWN", waits: true }]);
    await ready();
    bot.answer = () => ({ ok: false, status: 403, retryAfterSeconds: null, description: "Forbidden: bot was blocked by the user" });
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 0 });
    expect((await linkOf(context(), { userId: who })).linked).toBe(false);
    const setAside = await db.owner.query(
      "SELECT last_error FROM app.outbox WHERE topic = 'telegram.send' AND dead_at IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    );
    expect(setAside.rows).toEqual([{ last_error: "TELEGRAM_403" }]);
  });
});

describe("when Telegram is down, or a message cannot be read", () => {
  it("tries again later with a growing wait, sets aside after many tries, and never sends what it cannot read", async () => {
    await handleUpdate(context(), said("/start", 811));
    bot.answer = () => ({ ok: false, status: 502, retryAfterSeconds: null, description: "HTTP_502" });
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 1 });
    const after = await db.owner.query("SELECT failures, last_error FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL");
    expect(after.rows).toEqual([{ failures: 1, last_error: "TELEGRAM_UNAVAILABLE" }]);
    await db.owner.query("UPDATE app.outbox SET failures = $1, available_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL", [
      TELEGRAM_LIMITS.tries - 1,
    ]);
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 0 });
    const gaveUp = await db.owner.query("SELECT last_error FROM app.outbox WHERE topic = 'telegram.send' AND dead_at IS NOT NULL ORDER BY id DESC LIMIT 1");
    expect(gaveUp.rows).toEqual([{ last_error: "TELEGRAM_GAVE_UP" }]);

    await db.owner.query("INSERT INTO app.outbox (topic, payload, mode) VALUES ('telegram.send', $1, 'test'), ('telegram.send', $2, 'test')", [
      JSON.stringify({ chatId: 5, text: "x" }),
      JSON.stringify({ chatId: "5" }),
    ]);
    bot.calls.length = 0;
    expect(await sendTelegram(context())).toEqual({ sent: 0, later: 0 });
    expect(bot.calls).toEqual([]);
    const unread = await db.owner.query("SELECT count(*)::int AS n FROM app.outbox WHERE last_error = 'TELEGRAM_BAD_MESSAGE'");
    expect(unread.rows).toEqual([{ n: 2 }]);
  });

  it("sends a button with a message when it has one", async () => {
    await tell(db.owner, context().mode, "821", "A deal changed", { text: "Open the deal", url: "https://example.test/deals/1" });
    await sendTelegram(context());
    expect(bot.calls[0]?.payload).toEqual({
      chat_id: "821",
      text: "A deal changed",
      reply_markup: { inline_keyboard: [[{ text: "Open the deal", url: "https://example.test/deals/1" }]] },
    });
  });
});

describe("the bot's webhook", () => {
  const post = (body: unknown, secret?: string) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram",
      headers: { "content-type": "application/json", ...(secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret }) },
      payload: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("answers only Telegram, by its secret header, and handles what it sends", async () => {
    const who = person();
    const code = await codeFor(who);
    for (const secret of [undefined, "wrong", "s".repeat(39)]) expect((await post(said(`/start ${code}`, 901), secret)).statusCode).toBe(404);
    expect((await linkOf(context(), { userId: who })).linked).toBe(false);
    expect((await post(said(`/start ${code}`, 901), "s".repeat(40))).statusCode).toBe(200);
    expect((await linkOf(context(), { userId: who })).linked).toBe(true);
    // With Telegram off, there is nothing here, whatever the header.
    const off = buildServer({ ctx: context({ telegram: { ...context().telegram, botToken: null } }), auth: testAuthenticator() });
    const unset = await off.inject({
      method: "POST",
      url: "/v1/webhooks/telegram",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "s".repeat(40) },
      payload: "{}",
    });
    expect(unset.statusCode).toBe(404);
    await off.close();
    // Something that is not JSON is answered all the same: Telegram would only send it again.
    expect((await post("not json", "s".repeat(40))).statusCode).toBe(200);
  });

  it("gives a signed-in person a link code and their link's state over HTTP, and unlinks", async () => {
    const who = person();
    const headers = { "x-test-user": who, "idempotency-key": key() };
    const made = await app.inject({ method: "POST", url: "/v1/telegram/link-code", headers });
    expect(made.statusCode).toBe(201);
    expect(JSON.parse(made.body).url).toMatch(/^https:\/\/t\.me\/escrow_test_bot\?start=/);
    await handleUpdate(context(), said(`/start ${JSON.parse(made.body).code}`, 950));
    const state = await app.inject({ method: "GET", url: "/v1/telegram/link", headers: { "x-test-user": who } });
    expect(JSON.parse(state.body)).toEqual({ linked: true, linkedAt: START });
    expect(state.body).not.toContain("950");
    const gone = await app.inject({ method: "POST", url: "/v1/telegram/unlink", headers: { "x-test-user": who, "idempotency-key": key() } });
    expect([gone.statusCode, JSON.parse(gone.body)]).toEqual([200, { linked: false }]);
  });
});
