-- Fixes from the first independent review (29 Nov 2026). See docs/money-review.md.

-- 1. Work queued for later belongs to one mode. A test-mode worker must never take live work, nor the reverse.
--    There is no default on purpose: every caller has to say which mode it is writing for.
ALTER TABLE app.outbox ADD COLUMN mode text;
UPDATE app.outbox SET mode = 'test' WHERE mode IS NULL;
ALTER TABLE app.outbox ALTER COLUMN mode SET NOT NULL;
ALTER TABLE app.outbox ADD CONSTRAINT outbox_mode CHECK (mode IN ('test', 'live'));
DROP INDEX app.outbox_waiting;
CREATE INDEX outbox_waiting ON app.outbox (mode, id) WHERE done_at IS NULL;

-- Callbacks are already tagged with the provider that sent them; workers now take only their own provider's.
DROP INDEX app.inbox_waiting;
CREATE INDEX inbox_waiting ON app.inbox (provider, id) WHERE done_at IS NULL;

-- 2. A row that keeps failing is set aside for a person instead of being retried for ever.
--    `failures` counts only handler failures, not ordinary waits such as a paused payout.
ALTER TABLE app.outbox ADD COLUMN failures integer NOT NULL DEFAULT 0, ADD COLUMN dead_at timestamptz;
ALTER TABLE app.inbox ADD COLUMN failures integer NOT NULL DEFAULT 0, ADD COLUMN dead_at timestamptz;

-- 3. Every change of a switch is kept: who paused or resumed payouts, and when.
CREATE TABLE app.switch_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL,
  is_on boolean NOT NULL,
  changed_by text NOT NULL,
  at timestamptz NOT NULL
);

GRANT SELECT, INSERT ON app.switch_events TO escrow_app;
