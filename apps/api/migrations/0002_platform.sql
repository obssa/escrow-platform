-- Plumbing every write path uses. See docs/02-architecture.md, sections 4 and 6.
--
--   app.idempotency_keys  a request that is sent twice is carried out once
--   app.outbox            work to do after a commit (for example "send this payout"), never lost and never sent for a rolled-back change
--   app.inbox             provider callbacks, stored first and processed once
--
-- Needs 0001_ledger.sql, which creates the application role.

CREATE SCHEMA app;

-- One row per write request that succeeded. The row and the change it describes are written in
-- the same transaction, so either both exist or neither does.
CREATE TABLE app.idempotency_keys (
  -- Who is asking and for what, for example "user_123 POST /v1/deals". A key only has meaning inside its scope.
  scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 200),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  -- Fingerprint of the request. The same key with a different request is refused.
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  -- The answer that was given, returned again on a repeat.
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- Work to be done after the transaction that asked for it has committed.
-- Delivery is at least once: a handler must be safe to run twice.
CREATE TABLE app.outbox (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  topic text NOT NULL CHECK (length(topic) BETWEEN 1 AND 100),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Not before this time. Moved forward after a failure.
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  -- A worker that takes the row holds it until this time. If the worker dies, the row becomes free again.
  claimed_until timestamptz,
  done_at timestamptz,
  -- A short error code from the last failed attempt. Never personal data or secrets.
  last_error text CHECK (length(last_error) <= 500)
);

CREATE INDEX outbox_waiting ON app.outbox (id) WHERE done_at IS NULL;

-- Callbacks from payment providers whose signature was valid. A callback is only a hint to go
-- and ask the provider what happened, so only its reference is kept beside the raw bytes.
CREATE TABLE app.inbox (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 50),
  -- The provider's own id for the notification. The same one can arrive many times.
  event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('collection', 'transfer', 'refund')),
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 200),
  raw_body bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  done_at timestamptz,
  last_error text CHECK (length(last_error) <= 500),
  CONSTRAINT inbox_event_once UNIQUE (provider, event_id)
);

CREATE INDEX inbox_waiting ON app.inbox (id) WHERE done_at IS NULL;

-- The application may add and update rows here, but never delete them.
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO escrow_app;
GRANT SELECT, INSERT, UPDATE ON app.idempotency_keys, app.outbox, app.inbox TO escrow_app;
