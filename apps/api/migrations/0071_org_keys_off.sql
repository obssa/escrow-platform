-- Staff switch off every API key of one organisation at once, in an incident (docs/04, section 9). Each key revoked is
-- recorded in the organisation's history as any revoking is, by the staff member, with the reason chosen from a list.
ALTER TABLE app.organisation_events ADD COLUMN reason text CHECK (reason IN ('key_leaked', 'abuse', 'organisation_asked', 'other'));

-- A webhook endpoint made with one of the keys is switched off with it: one made with a leaked key could be the
-- attacker's address (review of #182). Kept apart from 'by_member' so the organisation sees who did it.
ALTER TABLE app.webhook_endpoints DROP CONSTRAINT webhook_endpoints_disabled_reason_check;
ALTER TABLE app.webhook_endpoints ADD CONSTRAINT webhook_endpoints_disabled_reason_check CHECK (disabled_reason IN ('by_member', 'gone', 'by_staff'));
