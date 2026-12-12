import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { err, ok, type Result } from "@escrow/domain";
import { type Context, type DealError, type DealView, getDeal, MS } from "../deals/agreement-flow.js";
import { transactAsPerson } from "../platform/db.js";
import { isOn, type TelegramContext } from "./telegram.js";

/**
 * The Mini App (R5 step 4; docs/adr/0008-telegram.md, section 2; claims register T5): the web app's deal pages opened
 * inside Telegram. The page sends Telegram's `initData`; it is believed only when Telegram's HMAC under this bot's
 * token, or Telegram's Ed25519 signature for this bot, checks out, and only for an hour. A linked person then reads
 * their deals. Nothing here moves money or stands in for signing in: those open the web app.
 */

/** Telegram's public key for checking `signature` (production), from core.telegram.org/bots/webapps, read 6 Dec 2026. */
export const TELEGRAM_PUBLIC_KEY = "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d";
export const MINI_APP_LIMITS = { maxAgeSeconds: 3_600, skewSeconds: 60, maxLength: 8_192, deals: 50 } as const;

export type MiniAppError =
  | { readonly code: "TELEGRAM_UNAVAILABLE" }
  /** Not from Telegram for this bot, or too old. */
  | { readonly code: "TELEGRAM_DATA_INVALID" }
  /** From Telegram, but that account is linked to nobody here. */
  | { readonly code: "TELEGRAM_NOT_LINKED" };

/** An Ed25519 public key from its 32 raw bytes: the fixed DER prefix of an Ed25519 SubjectPublicKeyInfo, then the key. */
function ed25519Key(hex: string) {
  return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}
const PUBLIC_KEY = ed25519Key(TELEGRAM_PUBLIC_KEY);

const sameHex = (given: string, expected: string): boolean =>
  /^[0-9a-f]{64}$/.test(given) && timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));

/**
 * Checks `initData` for this bot: the Telegram user it is about and when it was made, or null when it is not to be
 * believed. Either check is enough: the HMAC (keyed with the bot's token, so only Telegram and this service can make
 * it) or the Ed25519 signature (Telegram's key, over this bot's id). `auth_date` must be within the hour and not ahead.
 */
export function checkInitData(
  initData: string,
  botToken: string,
  nowMs: number,
  publicKey = PUBLIC_KEY,
): { readonly telegramUserId: number; readonly authDate: number } | null {
  if (initData.length === 0 || initData.length > MINI_APP_LIMITS.maxLength) return null;
  const fields = new URLSearchParams(initData);
  const keys = [...fields.keys()];
  // A field twice is not something Telegram sends: refused rather than guessed at.
  if (new Set(keys).size !== keys.length) return null;
  const line = (except: readonly string[]) =>
    keys
      .filter((key) => !except.includes(key))
      .sort()
      .map((key) => `${key}=${fields.get(key)}`)
      .join("\n");

  const hash = fields.get("hash");
  const signature = fields.get("signature");
  let believed = false;
  if (hash !== null) {
    // Every field but `hash`, `signature` included (the page's definition: "all received fields").
    const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
    believed = sameHex(
      hash,
      createHmac("sha256", secret)
        .update(line(["hash"]))
        .digest("hex"),
    );
  }
  if (!believed && signature !== null && /^[A-Za-z0-9_-]{86}$/.test(signature)) {
    const botId = botToken.split(":")[0];
    const signed = `${botId}:WebAppData\n${line(["hash", "signature"])}`;
    believed = verify(null, Buffer.from(signed), publicKey, Buffer.from(signature, "base64url"));
  }
  if (!believed) return null;

  const authDate = Number(fields.get("auth_date"));
  const now = Math.floor(nowMs / 1_000);
  if (!Number.isSafeInteger(authDate) || authDate > now + MINI_APP_LIMITS.skewSeconds || now - authDate > MINI_APP_LIMITS.maxAgeSeconds) return null;
  let user: unknown;
  try {
    user = JSON.parse(fields.get("user") ?? "null");
  } catch {
    return null;
  }
  const id = (user as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  return { telegramUserId: id, authDate };
}

/** The person whose linked Telegram account `initData` is about. */
export async function miniAppPerson(ctx: TelegramContext, initData: string): Promise<Result<{ readonly userId: string }, MiniAppError>> {
  if (!isOn(ctx.telegram)) return err({ code: "TELEGRAM_UNAVAILABLE" });
  const checked = checkInitData(initData, ctx.telegram.botToken as string, ctx.now());
  if (checked === null) return err({ code: "TELEGRAM_DATA_INVALID" });
  const found = await ctx.pool.query("SELECT person_id FROM app.telegram_links WHERE mode = $1 AND telegram_user_id = $2 AND unlinked_at IS NULL", [
    ctx.mode,
    checked.telegramUserId,
  ]);
  const person = (found.rows[0] as { person_id: string } | undefined)?.person_id;
  return person === undefined ? err({ code: "TELEGRAM_NOT_LINKED" }) : ok({ userId: person });
}

export type MiniAppDeal = {
  readonly id: string;
  readonly state: string;
  readonly side: "buyer" | "seller";
  /** The item's title, from the deal's current terms. */
  readonly title: string;
  /** The price in santim. */
  readonly price: string;
  readonly updatedAt: number;
};

/** The linked person's latest deals, newest moves first: to read only. */
export async function miniAppDeals(ctx: TelegramContext, initData: string): Promise<Result<{ readonly deals: readonly MiniAppDeal[] }, MiniAppError>> {
  const person = await miniAppPerson(ctx, initData);
  if (!person.ok) return person;
  const { userId } = person.value;
  return transactAsPerson(ctx.pool, userId, async (tx) => {
    const found = await tx.query(
      `SELECT d.id, d.state, CASE WHEN d.buyer_id = $2 THEN 'buyer' ELSE 'seller' END AS side,
              t.document -> 'item' ->> 'title' AS title, d.price::text AS price, ${MS("d.updated_at")} AS updated_at
         FROM app.deals d JOIN app.deal_terms t ON t.deal_id = d.id AND t.version = d.terms_version
        WHERE d.mode = $1 AND (d.buyer_id = $2 OR d.seller_id = $2) AND d.state <> 'DRAFT'
        ORDER BY d.updated_at DESC, d.id DESC
        LIMIT ${MINI_APP_LIMITS.deals}`,
      [ctx.mode, userId],
    );
    const rows = found.rows as { id: string; state: string; side: "buyer" | "seller"; title: string | null; price: string; updated_at: string }[];
    return ok({
      deals: rows.map((row) => ({ id: row.id, state: row.state, side: row.side, title: row.title ?? "", price: row.price, updatedAt: Number(row.updated_at) })),
    });
  });
}

/** One of the linked person's deals, as they would see it in the web app: to read only. */
export async function miniAppDeal(ctx: TelegramContext & Context, initData: string, dealId: string): Promise<Result<DealView, MiniAppError | DealError>> {
  const person = await miniAppPerson(ctx, initData);
  if (!person.ok) return person;
  return getDeal(ctx, person.value, dealId);
}
