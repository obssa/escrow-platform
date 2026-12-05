import { describe, expect, it } from "vitest";
import { initData, opened, stand_in, TEST_BOT_TOKEN } from "../../test/telegram-init-data.js";
import { checkInitData, MINI_APP_LIMITS } from "./mini-app.js";

/** Checking Telegram's Mini App data (ADR 0008, section 2; claims register T5), with made-up tokens and keys. */

const NOW = 1_796_000_000_000;
const now = Math.floor(NOW / 1_000);
const key = stand_in.publicKey;

describe("Telegram's Mini App data", () => {
  it("is believed with Telegram's HMAC under this bot's token, for the user it names", () => {
    expect(checkInitData(initData(opened(501, now - 10)), TEST_BOT_TOKEN, NOW, key)).toEqual({ telegramUserId: 501, authDate: now - 10 });
    // The HMAC covers every field but itself, the signature too.
    const both = initData(opened(502, now), { signWith: stand_in.privateKey });
    expect(checkInitData(both, TEST_BOT_TOKEN, NOW, key)?.telegramUserId).toBe(502);
  });

  it("is believed with Telegram's Ed25519 signature for this bot's id, when there is no HMAC", () => {
    const signed = initData(opened(503, now), { signWith: stand_in.privateKey, hmac: false });
    expect(checkInitData(signed, TEST_BOT_TOKEN, NOW, key)?.telegramUserId).toBe(503);
    // Signed for another bot: not for this one.
    const elsewhere = initData(opened(503, now), { signWith: stand_in.privateKey, hmac: false, token: ["87654321", "t".repeat(35)].join(":") });
    expect(checkInitData(elsewhere, TEST_BOT_TOKEN, NOW, key)).toBeNull();
    // Telegram's real key did not sign it.
    expect(checkInitData(signed, TEST_BOT_TOKEN, NOW)).toBeNull();
  });

  it("is refused when changed, made with another token, too old, from the future, or not about a user", () => {
    const good = initData(opened(504, now));
    expect(checkInitData(good.replace("504", "505"), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData(opened(504, now), { token: ["12345678", "u".repeat(35)].join(":") }), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData(opened(504, now - MINI_APP_LIMITS.maxAgeSeconds - 1)), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData(opened(504, now + MINI_APP_LIMITS.skewSeconds + 1)), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData({ auth_date: String(now), user: "{not json" }), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData({ auth_date: String(now), user: JSON.stringify({ id: "504" }) }), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData({ auth_date: String(now) }), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(initData({ auth_date: "soon", user: JSON.stringify({ id: 504 }) }), TEST_BOT_TOKEN, NOW, key)).toBeNull();
  });

  it("is refused when it is empty, too long, has a field twice, or carries neither check", () => {
    expect(checkInitData("", TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData("a".repeat(MINI_APP_LIMITS.maxLength + 1), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    const good = initData(opened(506, now));
    expect(checkInitData(`${good}&auth_date=${now}`, TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(new URLSearchParams(opened(506, now)).toString(), TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(`${new URLSearchParams(opened(506, now))}&hash=${"0".repeat(64)}`, TEST_BOT_TOKEN, NOW, key)).toBeNull();
    expect(checkInitData(`${new URLSearchParams(opened(506, now))}&hash=xyz&signature=short`, TEST_BOT_TOKEN, NOW, key)).toBeNull();
  });
});
