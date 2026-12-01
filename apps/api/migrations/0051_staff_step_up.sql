-- Staff confirm with their passkey before an action that moves money or changes the team (security review,
-- 1 Dec 2026): a walk-away back office, or a copied staff cookie, must not be enough. The confirmation is a fresh
-- passkey signature, kept on the staff session for five minutes.

ALTER TABLE app.staff_challenges DROP CONSTRAINT staff_challenges_purpose_check;
ALTER TABLE app.staff_challenges ADD CONSTRAINT staff_challenges_purpose_check CHECK (purpose IN ('enrol', 'sign_in', 'step_up'));
ALTER TABLE app.staff_challenges DROP CONSTRAINT staff_challenges_enrol_has_staff;
ALTER TABLE app.staff_challenges ADD CONSTRAINT staff_challenges_enrol_has_staff CHECK ((purpose IN ('enrol', 'step_up')) = (staff_id IS NOT NULL));

ALTER TABLE app.staff_sessions ADD COLUMN stepped_up_at timestamptz;
GRANT UPDATE (stepped_up_at) ON app.staff_sessions TO escrow_app;

ALTER TABLE app.staff_events DROP CONSTRAINT staff_events_event_check;
ALTER TABLE app.staff_events ADD CONSTRAINT staff_events_event_check CHECK (
  event IN (
    'invited', 'enrolled', 'signed_in', 'signed_out', 'passkey_refused',
    'change_proposed', 'change_approved', 'change_refused', 'change_cancelled', 'change_lapsed', 'role_changed', 'disabled',
    'passkey_replaced', 'invite_revoked', 'code_wrong', 'stepped_up'
  )
);
