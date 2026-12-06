/**
 * Calling the Telegram Bot API (docs/adr/0008-telegram.md; claims register T6, T7): one method at a time, as JSON, with
 * a ten-second deadline and no redirects. The bot's token is in the address Telegram gives, so it is never logged: a
 * failure says only how Telegram answered.
 */

export type TelegramAnswer =
  | { readonly ok: true; readonly result: unknown }
  /** Refused: `retryAfterSeconds` when Telegram asks to wait (429), `status` its HTTP status, 0 when nothing answered. */
  | { readonly ok: false; readonly status: number; readonly retryAfterSeconds: number | null; readonly description: string };

export type TelegramCall = (method: string, payload: Readonly<Record<string, unknown>>) => Promise<TelegramAnswer>;

export function telegramClient(token: string, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)): TelegramCall {
  return async (method, payload) => {
    let response: Response;
    try {
      response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return { ok: false, status: 0, retryAfterSeconds: null, description: "NO_ANSWER" };
    }
    let body: { ok?: unknown; result?: unknown; description?: unknown; parameters?: { retry_after?: unknown } } = {};
    try {
      body = (await response.json()) as typeof body;
    } catch {
      // Not Telegram's answer: said by status alone.
    }
    if (response.ok && body.ok === true) return { ok: true, result: body.result };
    const wait = body.parameters?.retry_after;
    return {
      ok: false,
      status: response.status,
      retryAfterSeconds: typeof wait === "number" && wait > 0 ? Math.min(wait, 3_600) : null,
      description: typeof body.description === "string" ? body.description.slice(0, 200) : `HTTP_${response.status}`,
    };
  };
}
