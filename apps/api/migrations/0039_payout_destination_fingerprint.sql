-- Fixes from the review of #83 (docs/money-review.md, fortieth review).
--
-- Where each attempt's money was sent is kept with the attempt, as a keyed fingerprint of the account, never the account
-- itself: a payout sent again under the same reference goes only where that fingerprint says, and a person is told if
-- the account no longer matches. The plain account kept on the payout by migration 0038 goes: account numbers are
-- personal data, encrypted per field or not stored (docs/04, section 4).

ALTER TABLE app.transfer_attempts ADD COLUMN destination_hash text CHECK (destination_hash ~ '^[0-9a-f]{64}$');
CREATE TRIGGER transfer_attempts_set_once BEFORE UPDATE ON app.transfer_attempts FOR EACH ROW EXECUTE FUNCTION app.set_once('destination_hash');

ALTER TABLE app.payouts DROP CONSTRAINT payouts_sent_destination_whole;
ALTER TABLE app.payouts DROP COLUMN sent_destination;
ALTER TABLE app.payouts DROP COLUMN sent_destination_reference;
