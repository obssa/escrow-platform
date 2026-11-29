-- Fixes from the independent review of #30 (29 Nov 2026). See docs/money-review.md.

-- 1. A hold: the provider said an attempt we had given up was made after all, so the money may go out twice.
--    It is kept apart from the attention mark, which later notes overwrite. While it stands nothing is sent,
--    approved or requeued. It records which reference the provider said was made, so it can be checked again:
--    a person lifts it only once the provider no longer says that attempt was made.
ALTER TABLE app.payouts
  ADD COLUMN hold text CHECK (hold ~ '^[A-Z_]{1,60}$'),
  ADD COLUMN hold_reference uuid,
  ADD COLUMN held_at timestamptz,
  ADD CONSTRAINT payouts_hold_whole CHECK ((hold IS NULL) = (hold_reference IS NULL) AND (hold IS NULL) = (held_at IS NULL));
ALTER TABLE app.refunds
  ADD COLUMN hold text CHECK (hold ~ '^[A-Z_]{1,60}$'),
  ADD COLUMN hold_reference uuid,
  ADD COLUMN held_at timestamptz,
  ADD CONSTRAINT refunds_hold_whole CHECK ((hold IS NULL) = (hold_reference IS NULL) AND (hold IS NULL) = (held_at IS NULL));

-- 2. How many requests have gone to the provider for this payout or refund. A decision made on what the provider
--    said is acted on only if no request went out in the meantime.
ALTER TABLE app.payouts ADD COLUMN requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0);
ALTER TABLE app.refunds ADD COLUMN requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0);

-- 3. Open payments are asked about in turn too (`watch_asked_at` now means "last asked"), so with more open
--    payments than one poll takes, none is left out.
CREATE INDEX payments_open_asked ON app.payments (watch_asked_at NULLS FIRST, id) WHERE state IN ('CREATED', 'PENDING');
