-- Staff and how they sign in (docs/adr/0005-sign-in.md, section 4; docs/04, section 3: operators). Staff are not
-- customers: their own table, passkeys only (no PIN, no fallback), short sessions. A staff member is invited with a
-- one-time link and makes their passkey on it. Every event is kept in staff_events, rows only added.

CREATE TABLE app.staff (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  role text NOT NULL CHECK (role IN ('administrator', 'support', 'identity_reviewer', 'dispute_handler', 'finance', 'compliance')),
  -- Who invited them: another staff member's id, or "server" for one made by the command on the server.
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL,
  disabled_at timestamptz
);

-- A one-time invitation to make a passkey. Only its hash is kept.
CREATE TABLE app.staff_invites (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  staff_id uuid NOT NULL REFERENCES app.staff (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL
);

CREATE TABLE app.staff_passkeys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  staff_id uuid NOT NULL REFERENCES app.staff (id),
  credential_id text NOT NULL UNIQUE CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 16 AND 1400),
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports text[] NOT NULL DEFAULT '{}',
  backed_up boolean NOT NULL,
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  removed_at timestamptz
);

CREATE TABLE app.staff_challenges (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  purpose text NOT NULL CHECK (purpose IN ('enrol', 'sign_in')),
  staff_id uuid REFERENCES app.staff (id),
  challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{16,200}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL,
  CONSTRAINT staff_challenges_enrol_has_staff CHECK ((purpose = 'enrol') = (staff_id IS NOT NULL))
);

CREATE TABLE app.staff_sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  staff_id uuid NOT NULL REFERENCES app.staff (id),
  passkey_id uuid NOT NULL REFERENCES app.staff_passkeys (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  ended_at timestamptz
);

CREATE TABLE app.staff_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  staff_id uuid REFERENCES app.staff (id),
  event text NOT NULL CHECK (event IN ('invited', 'enrolled', 'signed_in', 'signed_out', 'passkey_refused')),
  by_staff text CHECK (length(by_staff) BETWEEN 1 AND 100),
  at timestamptz NOT NULL
);

CREATE INDEX staff_sessions_open ON app.staff_sessions (staff_id) WHERE ended_at IS NULL;
CREATE INDEX staff_challenges_old ON app.staff_challenges (expires_at);

GRANT SELECT, INSERT ON app.staff, app.staff_invites, app.staff_passkeys, app.staff_challenges, app.staff_sessions, app.staff_events TO escrow_app;
GRANT UPDATE (used_at) ON app.staff_invites TO escrow_app;
GRANT UPDATE (counter, last_used_at) ON app.staff_passkeys TO escrow_app;
GRANT UPDATE (used_at) ON app.staff_challenges TO escrow_app;
GRANT UPDATE (last_used_at, ended_at) ON app.staff_sessions TO escrow_app;
GRANT DELETE ON app.staff_challenges TO escrow_app;
