-- Fixes from the independent review of #34 and #35 (29 Nov 2026). See docs/money-review.md.

-- An attempt a person resolved as the one that paid. It is no longer a given-up attempt: a later callback about it is
-- about a confirmed payout or refund, and must never hold it again.
ALTER TABLE app.transfer_attempts ADD COLUMN booked_as_made_at timestamptz;
