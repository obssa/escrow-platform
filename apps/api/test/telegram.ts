import { expect } from "vitest";
import { sha256 } from "../src/accounts/account-flow.js";
import type { RateLimiter } from "../src/platform/rate-limits.js";
import { handleUpdate, makeLinkCode, sendTelegram, type TelegramContext } from "../src/telegram/telegram.js";

/**
 * A limiter that starts with nothing counted, so each round of sending is one worker's with time enough since its last:
 * the tests of what is sent need not move the clock. The shared limits themselves are tested on their own.
 */
export function freshLimiter(): RateLimiter {
  const used = new Map<string, number>();
  return (limit, partition) => {
    const key = `${limit.name}:${partition}`;
    const before = used.get(key) ?? 0;
    const allowed = before < limit.quota;
    if (allowed) used.set(key, before + 1);
    return Promise.resolve({ limit, allowed, available: allowed ? limit.quota - before - 1 : 0, resetSeconds: limit.windowSeconds });
  };
}

/** One round of sending, as one worker with time enough since its last round. */
export const sendRound = (ctx: TelegramContext) => sendTelegram({ ...ctx, limiter: freshLimiter() });

/** Updates as Telegram sends them, for tests: a message in a chat, and a press of the bot's "Yes, link". */

let lastUpdate = 1_000_000;
export const nextUpdate = (): number => {
  lastUpdate += 1;
  return lastUpdate;
};

export const said = (text: string, from: number, chat = from, type = "private") => ({
  update_id: nextUpdate(),
  message: { message_id: 1, text, from: { id: from, is_bot: false, first_name: "A" }, chat: { id: chat, type }, date: 0 },
});

/** "Yes, link" pressed under the confirmation shown for `code`. */
export const pressed = (code: string, from: number, options: { readonly chat?: number; readonly data?: string; readonly type?: string } = {}) => ({
  update_id: nextUpdate(),
  callback_query: {
    id: `q${lastUpdate}`,
    from: { id: from, is_bot: false, first_name: "A" },
    data: options.data ?? `link:${sha256(code).slice(0, 24)}`,
    message: { message_id: 2, chat: { id: options.chat ?? from, type: options.type ?? "private" } },
  },
});

/** A fresh link code for a person. */
export async function codeFor(ctx: TelegramContext, who: string, key: string): Promise<string> {
  const made = await makeLinkCode(ctx, { userId: who }, { idempotencyKey: key });
  if (!made.ok) throw new Error(made.error.code);
  return made.value.response.code as string;
}

/** Links a person's Telegram as a person would: the code in /start, then "Yes, link". */
export async function linkTelegram(ctx: TelegramContext, who: string, telegramUserId: number, key: string): Promise<string> {
  const code = await codeFor(ctx, who, key);
  expect(await handleUpdate(ctx, said(`/start ${code}`, telegramUserId))).toBe("confirm");
  expect(await handleUpdate(ctx, pressed(code, telegramUserId))).toBe("linked");
  return code;
}
