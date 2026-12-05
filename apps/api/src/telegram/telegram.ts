import { randomBytes, timingSafeEqual } from "node:crypto";
import { err, type Mode, ok, type Result, unwrap } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { sha256 } from "../accounts/account-flow.js";
import { MS, TS } from "../deals/agreement-flow.js";
import { type Pool, transact } from "../platform/db.js";
import { type Answer, type IdempotencyError, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { backoffSeconds, failedOnce, finish, publish, retryLater, setAside, takeOutbox } from "../platform/queue.js";
import type { TelegramCall } from "../platform/telegram-client.js";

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
}

/** A message Telegram has not taken after `tries` failures (about a day of waiting) is set aside. */
export const TELEGRAM_LIMITS = { codeMinutes: 10, perRound: 25, tries: 30 } as const;
export type TelegramError = IdempotencyError | { readonly code: "TELEGRAM_UNAVAILABLE" };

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

/** Queues a message to a chat, in the same transaction as whatever it tells of. */
export async function tell(tx: Queryable, mode: Mode, chatId: string, text: string, button?: { readonly text: string; readonly url: string }): Promise<void> {
  await publish(tx, mode, "telegram.send", {
    chatId,
    text,
    ...(button === undefined ? {} : { button: { text: button.text, url: button.url } }),
  });
}

/* ---- Link codes, asked for in the web app ---- */

/**
 * A one-use code for the bot's `/start`, and the address that opens the bot with it. Shown once: a repeat of the
 * request gets `code: null` (never stored in the clear, not even in the record of the request).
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
  const done = await transact(ctx.pool, (tx) =>
    idempotent(tx, { scope: `user:${person.userId} telegram.code`, key: input.idempotencyKey, request: {} }, async () => {
      await tx.query(`INSERT INTO app.telegram_link_codes (code_hash, person_id, mode, made_at, expires_at) VALUES ($1, $2, $3, ${TS(4)}, ${TS(5)})`, [
        sha256(code),
        person.userId,
        ctx.mode,
        ctx.now(),
        expiresAt,
      ]);
      return ok({ expiresAt });
    }),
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
  const found = await ctx.pool.query(
    `SELECT ${MS("linked_at")} AS linked_at FROM app.telegram_links WHERE mode = $1 AND person_id = $2 AND unlinked_at IS NULL`,
    [ctx.mode, person.userId],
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
  return transact(ctx.pool, (tx) =>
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

/* ---- The bot's webhook ---- */

/** Whether a request carries Telegram's secret header for this bot (claims register T6), compared in constant time. */
export function fromTelegram(settings: TelegramSettings, header: string | undefined): boolean {
  if (!isOn(settings) || header === undefined) return false;
  const expected = Buffer.from(settings.webhookSecret as string);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type Update = {
  readonly update_id?: unknown;
  readonly message?: { readonly text?: unknown; readonly from?: { readonly id?: unknown }; readonly chat?: { readonly id?: unknown; readonly type?: unknown } };
};

const START = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]{1,64}))?\s*$/;
const STOP = /^\/stop(?:@[A-Za-z0-9_]+)?\s*$/;

/**
 * One update from Telegram, handled once by its `update_id`: `/start <code>` links, `/stop` unlinks, anything else in a
 * private chat gets a short help. Groups and other kinds of update are ignored. What it says, not who it says it is: a
 * code is looked up, never believed. Returns what was done, for tests.
 */
export async function handleUpdate(
  ctx: TelegramContext,
  raw: unknown,
): Promise<"linked" | "bad_code" | "unlinked" | "welcome" | "help" | "repeat" | "ignored"> {
  const update = (typeof raw === "object" && raw !== null ? raw : {}) as Update;
  const updateId = update.update_id;
  if (typeof updateId !== "number" || !Number.isSafeInteger(updateId)) return "ignored";
  const message = update.message;
  const text = typeof message?.text === "string" ? message.text.trim() : null;
  const from = message?.from?.id;
  const chat = message?.chat?.id;
  return unwrap(
    await transact(ctx.pool, async (tx) => {
      const fresh = await tx.query("INSERT INTO app.telegram_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING update_id", [updateId]);
      if (fresh.rows.length === 0) return ok("repeat" as const);
      if (text === null || typeof from !== "number" || typeof chat !== "number" || message?.chat?.type !== "private") return ok("ignored" as const);
      const chatId = String(chat);
      const start = START.exec(text);
      if (start !== null) {
        const code = start[1];
        if (code === undefined) {
          await tell(tx, ctx.mode, chatId, BOT_TEXT.welcome);
          return ok("welcome" as const);
        }
        const found = await tx.query(
          `UPDATE app.telegram_link_codes SET used_at = ${TS(3)}
            WHERE code_hash = $1 AND mode = $2 AND used_at IS NULL AND expires_at > ${TS(3)} RETURNING person_id`,
          [sha256(code), ctx.mode, ctx.now()],
        );
        const person = (found.rows[0] as { person_id: string } | undefined)?.person_id;
        if (person === undefined) {
          await tell(tx, ctx.mode, chatId, BOT_TEXT.badCode);
          return ok("bad_code" as const);
        }
        // One Telegram account per person and one person per account: whatever was linked before gives way.
        await tx.query(
          `UPDATE app.telegram_links SET unlinked_at = ${TS(4)}, unlinked_by = 'relinked'
            WHERE mode = $1 AND unlinked_at IS NULL AND (person_id = $2 OR telegram_user_id = $3)`,
          [ctx.mode, person, from, ctx.now()],
        );
        await tx.query(`INSERT INTO app.telegram_links (person_id, mode, telegram_user_id, chat_id, linked_at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
          person,
          ctx.mode,
          from,
          chat,
          ctx.now(),
        ]);
        await tell(tx, ctx.mode, chatId, BOT_TEXT.linked);
        return ok("linked" as const);
      }
      if (STOP.test(text)) {
        await tx.query(
          `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'bot_stop' WHERE mode = $1 AND telegram_user_id = $2 AND unlinked_at IS NULL`,
          [ctx.mode, from, ctx.now()],
        );
        await tell(tx, ctx.mode, chatId, BOT_TEXT.unlinked);
        return ok("unlinked" as const);
      }
      await tell(tx, ctx.mode, chatId, BOT_TEXT.help);
      return ok("help" as const);
    }),
  );
}

/* ---- Sending what the bot says ---- */

type Message = {
  readonly chatId?: unknown;
  readonly text?: unknown;
  readonly button?: { readonly text?: unknown; readonly url?: unknown };
  /** A notice of a deal (migration 0066): to whom, what kind, which deal. */
  readonly personId?: unknown;
  readonly kind?: unknown;
  readonly dealId?: unknown;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What to send for a message: its chat, words and button. A notice of a deal is sent to the chat its person has linked
 * now (none: `null`, not sent). Something that cannot be read: `"bad"`.
 */
async function prepare(
  ctx: TelegramContext,
  payload: Message,
): Promise<{ readonly chatId: string; readonly text: string; readonly button: { readonly text: string; readonly url: string } | null } | null | "bad"> {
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
    const button = ctx.telegram.webOrigin.startsWith("https://") ? { text: OPEN_DEAL, url: `${ctx.telegram.webOrigin}/deals/${dealId}` } : null;
    return { chatId, text, button };
  }
  const { chatId, text, button } = payload;
  if (typeof chatId !== "string" || typeof text !== "string") return "bad";
  return {
    chatId,
    text,
    button: typeof button?.text === "string" && typeof button.url === "string" ? { text: button.text, url: button.url } : null,
  };
}

/**
 * Sends what is waiting for Telegram: at most `TELEGRAM_LIMITS.perRound` a round, and one to a chat (Telegram's limits,
 * claims register T7); the rest wait a second. A chat that refuses the bot (blocked, gone) unlinks its person. Without
 * the bot's settings, nothing is sent and the messages wait.
 */
export async function sendTelegram(ctx: TelegramContext, leaseSeconds = 60): Promise<{ readonly sent: number; readonly later: number }> {
  if (!isOn(ctx.telegram)) return { sent: 0, later: 0 };
  const taken = await takeOutbox(ctx.pool, ctx.mode, TELEGRAM_LIMITS.perRound, leaseSeconds, ["telegram.send"]);
  const chats = new Set<string>();
  let sent = 0;
  let later = 0;
  for (const message of taken) {
    const ready = await prepare(ctx, (message.payload ?? {}) as Message);
    if (ready === "bad") {
      await setAside(ctx.pool, "outbox", message, "TELEGRAM_BAD_MESSAGE");
      continue;
    }
    if (ready === null) {
      // Unlinked since the notice was queued: not written to.
      await finish(ctx.pool, "outbox", message);
      continue;
    }
    const { chatId, button } = ready;
    if (chats.has(chatId)) {
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_ONE_A_SECOND", 1);
      continue;
    }
    chats.add(chatId);
    const answer = await ctx.telegram.call("sendMessage", {
      chat_id: chatId,
      text: ready.text,
      ...(button === null ? {} : { reply_markup: { inline_keyboard: [[{ text: button.text, url: button.url }]] } }),
    });
    if (answer.ok) {
      sent += 1;
      await finish(ctx.pool, "outbox", message);
    } else if (answer.status === 429) {
      // Telegram says how long to wait; that is not a failure of the message.
      later += 1;
      await retryLater(ctx.pool, "outbox", message, "TELEGRAM_SLOW_DOWN", answer.retryAfterSeconds ?? 30);
    } else if ((answer.status === 0 || answer.status >= 500) && message.failures + 1 < TELEGRAM_LIMITS.tries) {
      later += 1;
      await failedOnce(ctx.pool, "outbox", message, "TELEGRAM_UNAVAILABLE", backoffSeconds(message.failures, 30));
    } else if (answer.status === 0 || answer.status >= 500) {
      await setAside(ctx.pool, "outbox", message, "TELEGRAM_GAVE_UP");
    } else {
      // Refused for good (the person blocked the bot, the chat is gone): not sent again, and the link let go.
      await setAside(ctx.pool, "outbox", message, `TELEGRAM_${answer.status}`);
      if (answer.status === 403)
        await ctx.pool.query(
          `UPDATE app.telegram_links SET unlinked_at = ${TS(3)}, unlinked_by = 'blocked' WHERE mode = $1 AND chat_id = $2::bigint AND unlinked_at IS NULL`,
          [ctx.mode, chatId, ctx.now()],
        );
    }
  }
  return { sent, later };
}
