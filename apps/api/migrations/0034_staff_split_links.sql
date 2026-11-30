-- Fixes from the review of #77 (docs/money-review.md, thirty-fifth review).
--
-- 1. Access is never handed over by one person. A link from the back office (an invitation, a new passkey) works only
--    with a confirmation code made when the change is approved and shown once, to whoever approved it, who gives it to
--    the person themselves after checking who they are. Whoever put the change forward holds the link but never the
--    code; whoever approved it holds the code but never the link. Five wrong codes revoke the link. A link from the
--    command on the server has no code: whoever runs it is trusted with the server already.
-- 2. A change is put forward undecided: the application's role cannot insert one already approved, which would let it
--    change a role in the same transaction without anyone approving it.

ALTER TABLE app.staff_invites ADD COLUMN code_hash text CHECK (code_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE app.staff_invites ADD COLUMN wrong_codes integer NOT NULL DEFAULT 0 CHECK (wrong_codes BETWEEN 0 AND 100);
GRANT UPDATE (wrong_codes) ON app.staff_invites TO escrow_app;

CREATE FUNCTION app.staff_change_undecided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.outcome IS NOT NULL OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decided_xid IS NOT NULL
     OR (NEW.kind = 'invite' AND NEW.staff_id IS NOT NULL) THEN
    RAISE EXCEPTION 'a staff change is put forward undecided' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staff_changes_undecided BEFORE INSERT ON app.staff_changes FOR EACH ROW EXECUTE FUNCTION app.staff_change_undecided();

ALTER TABLE app.staff_events DROP CONSTRAINT staff_events_event_check;
ALTER TABLE app.staff_events ADD CONSTRAINT staff_events_event_check CHECK (
  event IN (
    'invited', 'enrolled', 'signed_in', 'signed_out', 'passkey_refused',
    'change_proposed', 'change_approved', 'change_refused', 'change_cancelled', 'change_lapsed', 'role_changed', 'disabled',
    'passkey_replaced', 'invite_revoked', 'code_wrong'
  )
);
