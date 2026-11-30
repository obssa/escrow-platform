-- Managing staff from the back office (docs/04, section 3: staff roles; docs/adr/0005-sign-in.md, section 4). Giving
-- someone access, by inviting them or changing their role, is put forward by an administrator and takes effect only
-- when a second person approves it: never the one who put it forward, never the person it is about. Taking access away
-- (disabling someone) is immediate. Every step is kept in staff_events, rows only added.

CREATE TABLE app.staff_changes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  kind text NOT NULL CHECK (kind IN ('invite', 'role')),
  -- The person it is about. For an invitation, set when it is approved and they are made.
  staff_id uuid REFERENCES app.staff (id),
  -- An invitation's name, and the hash of its link. The link is shown once, to whoever put it forward, and works only
  -- once approved.
  name text CHECK (length(name) BETWEEN 1 AND 100),
  invite_hash text UNIQUE CHECK (invite_hash ~ '^[0-9a-f]{64}$'),
  from_role text CHECK (from_role IN ('administrator', 'support', 'identity_reviewer', 'dispute_handler', 'finance', 'compliance')),
  role text NOT NULL CHECK (role IN ('administrator', 'support', 'identity_reviewer', 'dispute_handler', 'finance', 'compliance')),
  proposed_by text NOT NULL CHECK (length(proposed_by) BETWEEN 1 AND 100),
  proposed_at timestamptz NOT NULL,
  outcome text CHECK (outcome IN ('approved', 'refused', 'cancelled', 'lapsed')),
  decided_by text CHECK (length(decided_by) BETWEEN 1 AND 100),
  decided_at timestamptz,
  CONSTRAINT staff_changes_shape CHECK (
    (kind = 'invite' AND name IS NOT NULL AND invite_hash IS NOT NULL AND from_role IS NULL
      AND (staff_id IS NOT NULL) = (coalesce(outcome, '') = 'approved'))
    OR (kind = 'role' AND staff_id IS NOT NULL AND name IS NULL AND invite_hash IS NULL AND from_role IS NOT NULL AND from_role <> role)
  ),
  CONSTRAINT staff_changes_decided CHECK ((outcome IS NULL) = (decided_at IS NULL) AND (outcome IS NULL OR outcome = 'lapsed' OR decided_by IS NOT NULL))
);

-- One role change waiting per person.
CREATE UNIQUE INDEX staff_changes_one_open ON app.staff_changes (staff_id) WHERE outcome IS NULL AND kind = 'role';
CREATE INDEX staff_changes_open ON app.staff_changes (mode, proposed_at) WHERE outcome IS NULL;

ALTER TABLE app.staff_events ADD COLUMN change_id uuid REFERENCES app.staff_changes (id);
ALTER TABLE app.staff_events DROP CONSTRAINT staff_events_event_check;
ALTER TABLE app.staff_events ADD CONSTRAINT staff_events_event_check CHECK (
  event IN (
    'invited', 'enrolled', 'signed_in', 'signed_out', 'passkey_refused',
    'change_proposed', 'change_approved', 'change_refused', 'change_cancelled', 'role_changed', 'disabled'
  )
);

GRANT SELECT, INSERT ON app.staff_changes TO escrow_app;
GRANT UPDATE (staff_id, outcome, decided_by, decided_at) ON app.staff_changes TO escrow_app;
GRANT UPDATE (role, disabled_at) ON app.staff TO escrow_app;
