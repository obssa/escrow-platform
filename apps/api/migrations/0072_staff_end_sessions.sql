-- Staff end every session of one person and forget the devices they trusted, in an account-takeover incident
-- (docs/04, section 9; docs/incidents.md). Recorded in the person's sign-in history, which is sealed, with the staff
-- member and the reason.

ALTER TABLE app.sessions DROP CONSTRAINT sessions_end_reason_check;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_end_reason_check
  CHECK (end_reason IN ('signed_out', 'ended_by_person', 'replaced', 'passkey_removed', 'ended_by_staff'));

ALTER TABLE app.auth_events DROP CONSTRAINT auth_events_event_check;
ALTER TABLE app.auth_events ADD CONSTRAINT auth_events_event_check CHECK (
  event IN ('code_sent', 'code_wrong', 'phone_proven', 'account_created', 'pin_set', 'pin_wrong', 'pin_locked', 'pin_blocked',
            'device_trusted', 'signed_in', 'stepped_up', 'signed_out', 'session_ended', 'passkey_added', 'passkey_removed', 'passkey_refused',
            'ended_by_staff')
);
ALTER TABLE app.auth_events ADD COLUMN by_staff text CHECK (length(by_staff) BETWEEN 1 AND 100);
ALTER TABLE app.auth_events ADD COLUMN reason text CHECK (reason IN ('takeover_suspected', 'person_asked', 'other'));
ALTER TABLE app.auth_events ADD CONSTRAINT auth_events_staff_says_why CHECK ((event = 'ended_by_staff') = (by_staff IS NOT NULL AND reason IS NOT NULL));

-- A sealed table whose columns change needs a new layout (0041): the seals before keep the columns they were made with.
INSERT INTO audit.layouts (source, version, columns, types)
SELECT s.name, (SELECT max(l.version) + 1 FROM audit.layouts l WHERE l.source = s.name), c.columns, c.types
  FROM audit.sources s
  JOIN LATERAL audit.columns_now(s.name) c ON true
 WHERE s.name = 'app.auth_events';

-- A Telegram account linked during a takeover is unlinked with the rest (review of #183).
ALTER TABLE app.telegram_links DROP CONSTRAINT telegram_links_unlinked_by_check;
ALTER TABLE app.telegram_links ADD CONSTRAINT telegram_links_unlinked_by_check
  CHECK (unlinked_by IN ('person', 'bot_stop', 'relinked', 'blocked', 'by_staff'));
