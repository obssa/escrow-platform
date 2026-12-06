-- Staff switch off every API key of one organisation at once, in an incident (docs/04, section 9). Each key revoked is
-- recorded in the organisation's history as any revoking is, by the staff member, with the reason chosen from a list.
ALTER TABLE app.organisation_events ADD COLUMN reason text CHECK (reason IN ('key_leaked', 'abuse', 'organisation_asked', 'other'));
