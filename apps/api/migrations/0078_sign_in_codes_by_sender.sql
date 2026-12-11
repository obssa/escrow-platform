-- Sign-in codes counted by who asked as well as by number (security audit, Dec 2026, S4; docs/adr/0005-sign-in.md).
-- The sender is the network the request came from: an IPv4 address, or an IPv6 /48. Someone who knows only a number
-- then uses up their own allowance for it, not its owner's. Null for codes made before, and when the web app names no
-- address (it limits those itself).
ALTER TABLE app.phone_codes ADD COLUMN sender text CHECK (length(sender) BETWEEN 1 AND 64);

-- Codes withheld while the hourly ceiling for numbers without an account is reached: kept, so the answer and the count
-- are the same as for a code sent, but never sent.
ALTER TABLE app.phone_codes ADD COLUMN withheld boolean NOT NULL DEFAULT false;

-- A withheld code is recorded as such, never as sent.
ALTER TABLE app.auth_events DROP CONSTRAINT auth_events_event_check;
ALTER TABLE app.auth_events ADD CONSTRAINT auth_events_event_check CHECK (
  event IN ('code_sent', 'code_withheld', 'code_wrong', 'phone_proven', 'account_created', 'pin_set', 'pin_wrong', 'pin_locked', 'pin_blocked',
            'device_trusted', 'signed_in', 'stepped_up', 'signed_out', 'session_ended', 'passkey_added', 'passkey_removed', 'passkey_refused',
            'ended_by_staff')
);

-- The hourly ceiling counts codes for all numbers, and the measurement counts those withheld: by time, not by number.
CREATE INDEX phone_codes_by_time ON app.phone_codes (mode, created_at);
