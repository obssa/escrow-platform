-- Review of #71 and #72 (docs/money-review.md): what a passkey started ends with it.
--
-- A session or a trusted device made by signing in with a passkey records that passkey, so removing the passkey (for
-- example one the person did not add) ends its sessions and revokes its devices at once.

ALTER TABLE app.sessions ADD COLUMN passkey_id uuid REFERENCES app.passkeys (id);
ALTER TABLE app.devices ADD COLUMN passkey_id uuid REFERENCES app.passkeys (id);

CREATE INDEX sessions_of_passkey ON app.sessions (passkey_id) WHERE passkey_id IS NOT NULL AND ended_at IS NULL;
CREATE INDEX devices_of_passkey ON app.devices (passkey_id) WHERE passkey_id IS NOT NULL AND revoked_at IS NULL;

ALTER TABLE app.sessions DROP CONSTRAINT sessions_end_reason_check;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_end_reason_check CHECK (end_reason IN ('signed_out', 'ended_by_person', 'replaced', 'passkey_removed'));
