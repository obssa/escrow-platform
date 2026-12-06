import { createHmac, generateKeyPairSync, sign } from "node:crypto";

/**
 * Telegram's Mini App data, made as Telegram makes it (core.telegram.org/bots/webapps), for tests: signed with the bot's
 * token (the HMAC) and, when a key is given, with a stand-in for Telegram's Ed25519 key.
 */

export const TEST_BOT_TOKEN = ["12345678", "t".repeat(35)].join(":");

export const stand_in = generateKeyPairSync("ed25519");

export function initData(
  fields: Readonly<Record<string, string>>,
  options: { readonly token?: string; readonly hmac?: boolean; readonly signWith?: typeof stand_in.privateKey } = {},
): string {
  const token = options.token ?? TEST_BOT_TOKEN;
  const all: Record<string, string> = { ...fields };
  const line = (except: readonly string[]) =>
    Object.keys(all)
      .filter((key) => !except.includes(key))
      .sort()
      .map((key) => `${key}=${all[key]}`)
      .join("\n");
  if (options.signWith !== undefined) {
    const signed = `${token.split(":")[0]}:WebAppData\n${line(["hash", "signature"])}`;
    all["signature"] = sign(null, Buffer.from(signed), options.signWith).toString("base64url");
  }
  if (options.hmac !== false) {
    const secret = createHmac("sha256", "WebAppData").update(token).digest();
    all["hash"] = createHmac("sha256", secret)
      .update(line(["hash"]))
      .digest("hex");
  }
  return new URLSearchParams(all).toString();
}

/** The usual fields: a user, when the app was opened, and a query id. */
export const opened = (userId: number, authDateSeconds: number): Record<string, string> => ({
  auth_date: String(authDateSeconds),
  query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
  user: JSON.stringify({ id: userId, first_name: "A", language_code: "am" }),
});
