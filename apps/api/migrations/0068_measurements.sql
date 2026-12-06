-- What the measurements read at each scrape (R6; docs/02, section 11): payouts and refunds not yet finished, and the
-- messages the worker set aside. Partial indexes on what is open or set aside, so a scrape every few seconds reads only
-- those rows, never a whole table that grows with every deal.

CREATE INDEX payouts_open ON app.payouts (state, created_at) WHERE state IN ('QUEUED', 'AWAITING_APPROVAL', 'APPROVED', 'SUBMITTED', 'NEEDS_ATTENTION');
CREATE INDEX refunds_open ON app.refunds (state, created_at) WHERE state IN ('QUEUED', 'AWAITING_APPROVAL', 'APPROVED', 'SUBMITTED', 'NEEDS_ATTENTION');
CREATE INDEX outbox_set_aside ON app.outbox (dead_at) WHERE dead_at IS NOT NULL;
CREATE INDEX inbox_set_aside ON app.inbox (dead_at) WHERE dead_at IS NOT NULL;
