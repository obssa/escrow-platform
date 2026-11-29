-- Fixes from the independent review of #31 (29 Nov 2026). See docs/money-review.md.

-- 1. Every reference we have sent a payout or refund under. When a person requeues one under a new reference, the old
--    reference is given up but still watched for a few days: if the provider says, by callback or when asked, that it
--    was made after all, the payout or refund is held, whenever that answer comes. Before, only an answer racing the
--    requeue was seen, and a late one was taken for a question about the new attempt.
CREATE TABLE app.transfer_attempts (
  reference uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('payout', 'refund')),
  -- The payout or refund this reference belongs to.
  owner_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt >= 1),
  created_at timestamptz NOT NULL,
  -- Set when a person requeued it under a new reference. Watched until `watch_until`, each in turn.
  given_up_at timestamptz,
  watch_until timestamptz,
  watch_asked_at timestamptz
);

CREATE INDEX transfer_attempts_owner ON app.transfer_attempts (kind, owner_id);
CREATE INDEX transfer_attempts_watched ON app.transfer_attempts (kind, watch_asked_at NULLS FIRST, reference) WHERE watch_until IS NOT NULL;

-- References already in use. Ones given up before this migration are not known; only test data can have them.
INSERT INTO app.transfer_attempts (reference, kind, owner_id, attempt, created_at)
  SELECT coalesce(retry_reference, id), 'payout', id, attempt, updated_at FROM app.payouts WHERE attempt > 0
  ON CONFLICT DO NOTHING;
INSERT INTO app.transfer_attempts (reference, kind, owner_id, attempt, created_at)
  SELECT coalesce(retry_reference, id), 'refund', id, attempt, updated_at FROM app.refunds WHERE attempt > 0
  ON CONFLICT DO NOTHING;

GRANT SELECT, INSERT, UPDATE ON app.transfer_attempts TO escrow_app;

-- 2. Payouts and refunds still sent and unconfirmed are asked about in turn, so ones that stay unconfirmed for long
--    cannot fill every poll and leave newer ones unasked.
ALTER TABLE app.payouts ADD COLUMN asked_at timestamptz;
ALTER TABLE app.refunds ADD COLUMN asked_at timestamptz;
CREATE INDEX payouts_submitted_asked ON app.payouts (asked_at NULLS FIRST, id) WHERE state = 'SUBMITTED';
CREATE INDEX refunds_submitted_asked ON app.refunds (asked_at NULLS FIRST, id) WHERE state = 'SUBMITTED';
