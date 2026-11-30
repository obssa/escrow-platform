-- Passkeys (docs/adr/0005-sign-in.md; docs/04, section 3: the primary way to sign in).
--
-- A passkey's private key never leaves the person's device; we keep only its id and public key, and the counter the
-- authenticator sends, which must go up (a copied key that goes back is refused). Each registration or sign-in uses a
-- random challenge that works once, for five minutes.

CREATE TABLE app.passkeys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  account_id uuid NOT NULL REFERENCES app.accounts (id),
  -- The authenticator's own id for the key, base64url.
  credential_id text NOT NULL UNIQUE CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 16 AND 1400),
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports text[] NOT NULL DEFAULT '{}',
  -- True when the key is synced (for example to the person's other phones).
  backed_up boolean NOT NULL,
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  removed_at timestamptz
);

CREATE INDEX passkeys_of_account ON app.passkeys (account_id) WHERE removed_at IS NULL;

CREATE TABLE app.passkey_challenges (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- Set when adding a passkey to an account; null when signing in, before we know who.
  account_id uuid REFERENCES app.accounts (id),
  purpose text NOT NULL CHECK (purpose IN ('register', 'sign_in')),
  challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{16,200}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL,
  CONSTRAINT passkey_challenges_register_has_account CHECK ((purpose = 'register') = (account_id IS NOT NULL))
);

CREATE INDEX passkey_challenges_old ON app.passkey_challenges (created_at);

-- Sign-in history: passkey events too.
ALTER TABLE app.auth_events DROP CONSTRAINT auth_events_event_check;
ALTER TABLE app.auth_events ADD CONSTRAINT auth_events_event_check CHECK (
  event IN ('code_sent', 'code_wrong', 'phone_proven', 'account_created', 'pin_set', 'pin_wrong', 'pin_locked', 'pin_blocked',
            'device_trusted', 'signed_in', 'stepped_up', 'signed_out', 'session_ended', 'passkey_added', 'passkey_removed', 'passkey_refused')
);

GRANT SELECT, INSERT ON app.passkeys, app.passkey_challenges TO escrow_app;
GRANT UPDATE (counter, last_used_at, removed_at) ON app.passkeys TO escrow_app;
GRANT UPDATE (used_at) ON app.passkey_challenges TO escrow_app;
-- Challenges are forgotten after a day (the worker's "forget_codes" step).
GRANT DELETE ON app.passkey_challenges TO escrow_app;
