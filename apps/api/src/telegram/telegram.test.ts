import { freshDatabase, type TestDatabase } from "@escrow/ledger/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKit, failure, START, value } from "../../test/kit.js";
import { linkTelegram, codeFor as makeCode, nextUpdate, pressed, said, sendRound } from "../../test/telegram.js";
import { testAuthenticator } from "../http/auth.js";
import { buildServer } from "../http/server.js";
import { allMigrations } from "../platform/migrations.js";
import { databasePacer } from "./pace.js";
import { BOT_TEXT, forgetTelegram, handleUpdate, linkOf, makeLinkCode, sendTelegram, TELEGRAM_LIMITS, tell, unlink } from "./telegram.js";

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

/** The outbox waits by the database's clock: what is waiting is made ready now. */
const ready = () => db.owner.query("UPDATE app.outbox SET available_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL");
const codeFor = (who: string) => makeCode(context(), who, key());
const link = (who: string, from: number) => linkTelegram(context(), who, from, key());
const waitingFor = async (chat: string): Promise<number> =>
  (
    (await db.owner.query("SELECT count(*)::int AS n FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL AND payload ->> 'chatId' = $1", [chat]))
      .rows[0] as { n: number }
  ).n;

describe("linking a Telegram account", () => {
  it("gives a one-use code that opens the bot, shown once; the Telegram user confirms by the account's number, then it links", async () => {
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

    const code = made.code as string;
    expect(await handleUpdate(context(), said(`/start ${code}`, 501))).toBe("confirm");
    // Not linked until confirmed.
    expect((await linkOf(context(), { userId: who })).linked).toBe(false);
    // Someone else pressing a button with the same data: not theirs to press.
    expect(await handleUpdate(context(), pressed(code, 599))).toBe("bad_code");
    expect(await handleUpdate(context(), pressed(code, 501))).toBe("linked");
    expect(await linkOf(context(), { userId: who })).toEqual({ linked: true, linkedAt: START });
    // Used: a second /start, or a second press, is refused.
    expect(await handleUpdate(context(), said(`/start ${code}`, 502))).toBe("bad_code");
    expect(await handleUpdate(context(), pressed(code, 501))).toBe("bad_code");

    bot.calls.length = 0;
    for (let round = 0; round < 3; round += 1) {
      await sendRound(context());
      await ready();
    }
    const said501 = bot.calls.filter((c) => c.payload["chat_id"] === "501").map((c) => c.payload["text"]);
    expect(said501).toEqual([BOT_TEXT.confirm(who), BOT_TEXT.linked]);
    const confirm = bot.calls.find((c) => c.payload["text"] === BOT_TEXT.confirm(who))?.payload;
    expect(confirm?.["reply_markup"]).toEqual({
      inline_keyboard: [[{ text: BOT_TEXT.confirmButton, callback_data: expect.stringMatching(/^link:[0-9a-f]{24}$/) }]],
    });
    // Every press is answered, so Telegram stops waiting.
    expect(bot.calls.filter((c) => c.method === "answerCallbackQuery")).toHaveLength(3);
  });

  it("names a real account by its number, mostly hidden", async () => {
    const account = (
      await db.owner.query("INSERT INTO app.accounts (mode, phone, created_at) VALUES ('test', '+251911234567', now()) RETURNING id::text AS id")
    ).rows[0] as { id: string };
    await handleUpdate(context(), said(`/start ${await codeFor(account.id)}`, 511));
    await sendRound(context());
    expect(bot.calls.at(-1)?.payload["text"]).toBe(BOT_TEXT.confirm("09•• ••• 567"));
  });

  it("links only the code its button was shown for: someone else's link sent to a person cannot replace their own", async () => {
    const victim = person();
    const attacker = person();
    const own = await codeFor(victim);
    const theirs = await codeFor(attacker);
    expect(await handleUpdate(context(), said(`/start ${own}`, 521))).toBe("confirm");
    expect(await handleUpdate(context(), said(`/start ${theirs}`, 521))).toBe("confirm");
    // The person presses the button under their own account's number.
    expect(await handleUpdate(context(), pressed(own, 521))).toBe("linked");
    expect([(await linkOf(context(), { userId: victim })).linked, (await linkOf(context(), { userId: attacker })).linked]).toEqual([true, false]);
    // A press that is not "Yes, link", or not in a private chat, does nothing.
    expect(await handleUpdate(context(), pressed(theirs, 521, { data: "something" }))).toBe("ignored");
    expect(await handleUpdate(context(), pressed(theirs, 521, { type: "group" }))).toBe("ignored");
    expect(await handleUpdate(context(), { update_id: nextUpdate(), callback_query: { id: 5 } })).toBe("ignored");
    expect((await linkOf(context(), { userId: attacker })).linked).toBe(false);
  });

  it("keeps a code for the first Telegram user who opens it: a link that leaks later cannot be taken (review of #160)", async () => {
    const owner = person();
    const code = await codeFor(owner);
    expect(await handleUpdate(context(), said(`/start ${code}`, 541))).toBe("confirm");
    // Someone else opens the same link: refused, and the owner's button still works.
    expect(await handleUpdate(context(), said(`/start ${code}`, 542))).toBe("bad_code");
    expect(await handleUpdate(context(), pressed(code, 542))).toBe("bad_code");
    expect(await handleUpdate(context(), said(`/start ${code}`, 541))).toBe("confirm");
    expect(await handleUpdate(context(), pressed(code, 541))).toBe("linked");
    expect((await linkOf(context(), { userId: owner })).linked).toBe(true);
  });

  it("refuses an old code, and handles each update once, only in private chats", async () => {
    const who = person();
    const code = await codeFor(who);
    clock.now = START + (TELEGRAM_LIMITS.codeMinutes + 1) * 60_000;
    expect(await handleUpdate(context(), said(`/start ${code}`, 601))).toBe("bad_code");
    clock.now = START;
    const fresh = await codeFor(who);
    const update = said(`/start ${fresh}`, 602);
    expect(await handleUpdate(context(), update)).toBe("confirm");
    expect(await handleUpdate(context(), update)).toBe("repeat");
    // Offered, then run out before the press.
    clock.now = START + (TELEGRAM_LIMITS.codeMinutes + 1) * 60_000;
    expect(await handleUpdate(context(), pressed(fresh, 602))).toBe("bad_code");
    clock.now = START;
    expect(await handleUpdate(context(), said("/start", 603))).toBe("welcome");
    expect(await handleUpdate(context(), said("hello?", 604))).toBe("help");
    expect(await handleUpdate(context(), said(`/start ${await codeFor(person())}`, 605, -100, "group"))).toBe("ignored");
    expect(await handleUpdate(context(), said("/stop@escrow_test_bot", 699))).toBe("unlinked");
    const nobody = { update_id: nextUpdate(), message: { text: "/start", chat: { id: 1, type: "private" } } };
    expect(await handleUpdate(context(), nobody)).toBe("ignored");
    for (const odd of [null, "x", {}, { update_id: "1" }, { update_id: nextUpdate() }, { update_id: nextUpdate(), message: { text: 5 } }])
      expect(await handleUpdate(context(), odd)).toBe("ignored");
  });

  it("keeps one Telegram account per person, and one person per account, and tells a chat that loses its link", async () => {
    const first = person();
    const second = person();
    await link(first, 701);
    // The same Telegram account links the second person: the first is let go.
    await link(second, 701);
    expect([(await linkOf(context(), { userId: first })).linked, (await linkOf(context(), { userId: second })).linked]).toEqual([false, true]);
    // The second person links another account: the first account is let go, and its chat told.
    await link(second, 702);
    const active = await db.owner.query("SELECT telegram_user_id::text AS id FROM app.telegram_links WHERE person_id = $1 AND unlinked_at IS NULL", [second]);
    expect(active.rows).toEqual([{ id: "702" }]);
    const told = await db.owner.query("SELECT 1 FROM app.outbox WHERE done_at IS NULL AND payload ->> 'chatId' = '701' AND payload ->> 'text' = $1", [
      BOT_TEXT.replaced,
    ]);
    expect(told.rows).toHaveLength(1);

    expect(await handleUpdate(context(), said("/stop", 702))).toBe("unlinked");
    expect((await linkOf(context(), { userId: second })).linked).toBe(false);

    await link(first, 703);
    value(await unlink(context(), { userId: first }, { idempotencyKey: key() }));
    expect((await linkOf(context(), { userId: first })).linked).toBe(false);
    const ways = await db.owner.query("SELECT unlinked_by FROM app.telegram_links WHERE telegram_user_id IN (701, 702, 703) ORDER BY linked_at, id");
    expect(ways.rows.map((r) => (r as { unlinked_by: string | null }).unlinked_by)).toEqual(["relinked", "relinked", "bot_stop", "person"]);
  });

  it("links once when two presses come together, for one person or one Telegram account, and never fails (review of #154)", async () => {
    const who = person();
    const [a, b] = [await codeFor(who), await codeFor(who)];
    await handleUpdate(context(), said(`/start ${a}`, 711));
    await handleUpdate(context(), said(`/start ${b}`, 712));
    const both = await Promise.all([handleUpdate(context(), pressed(a, 711)), handleUpdate(context(), pressed(b, 712))]);
    expect(both).toEqual(["linked", "linked"]);
    const live = await db.owner.query("SELECT count(*)::int AS n FROM app.telegram_links WHERE person_id = $1 AND unlinked_at IS NULL", [who]);
    expect(live.rows).toEqual([{ n: 1 }]);

    const [one, two] = [person(), person()];
    const [c, d] = [await codeFor(one), await codeFor(two)];
    await handleUpdate(context(), said(`/start ${c}`, 713));
    await handleUpdate(context(), said(`/start ${d}`, 713));
    expect(await Promise.all([handleUpdate(context(), pressed(c, 713)), handleUpdate(context(), pressed(d, 713))])).toEqual(["linked", "linked"]);
    const account = await db.owner.query("SELECT count(*)::int AS n FROM app.telegram_links WHERE telegram_user_id = 713 AND unlinked_at IS NULL");
    expect(account.rows).toEqual([{ n: 1 }]);
  });

  it("answers a flood of messages from one chat once, so others' notices are not held up (review of #154)", async () => {
    for (let n = 0; n < 40; n += 1) await handleUpdate(context(), said(n % 2 === 0 ? "hello" : "/start nonsense", 731));
    expect(await waitingFor("731")).toBe(1);
    await sendRound(context());
    await ready();
    await handleUpdate(context(), said("hello", 731));
    expect(await waitingFor("731")).toBe(1);
  });

  it("gives a person a few link codes in ten minutes, then refuses (review of #154)", async () => {
    const who = person();
    // Asked for all at once, still only the limit is given (review of #160).
    const asked = await Promise.all(
      Array.from({ length: TELEGRAM_LIMITS.codesPerTenMinutes + 3 }, () => makeLinkCode(context(), { userId: who }, { idempotencyKey: key() })),
    );
    expect(asked.filter((each) => each.ok).length).toBe(TELEGRAM_LIMITS.codesPerTenMinutes);
    expect(failure(await makeLinkCode(context(), { userId: who }, { idempotencyKey: key() }))).toEqual({ code: "TOO_MANY_LINK_CODES" });
    clock.now = START + 11 * 60_000;
    expect(await codeFor(who)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("forgets old update ids and codes long run out", async () => {
    await handleUpdate(context(), said("hello", 741));
    await db.owner.query(
      "UPDATE app.telegram_updates SET received_at = now() - interval '3 days' WHERE update_id = (SELECT max(update_id) FROM app.telegram_updates)",
    );
    await codeFor(person());
    clock.now = START + 2 * 24 * 3_600_000;
    const forgotten = await forgetTelegram(context());
    expect(forgotten.updates).toBe(1);
    expect(forgotten.codes).toBeGreaterThanOrEqual(1);
    const left = await db.owner.query(
      `SELECT count(*)::int AS n FROM app.telegram_link_codes WHERE expires_at < to_timestamp($1 / 1000.0) - interval '1 day'`,
      [clock.now],
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });

  it("is refused when Telegram is not set up, or the request cannot be read", async () => {
    const off = context({ telegram: { ...context().telegram, botToken: null } });
    expect(failure(await makeLinkCode(off, { userId: person() }, { idempotencyKey: key() }))).toEqual({ code: "TELEGRAM_UNAVAILABLE" });
    expect(failure(await makeLinkCode(context(), { userId: person() }, { idempotencyKey: "" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(failure(await unlink(context(), { userId: person() }, { idempotencyKey: "" }))).toEqual({ code: "IDEMPOTENCY_KEY_INVALID" });
    expect(await sendRound(off)).toEqual({ sent: 0, later: 0 });
  });
});

describe("what the bot says", () => {
  it("goes one to a chat each round, waits when Telegram asks, and lets go of a chat that blocked the bot", async () => {
    const who = person();
    await link(who, 801);
    await handleUpdate(context(), said("/start", 802));
    await tell(db.owner, context().mode, "801", "A second word");
    // Three to 801 (the confirmation, linked, the second word) and one to 802; and the answer to the press.
    expect(await sendRound(context())).toEqual({ sent: 3, later: 2 });
    await ready();
    bot.answer = () => ({ ok: false, status: 429, retryAfterSeconds: 7, description: "Too Many Requests" });
    // Telegram asks to wait: the rest of the round waits with it.
    expect(await sendRound(context())).toEqual({ sent: 0, later: 2 });
    const waits = await db.owner.query(
      "SELECT last_error, available_at > now() + interval '5 seconds' AS waits FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL ORDER BY id",
    );
    expect(waits.rows).toEqual([
      { last_error: "TELEGRAM_SLOW_DOWN", waits: true },
      { last_error: "TELEGRAM_WAITING", waits: true },
    ]);
    await ready();
    bot.answer = () => ({ ok: false, status: 403, retryAfterSeconds: null, description: "Forbidden: bot was blocked by the user" });
    await sendRound(context());
    expect((await linkOf(context(), { userId: who })).linked).toBe(false);
    const setAside = await db.owner.query(
      "SELECT DISTINCT last_error FROM app.outbox WHERE topic = 'telegram.send' AND dead_at IS NOT NULL AND payload ->> 'chatId' = '801'",
    );
    expect(setAside.rows).toEqual([{ last_error: "TELEGRAM_403" }]);
  });

  it("lets go of a chat Telegram no longer knows, and sets aside other refusals", async () => {
    const who = person();
    await link(who, 811);
    for (let round = 0; round < 3; round += 1) {
      await sendRound(context());
      await ready();
    }
    await tell(db.owner, context().mode, "811", "One");
    bot.answer = () => ({ ok: false, status: 400, retryAfterSeconds: null, description: "Bad Request: chat not found" });
    await sendRound(context());
    expect((await linkOf(context(), { userId: who })).linked).toBe(false);
    await tell(db.owner, context().mode, "812", "Two");
    bot.answer = () => ({ ok: false, status: 400, retryAfterSeconds: null, description: "Bad Request: message is too long" });
    expect(await sendRound(context())).toEqual({ sent: 0, later: 0 });
    const aside = await db.owner.query("SELECT last_error FROM app.outbox WHERE payload ->> 'chatId' = '812'");
    expect(aside.rows).toEqual([{ last_error: "TELEGRAM_400" }]);
  });
});

describe("when Telegram is down, or a message cannot be read", () => {
  it("stops the round at the first failure, tries again later with a growing wait, and sets aside after many tries", async () => {
    for (const chat of ["821", "822", "823"]) await tell(db.owner, context().mode, chat, "Hello");
    bot.answer = () => ({ ok: false, status: 502, retryAfterSeconds: null, description: "HTTP_502" });
    expect(await sendRound(context())).toEqual({ sent: 0, later: 3 });
    // One call, not three: the others wait without trying.
    expect(bot.calls).toHaveLength(1);
    const after = await db.owner.query("SELECT failures, last_error FROM app.outbox WHERE topic = 'telegram.send' AND done_at IS NULL ORDER BY id");
    expect(after.rows).toEqual([
      { failures: 1, last_error: "TELEGRAM_UNAVAILABLE" },
      { failures: 0, last_error: "TELEGRAM_WAITING" },
      { failures: 0, last_error: "TELEGRAM_WAITING" },
    ]);
    await db.owner.query("UPDATE app.outbox SET failures = $1, available_at = now() WHERE topic = 'telegram.send' AND done_at IS NULL", [
      TELEGRAM_LIMITS.tries - 1,
    ]);
    await sendRound(context());
    const gaveUp = await db.owner.query("SELECT last_error FROM app.outbox WHERE topic = 'telegram.send' AND dead_at IS NOT NULL ORDER BY id DESC LIMIT 1");
    expect(gaveUp.rows).toEqual([{ last_error: "TELEGRAM_GAVE_UP" }]);
  });

  it("keeps the messages when Telegram refuses the bot's token, rather than throwing them away (review of #154)", async () => {
    await tell(db.owner, context().mode, "831", "Hello");
    bot.answer = () => ({ ok: false, status: 401, retryAfterSeconds: null, description: "Unauthorized" });
    expect(await sendRound(context())).toEqual({ sent: 0, later: 1 });
    const kept = await db.owner.query("SELECT last_error, dead_at, failures FROM app.outbox WHERE payload ->> 'chatId' = '831'");
    expect(kept.rows).toEqual([{ last_error: "TELEGRAM_TOKEN_REFUSED", dead_at: null, failures: 0 }]);
    // However long the token stays wrong, no message is counted as failing, so none is ever set aside for it (review of #160).
    await db.owner.query("UPDATE app.outbox SET available_at = now(), failures = $1 WHERE payload ->> 'chatId' = '831'", [TELEGRAM_LIMITS.tries - 1]);
    expect(await sendRound(context())).toEqual({ sent: 0, later: 1 });
    const still = await db.owner.query("SELECT dead_at, failures FROM app.outbox WHERE payload ->> 'chatId' = '831'");
    expect(still.rows).toEqual([{ dead_at: null, failures: TELEGRAM_LIMITS.tries - 1 }]);
  });

  it("never sends what it cannot read", async () => {
    await db.owner.query(
      "INSERT INTO app.outbox (topic, payload, mode) VALUES ('telegram.send', $1, 'test'), ('telegram.send', $2, 'test'), ('telegram.send', $3, 'test')",
      [JSON.stringify({ chatId: 5, text: "x" }), JSON.stringify({ chatId: "5" }), JSON.stringify({ method: "answerCallbackQuery", callbackQueryId: 7 })],
    );
    expect(await sendRound(context())).toEqual({ sent: 0, later: 0 });
    expect(bot.calls).toEqual([]);
    const unread = await db.owner.query("SELECT count(*)::int AS n FROM app.outbox WHERE last_error = 'TELEGRAM_BAD_MESSAGE'");
    expect(unread.rows).toEqual([{ n: 3 }]);
  });

  it("keeps Telegram's limits across every worker, by the database's clock: one in any second to a chat, a burst then one each 50 ms in all", async () => {
    const pacer = databasePacer(db.app);
    const paced = () => sendTelegram({ ...context(), pacer });
    const passed = (seconds: number) => db.owner.query("UPDATE app.telegram_pace SET next_at = next_at - make_interval(secs => $1)", [seconds]);
    await db.owner.query("DELETE FROM app.telegram_pace");

    // Two workers, one after the other: the second may not write to the chat the first just did, and is told how long to wait.
    await tell(db.owner, context().mode, "851", "One");
    expect(await paced()).toEqual({ sent: 1, later: 0 });
    await tell(db.owner, context().mode, "851", "Two");
    expect(await paced()).toEqual({ sent: 0, later: 1 });
    const waiting = await db.owner.query(
      "SELECT last_error, available_at > now() AS waits, available_at <= now() + interval '1 second' AS within FROM app.outbox WHERE payload ->> 'chatId' = '851' AND done_at IS NULL",
    );
    expect(waiting.rows).toEqual([{ last_error: "TELEGRAM_ONE_A_SECOND", waits: true, within: true }]);
    // A second on, it goes: one a second, not one in two.
    await passed(1);
    await ready();
    expect(await paced()).toEqual({ sent: 1, later: 0 });

    // Many workers asking for one chat at the same moment: one turn is given.
    const asked = await Promise.all(Array.from({ length: 8 }, () => pacer("test", "852")));
    expect(asked.filter((turn) => turn.allowed)).toHaveLength(1);
    // An answer to a button press goes to no chat: only the pace of all chats, kept apart for each mode.
    expect(await pacer("live", null)).toEqual({ allowed: true });
    expect((await db.owner.query("SELECT key FROM app.telegram_pace WHERE key LIKE 'live:%'")).rows).toEqual([{ key: "live:all" }]);

    // All chats together: a burst of five, then one each 50 ms, so never more than 25 in a second.
    await db.owner.query("DELETE FROM app.telegram_pace");
    const began = performance.now();
    const turns = [];
    for (let n = 0; n < 30; n += 1) turns.push(await pacer("test", `86${n}`));
    const tookMs = performance.now() - began;
    const given = turns.filter((turn) => turn.allowed).length;
    expect(given).toBeGreaterThanOrEqual(5);
    expect(given).toBeLessThanOrEqual(5 + Math.ceil(tookMs / 50) + 1);

    // When all chats' turns are used, nothing more is sent this round, nothing is lost, and no chat's own turn is spent.
    await db.owner.query("DELETE FROM app.telegram_pace");
    await db.owner.query("INSERT INTO app.telegram_pace (key, next_at) VALUES ('test:all', clock_timestamp() + interval '3 seconds')");
    for (const chat of ["871", "872"]) await tell(db.owner, context().mode, chat, "Hello");
    bot.calls.length = 0;
    expect(await paced()).toEqual({ sent: 0, later: 2 });
    expect(bot.calls).toEqual([]);
    const held = await db.owner.query(
      "SELECT last_error, failures, available_at > now() + interval '2 seconds' AS waits FROM app.outbox WHERE payload ->> 'chatId' IN ('871', '872') ORDER BY id",
    );
    expect(held.rows).toEqual([
      { last_error: "TELEGRAM_WAITING", failures: 0, waits: true },
      { last_error: "TELEGRAM_WAITING", failures: 0, waits: true },
    ]);
    const chatTurn = await db.owner.query("SELECT next_at <= clock_timestamp() AS free FROM app.telegram_pace WHERE key = 'test:chat:871'");
    expect(chatTurn.rows).toEqual([{ free: true }]);

    // Paces long past are forgotten with the rest.
    await passed(7_200);
    // All chats, and the one chat asked about before the round stopped.
    expect((await forgetTelegram(context())).paces).toBeGreaterThanOrEqual(2);
  });

  it("sends a button with a message when it has one", async () => {
    await tell(db.owner, context().mode, "841", "A deal changed", { text: "Open the deal", url: "https://example.test/deals/1" });
    await sendRound(context());
    expect(bot.calls[0]?.payload).toEqual({
      chat_id: "841",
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
    expect((await post(said(`/start ${code}`, 901), "s".repeat(40))).statusCode).toBe(200);
    expect((await post(pressed(code, 901), "s".repeat(40))).statusCode).toBe(200);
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
    const code = JSON.parse(made.body).code as string;
    await handleUpdate(context(), said(`/start ${code}`, 950));
    await handleUpdate(context(), pressed(code, 950));
    const state = await app.inject({ method: "GET", url: "/v1/telegram/link", headers: { "x-test-user": who } });
    expect(JSON.parse(state.body)).toEqual({ linked: true, linkedAt: START });
    expect(state.body).not.toContain("950");
    const gone = await app.inject({ method: "POST", url: "/v1/telegram/unlink", headers: { "x-test-user": who, "idempotency-key": key() } });
    expect([gone.statusCode, JSON.parse(gone.body)]).toEqual([200, { linked: false }]);
  });
});
