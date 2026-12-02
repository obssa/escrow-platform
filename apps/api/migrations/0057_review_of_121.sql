-- Fixes from the fifty-ninth independent review (of #121, Chapa's test mode).

-- The provider's own id for each attempt of a transfer, kept with the attempt and not with the payout or refund: Chapa
-- verifies a refund only by its own id, and an attempt asked about must be asked by its own id, never an earlier
-- attempt's. Set once, by whichever worker learns it first.
ALTER TABLE app.transfer_attempts ADD COLUMN provider_reference text CHECK (length(provider_reference) BETWEEN 1 AND 200);

-- Refunds made under one reference only: their id is that attempt's. Ones requeued before this keep none, so asking
-- about them answers "unknown" and a person looks.
UPDATE app.transfer_attempts t SET provider_reference = r.provider_reference
  FROM app.refunds r
 WHERE t.kind = 'refund' AND t.reference = r.id AND r.retry_reference IS NULL AND r.provider_reference IS NOT NULL;
