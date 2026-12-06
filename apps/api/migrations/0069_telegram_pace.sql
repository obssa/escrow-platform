-- Telegram's limits, kept by every worker together and timed by the database's clock (R6; docs/adr/0009-shared-limits.md;
-- telegram/pace.ts): for each chat, and for all of them, the earliest time the next message may go. Unlogged: a crash of
-- the database forgets them, which lets at most one burst through early; nothing here is a record of anything.

CREATE UNLOGGED TABLE app.telegram_pace (
  -- The mode, then "all" or "chat:" and the chat's id.
  key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 100),
  next_at timestamptz NOT NULL
);
CREATE INDEX telegram_pace_next ON app.telegram_pace (next_at);

GRANT SELECT, INSERT, UPDATE (next_at), DELETE ON app.telegram_pace TO escrow_app;
