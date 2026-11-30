-- Fixes from the reviews of #74 and #75 (docs/money-review.md, thirty-second and thirty-third reviews).
--
-- 1. What is set once stays set: a used invitation or challenge, an ended session, a removed passkey, a disabled staff
--    member and a decided change can never be put back, even by the application's own role. Column grants cannot say
--    "only from empty", so triggers do.
-- 2. A staff member's role changes only in the transaction that approves a change to exactly that role.
-- 3. A new passkey for someone who lost theirs is a change like any other: put forward, approved by a second person, then
--    made on a one-time invitation; making it removes their old passkeys and ends their sessions.

CREATE FUNCTION app.set_once() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text;
  before_value text;
  after_value text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    EXECUTE format('SELECT ($1).%I::text, ($2).%I::text', col, col) INTO before_value, after_value USING OLD, NEW;
    IF before_value IS NOT NULL AND after_value IS DISTINCT FROM before_value THEN
      RAISE EXCEPTION '%.% is set once and cannot change', TG_TABLE_NAME, col USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_set_once BEFORE UPDATE ON app.staff FOR EACH ROW EXECUTE FUNCTION app.set_once('disabled_at');
-- An approved invitation can be revoked before it is used: when whoever put it forward is disabled or stops being an
-- administrator (review of #75). Which change it came from is kept, to find them.
ALTER TABLE app.staff_invites ADD COLUMN change_id uuid REFERENCES app.staff_changes (id);
ALTER TABLE app.staff_invites ADD COLUMN revoked_at timestamptz;
CREATE TRIGGER staff_invites_set_once BEFORE UPDATE ON app.staff_invites FOR EACH ROW EXECUTE FUNCTION app.set_once('used_at', 'revoked_at');
CREATE TRIGGER staff_challenges_set_once BEFORE UPDATE ON app.staff_challenges FOR EACH ROW EXECUTE FUNCTION app.set_once('used_at');
CREATE TRIGGER staff_sessions_set_once BEFORE UPDATE ON app.staff_sessions FOR EACH ROW EXECUTE FUNCTION app.set_once('ended_at');
CREATE TRIGGER staff_passkeys_set_once BEFORE UPDATE ON app.staff_passkeys FOR EACH ROW EXECUTE FUNCTION app.set_once('removed_at');
CREATE TRIGGER staff_changes_set_once BEFORE UPDATE ON app.staff_changes FOR EACH ROW
  EXECUTE FUNCTION app.set_once('outcome', 'decided_by', 'decided_at', 'staff_id');

-- Which transaction approved a change: set by the database, never by the application.
ALTER TABLE app.staff_changes ADD COLUMN decided_xid xid8;

CREATE FUNCTION app.staff_change_decided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.outcome IS NULL AND NEW.outcome IS NOT NULL THEN
    NEW.decided_xid := pg_current_xact_id();
  ELSE
    NEW.decided_xid := OLD.decided_xid;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_changes_decided BEFORE UPDATE ON app.staff_changes FOR EACH ROW EXECUTE FUNCTION app.staff_change_decided();

CREATE FUNCTION app.staff_role_approved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role AND NOT EXISTS (
    SELECT 1 FROM app.staff_changes c
     WHERE c.staff_id = NEW.id AND c.kind = 'role' AND c.from_role = OLD.role AND c.role = NEW.role
       AND c.outcome = 'approved' AND c.decided_xid = pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION 'a staff role changes only with its approval' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_role_approved BEFORE UPDATE OF role ON app.staff FOR EACH ROW EXECUTE FUNCTION app.staff_role_approved();

-- A new passkey for the same person.
ALTER TABLE app.staff_changes DROP CONSTRAINT staff_changes_kind_check;
ALTER TABLE app.staff_changes ADD CONSTRAINT staff_changes_kind_check CHECK (kind IN ('invite', 'role', 'passkey'));
ALTER TABLE app.staff_changes DROP CONSTRAINT staff_changes_shape;
ALTER TABLE app.staff_changes ADD CONSTRAINT staff_changes_shape CHECK (
  (kind = 'invite' AND name IS NOT NULL AND invite_hash IS NOT NULL AND from_role IS NULL
    AND (staff_id IS NOT NULL) = (coalesce(outcome, '') = 'approved'))
  OR (kind = 'role' AND staff_id IS NOT NULL AND name IS NULL AND invite_hash IS NULL AND from_role IS NOT NULL AND from_role <> role)
  OR (kind = 'passkey' AND staff_id IS NOT NULL AND name IS NULL AND invite_hash IS NOT NULL AND from_role IS NULL)
);
-- One change waits per person, of any kind.
DROP INDEX app.staff_changes_one_open;
CREATE UNIQUE INDEX staff_changes_one_open ON app.staff_changes (staff_id) WHERE outcome IS NULL AND kind <> 'invite';

ALTER TABLE app.staff_events DROP CONSTRAINT staff_events_event_check;
ALTER TABLE app.staff_events ADD CONSTRAINT staff_events_event_check CHECK (
  event IN (
    'invited', 'enrolled', 'signed_in', 'signed_out', 'passkey_refused',
    'change_proposed', 'change_approved', 'change_refused', 'change_cancelled', 'change_lapsed', 'role_changed', 'disabled',
    'passkey_replaced', 'invite_revoked'
  )
);

GRANT UPDATE (removed_at) ON app.staff_passkeys TO escrow_app;
GRANT UPDATE (revoked_at) ON app.staff_invites TO escrow_app;
