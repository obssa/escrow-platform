-- Fixes from the review of #78 (docs/money-review.md, thirty-sixth review).
--
-- 1. Confirmation codes are kept as keyed hashes (the accounts' key, outside the database); links made before this
--    with a plain hash stop working, so they must be made again.
-- 2. The count of wrong codes only goes up.
-- 3. A change is never approved in the transaction that put it forward, so a role cannot change by one transaction alone.
-- 4. A link with no confirmation code (the command on the server) is only for someone who has never had a passkey: it can
--    never take over an account.

UPDATE app.staff_invites SET revoked_at = now() WHERE code_hash IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL;

CREATE FUNCTION app.wrong_codes_only_up() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.wrong_codes < OLD.wrong_codes THEN
    RAISE EXCEPTION 'staff_invites.wrong_codes only goes up' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_invites_wrong_codes_up BEFORE UPDATE OF wrong_codes ON app.staff_invites FOR EACH ROW EXECUTE FUNCTION app.wrong_codes_only_up();

-- Which transaction put a change forward: set by the database.
ALTER TABLE app.staff_changes ADD COLUMN proposed_xid xid8;

CREATE OR REPLACE FUNCTION app.staff_change_undecided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome IS NOT NULL OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decided_xid IS NOT NULL
     OR (NEW.kind = 'invite' AND NEW.staff_id IS NOT NULL) THEN
    RAISE EXCEPTION 'a staff change is put forward undecided' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.proposed_xid := pg_current_xact_id();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.staff_change_decided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.proposed_xid := OLD.proposed_xid;
  IF OLD.outcome IS NULL AND NEW.outcome IS NOT NULL THEN
    IF NEW.outcome = 'approved' AND OLD.proposed_xid = pg_current_xact_id() THEN
      RAISE EXCEPTION 'a staff change is never approved in the transaction that put it forward' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.decided_xid := pg_current_xact_id();
  ELSE
    NEW.decided_xid := OLD.decided_xid;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION app.codeless_link_only_for_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code_hash IS NULL AND EXISTS (SELECT 1 FROM app.staff_passkeys p WHERE p.staff_id = NEW.staff_id) THEN
    RAISE EXCEPTION 'a link with no confirmation code is only for someone who never had a passkey' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_invites_codeless_only_new BEFORE INSERT ON app.staff_invites FOR EACH ROW EXECUTE FUNCTION app.codeless_link_only_for_new();
