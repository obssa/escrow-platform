-- Attempts by a buyer to pay into a holding. See docs/03-domain-and-money.md, section 3.3.
--
-- The id of a payment is the reference we give the provider, so asking the provider twice
-- about the same payment can never create two.

CREATE TABLE app.payments (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  holding_id uuid NOT NULL REFERENCES app.holdings (id),
  state text NOT NULL CHECK (state IN ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'EXPIRED')),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 50),
  provider_reference text,
  -- Where the buyer pays. Set when the provider has opened the payment.
  checkout_url text,
  -- What the buyer was asked to pay, in santim.
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency = 'ETB'),
  expires_at timestamptz NOT NULL,
  -- For a payment the provider collected: 'funded' when it went into the holding, 'unmatched' when it
  -- could not be used (wrong amount, or the deal was no longer waiting for money) and is owed back.
  result text CHECK (result IN ('funded', 'unmatched')),
  -- A short code saying why a collected payment was not used. Never personal data.
  reason text CHECK (length(reason) <= 100),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT payments_result_only_when_collected CHECK ((state = 'SUCCEEDED') = (result IS NOT NULL))
);

-- A holding has at most one payment open at a time.
CREATE UNIQUE INDEX payments_one_open_per_holding ON app.payments (holding_id) WHERE state IN ('CREATED', 'PENDING');
CREATE INDEX payments_open ON app.payments (id) WHERE state IN ('CREATED', 'PENDING');
CREATE INDEX payments_deal ON app.payments (deal_id);

GRANT SELECT, INSERT, UPDATE ON app.payments TO escrow_app;
