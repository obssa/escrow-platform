-- Cancelling a paid deal by agreement. See docs/03-domain-and-money.md, section 4.5.

-- 1. One side asks to cancel; the other agrees or declines. A deal has at most one open request. A request is only
--    worth anything while the deal is active: one still open when the deal moves on is marked LAPSED when touched.
CREATE TABLE app.cancel_requests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  asked_by text NOT NULL CHECK (asked_by IN ('buyer', 'seller')),
  asked_by_id text NOT NULL CHECK (length(asked_by_id) BETWEEN 1 AND 100),
  state text NOT NULL CHECK (state IN ('OPEN', 'WITHDRAWN', 'DECLINED', 'ACCEPTED', 'LAPSED')),
  created_at timestamptz NOT NULL,
  -- Who closed it (the asker withdrawing, the other side answering; empty when it lapsed), and when.
  closed_by_id text CHECK (length(closed_by_id) <= 100),
  closed_at timestamptz,
  CONSTRAINT cancel_requests_closed_when_not_open CHECK ((state = 'OPEN') = (closed_at IS NULL))
);

CREATE UNIQUE INDEX cancel_requests_one_open ON app.cancel_requests (deal_id) WHERE state = 'OPEN';
CREATE INDEX cancel_requests_deal ON app.cancel_requests (deal_id, id);

GRANT SELECT, INSERT, UPDATE ON app.cancel_requests TO escrow_app;

-- 2. A refund out of a holding. The held money is first recorded as owed back to the payment that funded it, then
--    returned by the same steps as any money owed back; the holding is marked refunded when the provider confirms.
ALTER TABLE app.refunds DROP CONSTRAINT refunds_source_check;
ALTER TABLE app.refunds ADD CONSTRAINT refunds_source_check CHECK (source IN ('unallocated', 'cancelled'));
ALTER TABLE app.refunds ADD COLUMN holding_id uuid REFERENCES app.holdings (id);
ALTER TABLE app.refunds ADD CONSTRAINT refunds_holding_only_when_cancelled CHECK ((source = 'cancelled') = (holding_id IS NOT NULL));

-- A holding is refunded once.
CREATE UNIQUE INDEX refunds_one_per_cancelled_holding ON app.refunds (holding_id) WHERE source = 'cancelled';
