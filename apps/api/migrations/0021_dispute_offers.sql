-- Offers that settle a dispute. See docs/03-domain-and-money.md, section 8.
--
-- While a dispute is in its time to agree, either side may offer an outcome: release everything to the seller, or
-- refund everything to the buyer. A dispute has at most one open offer: a new one from either side replaces it (a
-- counter-offer). Only the other side can accept it, and accepting carries it out at once.

CREATE TABLE app.dispute_offers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  dispute_id uuid NOT NULL REFERENCES app.disputes (id),
  made_by text NOT NULL CHECK (made_by IN ('buyer', 'seller')),
  made_by_id text NOT NULL CHECK (length(made_by_id) BETWEEN 1 AND 100),
  kind text NOT NULL CHECK (kind IN ('RELEASE', 'REFUND')),
  state text NOT NULL CHECK (state IN ('OPEN', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'REPLACED', 'LAPSED')),
  created_at timestamptz NOT NULL,
  -- Who closed it (empty when the system did), and when.
  closed_by_id text CHECK (length(closed_by_id) <= 100),
  closed_at timestamptz,
  CONSTRAINT dispute_offers_closed_when_not_open CHECK ((state = 'OPEN') = (closed_at IS NULL))
);

CREATE UNIQUE INDEX dispute_offers_one_open ON app.dispute_offers (dispute_id) WHERE state = 'OPEN';
CREATE INDEX dispute_offers_dispute ON app.dispute_offers (dispute_id, id);

GRANT SELECT, INSERT, UPDATE ON app.dispute_offers TO escrow_app;
