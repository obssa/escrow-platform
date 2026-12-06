import { type Mode, ok, type Result, unwrap } from "@escrow/domain";
import { type Pool, transact } from "../platform/db.js";

/**
 * Telegram's limits (claims register T7: about one message a second to a chat, about thirty a second in all), kept by
 * every worker together and timed by the database's clock, so workers on different hosts agree (ADR 0009).
 *
 * Each pace keeps, for its key, the earliest time the next message may go, as a generic cell rate algorithm does: a
 * message may go when that time is at most `(burst - 1) × everyMs` away, and moves it `everyMs` on. So a chat is
 * written to at most once in any 1000 ms, and all chats together get a burst of 5 then one every 50 ms: at most 25 in
 * any second, under Telegram's thirty, however many workers send and however their rounds fall (review of #176: counts
 * per one-second window let twice the quota through across a window's edge, and held a chat to one message in two
 * seconds).
 */

export interface Pace {
  readonly name: "chat" | "all";
  readonly everyMs: number;
  readonly burst: number;
}

export const TELEGRAM_PACES = {
  chat: { name: "chat", everyMs: 1_000, burst: 1 },
  all: { name: "all", everyMs: 50, burst: 5 },
} as const satisfies Record<string, Pace>;

export type Turn = { readonly allowed: true } | { readonly allowed: false; readonly pace: Pace["name"]; readonly waitSeconds: number };

/** Asks for one message's turn under every pace given; it is taken under all of them, or under none. */
export type Pacer = (mode: Mode, chatId: string | null) => Promise<Turn>;

/** The paces as kept in the database (`app.telegram_pace`, migration 0069). */
export function databasePacer(pool: Pool): Pacer {
  return async (mode, chatId) =>
    unwrap(
      await transact(pool, async (tx): Promise<Result<Turn, never>> => {
        const wanted = [
          { pace: TELEGRAM_PACES.all, key: `${mode}:all` },
          ...(chatId === null ? [] : [{ pace: TELEGRAM_PACES.chat, key: `${mode}:chat:${chatId}` }]),
        ];
        const keys = wanted.map((each) => each.key);
        await tx.query("INSERT INTO app.telegram_pace (key, next_at) SELECT unnest($1::text[]), 'epoch' ON CONFLICT (key) DO NOTHING", [keys]);
        // Locked in one order by every worker, so two never wait on each other; how far ahead each key's next time is, by
        // the database's own clock.
        const read = await tx.query(
          `SELECT key, (extract(epoch FROM next_at - clock_timestamp()) * 1000)::float8 AS ahead_ms
           FROM app.telegram_pace WHERE key = ANY($1::text[]) ORDER BY key FOR UPDATE`,
          [keys],
        );
        const ahead = new Map((read.rows as { key: string; ahead_ms: number }[]).map((row) => [row.key, row.ahead_ms]));
        for (const { pace, key } of wanted) {
          const over = Number(ahead.get(key)) - (pace.burst - 1) * pace.everyMs;
          if (over > 0) return ok({ allowed: false, pace: pace.name, waitSeconds: over / 1_000 });
        }
        for (const { pace, key } of wanted)
          await tx.query("UPDATE app.telegram_pace SET next_at = greatest(next_at, clock_timestamp()) + make_interval(secs => $2) WHERE key = $1", [
            key,
            pace.everyMs / 1_000,
          ]);
        return ok({ allowed: true });
      }),
    );
}

/** Forgets paces whose next time passed long ago: a chat written to once is not kept for ever. */
export async function forgetPaces(pool: Pool): Promise<number> {
  const gone = await pool.query("DELETE FROM app.telegram_pace WHERE next_at < clock_timestamp() - interval '1 hour' RETURNING 1");
  return gone.rows.length;
}
