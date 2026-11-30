-- Fix from the review of #81 (docs/money-review.md, thirty-ninth review): a payout sent again under the same reference
-- goes only to the account it was first sent to. The account is kept with the reference it was sent under; a person
-- requeueing the payout gives it a new reference, and only then is the seller's account read again.

ALTER TABLE app.payouts ADD COLUMN sent_destination jsonb;
ALTER TABLE app.payouts ADD COLUMN sent_destination_reference text;
ALTER TABLE app.payouts ADD CONSTRAINT payouts_sent_destination_whole CHECK ((sent_destination IS NULL) = (sent_destination_reference IS NULL));
