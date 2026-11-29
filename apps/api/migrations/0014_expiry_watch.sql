-- Fixes from the independent review of #28 and #29 (29 Nov 2026). See docs/money-review.md.

-- 1. A payment closed because its deal expired, while the provider still showed it in progress, is asked about
--    until `watch_until` in case it was paid after all. Each is asked in turn (`watch_asked_at`), with a share of
--    every poll of its own, so open payments can never crowd the watch out. A definite "not paid" from the provider
--    ends the watch early.
ALTER TABLE app.payments ADD COLUMN watch_until timestamptz, ADD COLUMN watch_asked_at timestamptz;
UPDATE app.payments SET watch_until = updated_at + interval '3 days' WHERE state = 'EXPIRED' AND reason = 'DEAL_EXPIRED';
CREATE INDEX payments_watched ON app.payments (watch_asked_at NULLS FIRST, id) WHERE watch_until IS NOT NULL;

-- 2. An overdue deal that cannot expire because the provider keeps giving no usable answer is reported to a person
--    once, a day after its deadline, instead of being looked at again in silence for ever.
ALTER TABLE app.deals ADD COLUMN expiry_flagged_at timestamptz;
