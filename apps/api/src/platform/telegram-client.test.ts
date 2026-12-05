import { describe, expect, it } from "vitest";
import { telegramClient } from "./telegram-client.js";

/** Calling the Telegram Bot API (ADR 0008), against a stand-in for Telegram. */

const TOKEN = `12345678:${"t".repeat(35)}`;

function telegram(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof fetch;
  return { call: telegramClient(TOKEN, fetcher), calls };
}

describe("the Bot API client", () => {
  it("calls one method as JSON, with no redirects and a deadline, and gives Telegram's result", async () => {
    const { call, calls } = telegram(() => Response.json({ ok: true, result: { message_id: 7 } }));
    expect(await call("sendMessage", { chat_id: "1", text: "hello" })).toEqual({ ok: true, result: { message_id: 7 } });
    expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(calls[0]?.init).toMatchObject({ method: "POST", redirect: "error", headers: { "content-type": "application/json" } });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ chat_id: "1", text: "hello" });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("says how Telegram refused: its status, when to try again, and its description; never the token", async () => {
    const slow = telegram(() =>
      Response.json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 12", parameters: { retry_after: 12 } }, { status: 429 }),
    );
    expect(await slow.call("sendMessage", {})).toEqual({ ok: false, status: 429, retryAfterSeconds: 12, description: "Too Many Requests: retry after 12" });
    const blocked = telegram(() => Response.json({ ok: false, description: "Forbidden: bot was blocked by the user" }, { status: 403 }));
    expect(await blocked.call("sendMessage", {})).toMatchObject({ ok: false, status: 403, retryAfterSeconds: null });
    const page = telegram(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    const answer = await page.call("sendMessage", {});
    expect(answer).toEqual({ ok: false, status: 502, retryAfterSeconds: null, description: "HTTP_502" });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    const long = telegram(() => Response.json({ ok: false, parameters: { retry_after: 99_999 } }, { status: 429 }));
    expect(await long.call("sendMessage", {})).toMatchObject({ retryAfterSeconds: 3_600 });
    const odd = telegram(() => Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 }));
    expect(await odd.call("sendMessage", {})).toMatchObject({ retryAfterSeconds: null });
    // An answer of 200 that does not say ok is not taken as sent.
    const unsure = telegram(() => Response.json({ result: {} }));
    expect(await unsure.call("sendMessage", {})).toEqual({ ok: false, status: 200, retryAfterSeconds: null, description: "HTTP_200" });
  });

  it("says when nothing answered", async () => {
    const { call } = telegram(() => Promise.reject(new TypeError("fetch failed")));
    expect(await call("sendMessage", {})).toEqual({ ok: false, status: 0, retryAfterSeconds: null, description: "NO_ANSWER" });
  });
});
