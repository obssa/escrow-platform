import { randomBytes, timingSafeEqual } from "node:crypto";
import { err, type Mode, ok, type Result, unwrap } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { sha256 } from "../accounts/account-flow.js";
import { MS, TS } from "../deals/agreement-flow.js";
import { phoneHint } from "../organisations/org-flow.js";
import { type Pool, transact, transactAsPerson } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { backoffSeconds, failedOnce, finish, publish, retryLater, setAside, takeOutbox } from "../platform/queue.js";
import type { TelegramCall } from "../platform/telegram-client.js";
import { forgetPaces, type Pacer } from "./pace.js";

/**
 * A person's Telegram (R5 step 2; docs/adr/0008-telegram.md). A signed-in person asks for a one-use link code; the
 * bot's `/start <code>` links that Telegram account and chat to them, and `/stop` (or the web app) unlinks it. The
 * bot's updates come to a webhook that answers only to Telegram's secret header; each is handled once. What the bot
 * says goes through the outbox, at most one message to a chat each round and a few dozen in all (claims register T7).
 * Telegram never moves money and never stands in for signing in.
 */

export interface TelegramSettings {
  /** TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and TELEGRAM_BOT_USERNAME: all three, or Telegram is off. */
  readonly botToken: string | null;
  readonly webhookSecret: string | null;
  readonly botUsername: string | null;
  /** The web app's origin (PASSKEY_ORIGIN), for the button that opens a deal. Over http (local), no button is sent. */
  readonly webOrigin: string;
  /** The Bot API (platform/telegram-client.ts); in tests, a recorder. */
  readonly call: TelegramCall;
}

export interface TelegramContext {
  readonly pool: Pool;
  readonly mode: Mode;
  readonly now: () => number;
  readonly telegram: TelegramSettings;
  /** Telegram's limits, kept by every worker together by the database's clock (R6; ADR 0009; pace.ts). */
  readonly pacer: Pacer;
}

/** A message Telegram has not taken after `tries` failures (about a day of waiting) is set aside. */
export const TELEGRAM_LIMITS = {
  codeMinutes: 10,
  codesPerTenMinutes: 5,
  perRound: 25,
  tries: 30,
  /** The longest a round of sending runs before what is left waits; well inside the lease. */
  stepSeconds: 30,
  leaseSeconds: 120,
} as const;
export type TelegramError = IdempotencyError | { readonly code: "TELEGRAM_UNAVAILABLE" } | { readonly code: "TOO_MANY_LINK_CODES" };

export const isOn = (settings: TelegramSettings): boolean => settings.botToken !== null && settings.webhookSecret !== null && settings.botUsername !== null;

/* ---- What the bot says: short, in Amharic and English, never anyone's details ---- */

export const BOT_TEXT = {
  linked: "ቴሌግራምዎ ከኤስክሮው መለያዎ ጋር ተገናኝቷል። ስለ ስምምነቶችዎ እዚህ እንነግርዎታለን።\n\nYour Telegram is linked to your escrow account. We will tell you about your deals here.",
  unlinked: "ቴሌግራምዎ ከመለያዎ ተለይቷል። ከእንግዲህ መልዕክት አንልክም።\n\nYour Telegram is unlinked from your account. We will not write to you again.",
  badCode:
    "ይህ የማገናኛ ኮድ አይሰራም፤ ጥቅም ላይ ውሏል ወይም ጊዜው አልፏል። ከድረ ገጹ አዲስ ይጠይቁ።\n\nThat link does not work: it was used or has run out. Ask for a new one in the web app.",
  welcome:
    'እንኳን ደህና መጡ። ለማገናኘት በድረ ገጹ ላይ በመለያዎ ገጽ "ቴሌግራምን አገናኝ" ይጫኑ።\n\nWelcome. To link your account, choose "Link Telegram" on your account page in the web app.',
  help: "ይህ ቦት ስለ ስምምነቶችዎ ይነግርዎታል። ገንዘብ የሚያንቀሳቅስ ማንኛውም ነገር በድረ ገጹ ላይ ይደረጋል። ለማቆም /stop ይጻፉ።\n\nThis bot tells you about your deals. Anything that moves money is done in the web app. Send /stop to stop.",
  confirm: (account: string) =>
    `ይህን ቴሌግራም ከ${account} መለያ ጋር ማገናኘት ይፈልጋሉ? የእርስዎ ቁጥር ካልሆነ አይጫኑ።\n\nLink this Telegram to the account ${account}? If that is not your number, do not press.`,
  confirmButton: "አዎ፣ አገናኝ · Yes, link",
  replaced: "ይህ ቴሌግራም ከእንግዲህ ከመለያዎ ጋር አልተገናኘም፤ ሌላ ቴሌግራም ተገናኝቷል።\n\nThis Telegram is no longer linked to your account: another Telegram was linked.",
} as const;

/** What the bot says when a person's deal moves (migration 0066 queues the kind; the words are written here). */
export const DEAL_TEXT: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    proposed: ["አዲስ ስምምነት ቀርቦልዎታል። ውሎቹን አንብበው ይቀበሉ ወይም ለውጥ ይጠይቁ።", "A deal was proposed to you. Read the terms, then accept or ask for a change."],
    changed: ["የስምምነቱ ውሎች ተቀይረዋል። አዲሱን ስሪት ያንብቡ።", "The terms of a deal changed. Read the new version."],
    agreed: ["ሁለታችሁም ተስማምታችኋል። ቀጥሎ ገዢው ይከፍላል።", "You both agreed. Next, the buyer pays."],
    funded: ["ገዢው ከፍሏል፤ ገንዘቡ በእኛ ተይዟል። ሻጩ አሁን ማቅረብ ይችላል።", "The buyer paid and the money is held. The seller can now deliver."],
    delivered: ["እቃው እንደደረሰ ተመዝግቧል። ገዢው ይፈትሻል።", "The item is marked as delivered. The buyer checks it."],
    disputed: ["በስምምነቱ ላይ ቅሬታ ቀርቧል። ገንዘቡ ውሳኔ እስኪሰጥ ይቆያል።", "A dispute was opened on a deal. The money stays held until it is decided."],
    decided: ["በቅሬታው ላይ ውሳኔ ተሰጥቷል።", "The dispute on a deal was decided."],
    released: ["ገዢው ተቀብሏል፤ ገንዘቡ ለሻጩ ይላካል።", "The buyer accepted. The money goes to the seller."],
    cancelled: ["ስምምነቱ ተሰርዟል።", "A deal was cancelled."],
    expired: ["ስምምነቱ ጊዜው አልፏል።", "A deal ran out of time."],
    payout_paid: ["ገንዘቡ ተልኮልዎታል።", "The money for a deal was sent to you."],
    refund_paid: ["ገንዘብዎ ተመልሷል።", "Your money for a deal was sent back to you."],
  }).map(([kind, [amharic, english]]) => [kind, `${amharic}\n\n${english}`]),
);
export const OPEN_DEAL = "ስምምነቱን ይክፈቱ · Open the deal";

/** A button under a message: an address to open, or (`data`) a press the bot is told of. */
export type Button = { readonly text: string; readonly url: string } | { readonly text: string; readonly data: string };

/** Queues a message to a chat, in the same transaction as whatever it tells of. */
export async function tell(tx: Queryable, mode: Mode, chatId: string, text: string, button?: Button): Promise<void> {
  await publish(tx, mode, "telegram.send", { chatId, text, ...(button === undefined ? {} : { button: { ...button } }) });
}

/* ---- Link codes, asked for in the web app ---- */

/**
 * A one-use code for the bot's `/start`, and the address that opens the bot with it. Shown once: a repeat of the
 * request gets `code: null` (never stored in the clear, not even in the record of the request). At most a few in ten
 * minutes for a person.
 */
export async function makeLinkCode(
  ctx: TelegramContext,
  person: { readonly userId: string },
  input: { readonly idempotencyKey: string },
): Promise<Result<Answer<{ readonly code: string | null; readonly url: string | null; readonly expiresAt: number }>, TelegramError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!isOn(ctx.telegram)) return err({ code: "TELEGRAM_UNAVAILABLE" });
  // 32 random bytes in base64url: 43 of the characters Telegram allows, inside its 64 (claims register T7).
  const code = randomBytes(32).toString("base64url");
  const expiresAt = ctx.now() + TELEGRAM_LIMITS.codeMinutes * 60_000;
  const done = await transactAsPerson(ctx.pool, person.userId, (tx) =>
    idempotent(
      tx,
      { scope: `user:${person.userId} telegram.code`, key: input.idempotencyKey, request: {} },
      async (): Promise<Result<{ expiresAt: number }, TelegramError>> => {
        // One at a time per person, so requests at once cannot all count the same codes and pass the limit together.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('telegram-codes:' || $1, 0))", [person.userId]);
        const recent = await tx.query(
          `SELECT count(*)::int AS n FROM app.telegram_link_codes WHERE mode = $1 AND person_id = $2 AND made_at > ${TS(3)} - interval '10 minutes'`,
          [ctx.mode, person.userId, ctx.now()],
        );
        if ((recent.rows[0] as { n: number }).n >= TELEGRAM_LIMITS.codesPerTenMinutes) return err({ code: "TOO_MANY_LINK_CODES" });
        await tx.query(`INSERT INTO app.telegram_link_codes (code_hash, person_id, mode, made_at, expires_at) VALUES ($1, $2, $3, ${TS(4)}, ${TS(5)})`, [
          sha256(code),
          person.userId,
          ctx.mode,
          ctx.now(),
          expiresAt,
        ]);
        return ok({ expiresAt });
      },
    ),
  );
  if (!done.ok) return done;
  const shown = !done.value.replayed;
  return ok({
    response: {
      code: shown ? code : null,
      url: shown ? `https://t.me/${ctx.telegram.botUsername}?start=${code}` : null,
      expiresAt: done.value.response.expiresAt,
    },
    replayed: done.value.replayed,
  });
}

/** Whether the person's Telegram is linked, and since when. Never the Telegram account itself. */
export async function linkOf(
  ctx: TelegramContext,
  person: { readonly userId: string },
): Promise<{ readonly linked: boolean; readonly linkedAt: number | null }> {
  const found = unwrap(
    await transactAsPerson(ctx.pool, person.userId, async (tx) =>
      ok(
        await tx.query(`SELECT ${MS("linked_at")} AS linked_at FROM app.telegram_links WHERE mode = $1 AND person_id = $2 AND unlinked_at IS NULL`, [
          ctx.mode,
          person.userId,
        ]),
      ),
    ),
  );
  const row = found.rows[0] as { linked_at: string } | undefined;
  return { linked: row !== undefined, linkedAt: row === undefined ? null : Number(row.linked_at) };
}

/** Unlinks the person's Telegram, from the web app; says so in the chat. Unlinking when not linked changes nothing. */
export async function unlink(
  ctx: TelegramContext,
  person: { readonly userId: string },
  input: { readonly idempotencyKey: string },
): Promise<Result<Answer<{ readonly linked: false }>, TelegramError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  return transactAsPerson(ctx.pool, person.userId, (tx) =>
    idempotent(tx, { scope: `user:${person.userId} telegram.unlink`, key: input.idempotencyKey, request: {} }, async () => {
      const gone = await tx.query(
        `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'person' WHERE mode = $1 AND person_id = $2 AND unlinked_at IS NULL RETURNING chat_id::text AS chat_id`,
        [ctx.mode, person.userId, ctx.now()],
      );
      for (const row of gone.rows as { chat_id: string }[]) await tell(tx, ctx.mode, row.chat_id, BOT_TEXT.unlinked);
      return ok({ linked: false as const });
    }),
  );
}

/** Forgets update ids older than two days and codes run out a day ago (review of #154). In the worker's polling rounds. */
export async function forgetTelegram(ctx: TelegramContext): Promise<{ readonly updates: number; readonly codes: number; readonly paces: number }> {
  const updates = await ctx.pool.query("DELETE FROM app.telegram_updates WHERE mode = $1 AND received_at < now() - interval '2 days' RETURNING 1", [ctx.mode]);
  const codes = await ctx.pool.query(`DELETE FROM app.telegram_link_codes WHERE mode = $1 AND expires_at < ${TS(2)} - interval '1 day' RETURNING 1`, [
    ctx.mode,
    ctx.now(),
  ]);
  return { updates: updates.rows.length, codes: codes.rows.length, paces: await forgetPaces(ctx.pool) };
}

/* ---- The bot's webhook ---- */

/** Whether a request carries Telegram's secret header for this bot (claims register T6), compared in constant time. */
export function fromTelegram(settings: TelegramSettings, header: string | undefined): boolean {
  if (!isOn(settings) || header === undefined) return false;
  const expected = Buffer.from(settings.webhookSecret as string);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type Chat = { readonly id?: unknown; readonly type?: unknown };
type Update = {
  readonly update_id?: unknown;
  readonly message?: { readonly text?: unknown; readonly from?: { readonly id?: unknown }; readonly chat?: Chat };
  /** A button under one of the bot's messages was pressed: here, "Yes, link". */
  readonly callback_query?: {
    readonly id?: unknown;
    readonly from?: { readonly id?: unknown };
    readonly data?: unknown;
    readonly message?: { readonly chat?: Chat };
  };
};

const START = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]{1,64}))?\s*$/;
const STOP = /^\/stop(?:@[A-Za-z0-9_]+)?\s*$/;
/** The confirm button's data: the start of the code's hash, so the button links the code it was shown for. */
const CONFIRM = /^link:([0-9a-f]{24})$/;

export type UpdateOutcome = "confirm" | "linked" | "bad_code" | "unlinked" | "welcome" | "help" | "repeat" | "ignored";

/**
 * Says something in a chat unless something is already waiting for it there: anyone can write to the bot, and a flood
 * of messages must not become a flood of answers that holds up everyone's notices (review of #154).
 */
async function replyOnce(tx: Queryable, mode: Mode, chatId: string, text: string, button?: Button): Promise<void> {
  const waiting = await tx.query(
    "SELECT 1 FROM app.outbox WHERE mode = $1 AND topic = 'telegram.send' AND done_at IS NULL AND payload ->> 'chatId' = $2 LIMIT 1",
    [mode, chatId],
  );
  if (waiting.rows.length === 0) await tell(tx, mode, chatId, text, button);
}

/** The account a code links to, as its owner recognises it: the number mostly hidden (a sandbox person, by name). */
async function accountHint(tx: Queryable, mode: Mode, personId: string): Promise<string> {
  const found = await tx.query("SELECT phone FROM app.accounts WHERE mode = $1 AND id::text = $2", [mode, personId]);
  const phone = (found.rows[0] as { phone: string } | undefined)?.phone;
  return phone === undefined ? personId.slice(0, 40) : phoneHint(phone);
}

/**
 * One update from Telegram, handled once by its `update_id`. `/start <code>` asks the Telegram user to confirm, by the
 * account's masked number, that this is their account; only their "Yes, link" links it, so a link sent by someone
 * else cannot tie a person's Telegram to another account unawares (review of #154). `/stop` unlinks; anything else in
 * a private chat gets a short help. Groups and other kinds of update are ignored. A code is looked up, never believed.
 */
export async function handleUpdate(ctx: TelegramContext, raw: unknown): Promise<UpdateOutcome> {
  const update = (typeof raw === "object" && raw !== null ? raw : {}) as Update;
  const updateId = update.update_id;
  if (typeof updateId !== "number" || !Number.isSafeInteger(updateId)) return "ignored";
  return unwrap(
    await transact(ctx.pool, async (tx) => {
      const fresh = await tx.query("INSERT INTO app.telegram_updates (mode, update_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING update_id", [
        ctx.mode,
        updateId,
      ]);
      if (fresh.rows.length === 0) return ok("repeat" as const);
      if (update.callback_query !== undefined) return ok(await confirmed(tx, ctx, update.callback_query));
      const message = update.message;
      const text = typeof message?.text === "string" ? message.text.trim() : null;
      const from = message?.from?.id;
      const chat = message?.chat?.id;
      if (text === null || typeof from !== "number" || typeof chat !== "number" || message?.chat?.type !== "private") return ok("ignored" as const);
      const chatId = String(chat);
      const start = START.exec(text);
      if (start !== null) {
        const code = start[1];
        if (code === undefined) {
          await replyOnce(tx, ctx.mode, chatId, BOT_TEXT.welcome);
          return ok("welcome" as const);
        }
        const hash = sha256(code);
        // Offered to this Telegram user; not used until they confirm. The first Telegram user to open a code keeps it: a
        // link that leaks later cannot be taken over by another.
        const found = await tx.query(
          `UPDATE app.telegram_link_codes SET offered_to = $3
            WHERE code_hash = $1 AND mode = $2 AND used_at IS NULL AND expires_at > ${TS(4)} AND (offered_to IS NULL OR offered_to = $3)
            RETURNING person_id`,
          [hash, ctx.mode, from, ctx.now()],
        );
        const person = (found.rows[0] as { person_id: string } | undefined)?.person_id;
        if (person === undefined) {
          await replyOnce(tx, ctx.mode, chatId, BOT_TEXT.badCode);
          return ok("bad_code" as const);
        }
        await tell(tx, ctx.mode, chatId, BOT_TEXT.confirm(await accountHint(tx, ctx.mode, person)), {
          text: BOT_TEXT.confirmButton,
          data: `link:${hash.slice(0, 24)}`,
        });
        return ok("confirm" as const);
      }
      if (STOP.test(text)) {
        await tx.query(
          `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'bot_stop' WHERE mode = $1 AND telegram_user_id = $2 AND unlinked_at IS NULL`,
          [ctx.mode, from, ctx.now()],
        );
        await replyOnce(tx, ctx.mode, chatId, BOT_TEXT.unlinked);
        return ok("unlinked" as const);
      }
      await replyOnce(tx, ctx.mode, chatId, BOT_TEXT.help);
      return ok("help" as const);
    }),
  );
}

/** "Yes, link" pressed: links the code shown with that button, if the same Telegram user was offered it and it is still good. */
async function confirmed(tx: Queryable, ctx: TelegramContext, callback: NonNullable<Update["callback_query"]>): Promise<UpdateOutcome> {
  const from = callback.from?.id;
  const chat = callback.message?.chat;
  const data = typeof callback.data === "string" ? CONFIRM.exec(callback.data) : null;
  if (typeof callback.id !== "string" || typeof from !== "number" || typeof chat?.id !== "number" || chat.type !== "private") return "ignored";
  const chatId = String(chat.id);
  // Telegram waits for every press to be answered; the answer itself says nothing.
  await publish(tx, ctx.mode, "telegram.send", { method: "answerCallbackQuery", callbackQueryId: callback.id });
  if (data === null) return "ignored";
  // One link at a time for this Telegram user, then for the person: two presses at once cannot both link (review of #154).
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('telegram-user:' || $1, 0))", [String(from)]);
  const used = await tx.query(
    `UPDATE app.telegram_link_codes SET used_at = ${TS(4)}
      WHERE mode = $1 AND offered_to = $2 AND left(code_hash, 24) = $3 AND used_at IS NULL AND expires_at > ${TS(4)} RETURNING person_id`,
    [ctx.mode, from, data[1], ctx.now()],
  );
  const person = (used.rows[0] as { person_id: string } | undefined)?.person_id;
  if (person === undefined) {
    await replyOnce(tx, ctx.mode, chatId, BOT_TEXT.badCode);
    return "bad_code";
  }
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('telegram-person:' || $1, 0))", [person]);
  // One Telegram account per person and one person per account: whatever was linked before gives way, and a chat that
  // loses its link is told.
  const before = await tx.query(
    `UPDATE app.telegram_links SET unlinked_at = ${TS(4)}, unlinked_by = 'relinked'
      WHERE mode = $1 AND unlinked_at IS NULL AND (person_id = $2 OR telegram_user_id = $3) RETURNING chat_id::text AS chat_id`,
    [ctx.mode, person, from, ctx.now()],
  );
  for (const row of before.rows as { chat_id: string }[]) if (row.chat_id !== chatId) await tell(tx, ctx.mode, row.chat_id, BOT_TEXT.replaced);
  await tx.query(`INSERT INTO app.telegram_links (person_id, mode, telegram_user_id, chat_id, linked_at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    person,
    ctx.mode,
    from,
    chat.id,
    ctx.now(),
  ]);
  await tell(tx, ctx.mode, chatId, BOT_TEXT.linked);
  return "linked";
}

/* ---- Sending what the bot says ---- */

type Message = {
  readonly chatId?: unknown;
  readonly text?: unknown;
  readonly button?: { readonly text?: unknown; readonly url?: unknown; readonly data?: unknown };
  /** A notice of a deal (migration 0066): to whom, what kind, which deal. */
  readonly personId?: unknown;
  readonly kind?: unknown;
  readonly dealId?: unknown;
  /** Another call than a message: the answer to a button pressed. */
  readonly method?: unknown;
  readonly callbackQueryId?: unknown;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Call = { readonly chatId: string | null; readonly method: string; readonly body: Readonly<Record<string, unknown>> };

const keyboard = (button: { readonly text: string; readonly url?: string; readonly data?: string }) => ({
  reply_markup: {
    inline_keyboard: [[button.url === undefined ? { text: button.text, callback_data: button.data } : { text: button.text, url: button.url }]],
  },
});

/**
 * The call to make for a message: its chat (for the limit of one a round), method and body. A notice of a deal goes to
 * the chat its person has linked now (none: `null`, not sent). Something that cannot be read: `"bad"`.
 */
async function prepare(ctx: TelegramContext, payload: Message): Promise<Call | null | "bad"> {
  if (payload.method === "answerCallbackQuery")
    return typeof payload.callbackQueryId === "string" && payload.callbackQueryId.length <= 100
      ? { chatId: null, method: "answerCallbackQuery", body: { callback_query_id: payload.callbackQueryId } }
      : "bad";
  if (payload.kind !== undefined) {
    const { personId, kind, dealId } = payload;
    if (typeof personId !== "string" || typeof kind !== "string" || typeof dealId !== "string" || !UUID.test(dealId)) return "bad";
    const text = Object.hasOwn(DEAL_TEXT, kind) ? DEAL_TEXT[kind] : undefined;
    if (text === undefined) return "bad";
    const link = await ctx.pool.query("SELECT chat_id::text AS chat_id FROM app.telegram_links WHERE mode = $1 AND person_id = $2 AND unlinked_at IS NULL", [
      ctx.mode,
      personId,
    ]);
    const chatId = (link.rows[0] as { chat_id: string } | undefined)?.chat_id;
    if (chatId === undefined) return null;
    // Telegram takes only https addresses in a button: a local web app gets the words alone.
    const open = ctx.telegram.webOrigin.startsWith("https://") ? keyboard({ text: OPEN_DEAL, url: `${ctx.telegram.webOrigin}/deals/${dealId}` }) : {};
    return { chatId, method: "sendMessage", body: { chat_id: chatId, text, ...open } };
  }
  const { chatId, text, button } = payload;
  if (typeof chatId !== "string" || typeof text !== "string") return "bad";
  const markup =
    typeof button?.text !== "string"
      ? {}
      : typeof button.url === "string"
        ? keyboard({ text: button.text, url: button.url })
        : typeof button.data === "string"
          ? keyboard({ text: button.text, data: button.data })
          : {};
  return { chatId, method: "sendMessage", body: { chat_id: chatId, text, ...markup } };
}

/** Refusals that say the chat is gone for good: the person blocked the bot, or the chat no longer exists. */
const chatGone = (status: number, description: string): boolean => status === 403 || (status === 400 && /chat not found/i.test(description));

/**
 * Sends what is waiting for Telegram: at most `TELEGRAM_LIMITS.perRound` a round, and one to a chat (Telegram's limits,
 * claims register T7); the rest wait a second. The step stops at the first sign of trouble (no answer, a 5xx, a 429,
 * the token refused) and after `stepSeconds`, so a slow or absent Telegram never holds up the worker's other steps for
 * long; what is left waits (review of #154). A chat that is gone unlinks its person. A refused token (401, 404) is
 * tried again, never thrown away. Without the bot's settings, nothing is sent and the messages wait.
 */
export async function sendTelegram(
  ctx: TelegramContext,
  leaseSeconds: number = TELEGRAM_LIMITS.leaseSeconds,
): Promise<{ readonly sent: number; readonly later: number }> {
  if (!isOn(ctx.telegram)) return { sent: 0, later: 0 };
  const started = Date.now();
  const taken = await takeOutbox(ctx.pool, ctx.mode, TELEGRAM_LIMITS.perRound, leaseSeconds, ["telegram.send"]);
  const chats = new Set<string>();
  let sent = 0;
  let later = 0;
  /** Seconds the rest of this round waits, once Telegram is in trouble. */
  let stalled: number | null = null;
  for (const message of taken) {
    const call = await prepare(ctx, (message.payload ?? {}) as Message);
    if (call === "bad") {
      await setAside(ctx.pool, "outbox", message, "TELEGRAM_BAD_MESSAGE");
      continue;
    }
    if (call === null) {
      // Unlinked since the notice was queued: not written to.
      await finish(ctx.pool, "outbox", message);
      continue;
    }
    if (stalled !== null || Date.now() - started > TELEGRAM_LIMITS.stepSeconds * 1_000) {
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_WAITING", stalled ?? 1);
      continue;
    }
    if (call.chatId !== null && chats.has(call.chatId)) {
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_ONE_A_SECOND", 1);
      continue;
    }
    if (call.chatId !== null) chats.add(call.chatId);
    // The same limits, kept by every worker together: another worker may have just written to this chat, or used the
    // turns of all chats (ADR 0009). The turn is taken under both or neither, so a refusal wastes no chat's turn.
    const turn = await ctx.pacer(ctx.mode, call.chatId);
    if (!turn.allowed) {
      later += 1;
      if (turn.pace === "chat") await retryLater(ctx.pool, "outbox", message, "TELEGRAM_ONE_A_SECOND", turn.waitSeconds);
      else {
        // All chats' turns are used for now: the rest of the round waits as long.
        stalled = turn.waitSeconds;
        await retryLater(ctx.pool, "outbox", message, "TELEGRAM_WAITING", stalled);
      }
      continue;
    }
    const answer = await ctx.telegram.call(call.method, call.body);
    if (answer.ok) {
      sent += 1;
      await finish(ctx.pool, "outbox", message);
      continue;
    }
    if (answer.status === 429) {
      // Telegram says how long to wait; that is not a failure of the message.
      stalled = answer.retryAfterSeconds ?? 30;
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_SLOW_DOWN", stalled);
      continue;
    }
    if (answer.status === 401 || answer.status === 404) {
      // The bot's token is refused: no message is at fault, so none is counted as failing; all wait until the token is
      // put right (review of #160).
      stalled = 300;
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_TOKEN_REFUSED", stalled);
      continue;
    }
    if (answer.status === 0 || answer.status >= 500) {
      stalled = 30;
      if (message.failures + 1 < TELEGRAM_LIMITS.tries) {
        later += 1;
        await failedOnce(ctx.pool, "outbox", message, "TELEGRAM_UNAVAILABLE", backoffSeconds(message.failures, 30));
      } else await setAside(ctx.pool, "outbox", message, "TELEGRAM_GAVE_UP");
      continue;
    }
    // Refused for good: not sent again; a chat that is gone lets its link go.
    await setAside(ctx.pool, "outbox", message, `TELEGRAM_${answer.status}`);
    if (call.chatId !== null && chatGone(answer.status, answer.description))
      await ctx.pool.query(
        `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'blocked' WHERE mode = $1 AND chat_id = $2::bigint AND unlinked_at IS NULL`,
        [ctx.mode, call.chatId, ctx.now()],
      );
  }
  return { sent, later };
}
