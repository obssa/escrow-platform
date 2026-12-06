-- A second switch for incidents (docs/04, section 9): while it is on, no new payment is opened at the provider. Payments
-- already open carry on, and money that arrives is still confirmed and booked (deals/switches.ts, funding-flow.ts).
ALTER TABLE app.switches DROP CONSTRAINT switches_name_check;
ALTER TABLE app.switches ADD CONSTRAINT switches_name_check CHECK (name IN ('payouts_paused', 'funding_paused'));
INSERT INTO app.switches (name, is_on, changed_by, changed_at) VALUES ('funding_paused', false, 'migration', now());
