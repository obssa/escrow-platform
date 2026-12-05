-- A person's Telegram (R5 step 2; docs/adr/0008-telegram.md). A signed-in person asks for a one-use code; the bot's
-- `/start <code>` links that Telegram user and chat to them. Telegram ids are personal data: kept here only, never in an
-- organisation's views, exports or the logs.

CREATE TABLE app.telegram_link_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  person_id text NOT NULL CHECK (length(person_id) BETWEEN 1 AND 100),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  made_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  -- The Telegram user who opened the bot with it: asked to confirm, by the account's masked number, before linking.
  offered_to bigint,
  used_at timestamptz
);
CREATE INDEX telegram_link_codes_person ON app.telegram_link_codes (person_id, made_at DESC);
CREATE INDEX telegram_link_codes_offered ON app.telegram_link_codes (offered_to, made_at DESC) WHERE used_at IS NULL;
CREATE INDEX telegram_link_codes_expiry ON app.telegram_link_codes (expires_at);

CREATE TABLE app.telegram_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  person_id text NOT NULL CHECK (length(person_id) BETWEEN 1 AND 100),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  telegram_user_id bigint NOT NULL,
  chat_id bigint NOT NULL,
  linked_at timestamptz NOT NULL,
  unlinked_at timestamptz,
  -- Unlinked by the person in the web app, by the bot's /stop, or because Telegram said the bot may not write to them.
  unlinked_by text CHECK (unlinked_by IN ('person', 'bot_stop', 'relinked', 'blocked')),
  CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL))
);
-- One Telegram account per person, and one person per Telegram account, at a time.
CREATE UNIQUE INDEX telegram_links_one_per_person ON app.telegram_links (mode, person_id) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX telegram_links_one_per_account ON app.telegram_links (mode, telegram_user_id) WHERE unlinked_at IS NULL;

-- Each update Telegram sends is handled once, however often it is sent.
-- By mode: a test bot and a live bot number their updates apart. Forgotten after two days (Telegram sends an update
-- again for at most a day; after a week without updates it may start its numbers anew).
CREATE TABLE app.telegram_updates (
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  update_id bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mode, update_id)
);
CREATE INDEX telegram_updates_received ON app.telegram_updates (received_at);

GRANT SELECT, INSERT ON app.telegram_link_codes, app.telegram_links, app.telegram_updates TO escrow_app;
GRANT UPDATE (offered_to, used_at) ON app.telegram_link_codes TO escrow_app;
-- Old update ids, and codes long run out, are forgotten.
GRANT DELETE ON app.telegram_link_codes, app.telegram_updates TO escrow_app;
GRANT UPDATE (unlinked_at, unlinked_by) ON app.telegram_links TO escrow_app;
