-- People's accounts and how they sign in. See docs/adr/0005-sign-in.md and docs/04-security-and-standards.md, section 3.
--
-- Secrets are never stored: codes, device tokens and session tokens are kept as hashes, the PIN as Argon2id. The phone
-- number is personal data: it is stored to find the account, and never written to logs. Every sign-in event is kept in
-- auth_events, rows only added; the other tables hold current state.

CREATE TABLE app.accounts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- E.164, an Ethiopian mobile number: +2519 or +2517 and eight more digits.
  phone text NOT NULL CHECK (phone ~ '^\+251[79][0-9]{8}$'),
  -- Argon2id of the PIN with this account's salt; null until the person has chosen one.
  pin_hash bytea,
  pin_salt bytea,
  -- Wrong PINs in a row, and until when the PIN is refused. After ten the PIN is blocked until recovery.
  pin_failures integer NOT NULL DEFAULT 0 CHECK (pin_failures >= 0),
  pin_locked_until timestamptz,
  pin_blocked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  CONSTRAINT accounts_one_per_number UNIQUE (mode, phone),
  CONSTRAINT accounts_pin_whole CHECK ((pin_hash IS NULL) = (pin_salt IS NULL))
);

-- A code sent by SMS to prove a phone number. Only its keyed hash is kept.
CREATE TABLE app.phone_codes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  phone text NOT NULL CHECK (phone ~ '^\+251[79][0-9]{8}$'),
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  tries integer NOT NULL DEFAULT 0 CHECK (tries BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  -- Once the right code is entered, a one-time proof (its hash) lets the person set or enter their PIN, for ten minutes.
  proof_hash text UNIQUE CHECK (proof_hash ~ '^[0-9a-f]{64}$'),
  proven_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL
);

CREATE INDEX phone_codes_recent ON app.phone_codes (mode, phone, created_at);

-- A device the person has signed in on with the SMS code and their PIN. Only the token's hash is kept.
CREATE TABLE app.devices (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  account_id uuid NOT NULL REFERENCES app.accounts (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  trusted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX devices_of_account ON app.devices (account_id);

-- A signed-in session. Only the token's hash is kept.
CREATE TABLE app.sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  account_id uuid NOT NULL REFERENCES app.accounts (id),
  device_id uuid NOT NULL REFERENCES app.devices (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  proven_by text NOT NULL CHECK (proven_by IN ('pin', 'passkey')),
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  -- When the PIN or passkey was last given again, for money actions (step-up).
  proven_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('signed_out', 'ended_by_person', 'replaced'))
);

CREATE INDEX sessions_of_account ON app.sessions (account_id) WHERE ended_at IS NULL;

-- Every sign-in event, rows only added. No secrets and no phone numbers: the account is named by its id.
CREATE TABLE app.auth_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  account_id uuid REFERENCES app.accounts (id),
  event text NOT NULL CHECK (
    event IN ('code_sent', 'code_wrong', 'phone_proven', 'account_created', 'pin_set', 'pin_wrong', 'pin_locked', 'pin_blocked',
              'device_trusted', 'signed_in', 'stepped_up', 'signed_out', 'session_ended')
  ),
  at timestamptz NOT NULL
);

CREATE INDEX auth_events_of_account ON app.auth_events (account_id, at);

GRANT SELECT, INSERT, UPDATE ON app.accounts, app.phone_codes, app.devices, app.sessions TO escrow_app;
GRANT SELECT, INSERT ON app.auth_events TO escrow_app;
