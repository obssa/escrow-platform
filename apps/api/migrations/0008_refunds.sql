-- Money going back to the person who paid it. See docs/03-domain-and-money.md, sections 3.3 and 3.4.
--
-- So far only one kind: a payment that was collected but could not fund its deal (wrong amount, a deal
-- no longer waiting for money, a payment that succeeded after it was closed). That money is owed back
-- from `unallocated_receipts` and is returned in full, to the payment it came from.
-- Refunds out of a holding (cancelling, a dispute decision) will widen `source` when they are built.

CREATE TABLE app.refunds (
  -- Our reference for the refund, given to the provider. Sending it twice can never refund twice.
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  -- The payment the money is given back to.
  payment_id uuid NOT NULL REFERENCES app.payments (id),
  source text NOT NULL CHECK (source IN ('unallocated')),
  -- The same steps as a payout (docs/03, section 3.4).
  state text NOT NULL CHECK (state IN ('QUEUED', 'AWAITING_APPROVAL', 'APPROVED', 'SUBMITTED', 'FAILED', 'NEEDS_ATTENTION', 'CONFIRMED')),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 50),
  provider_reference text,
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency = 'ETB'),
  -- How many times it has been handed to the provider.
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  -- Why the money is going back, as a short code. Never personal data.
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 100),
  -- A short code saying why a person needs to look at it. Never personal data.
  attention text CHECK (length(attention) <= 100),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

-- Money owed back for one payment is returned once.
CREATE UNIQUE INDEX refunds_one_return_per_payment ON app.refunds (payment_id) WHERE source = 'unallocated';
CREATE INDEX refunds_submitted ON app.refunds (id) WHERE state = 'SUBMITTED';

-- Every change of a refund's state, and who caused it.
CREATE TABLE app.refund_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  refund_id uuid NOT NULL REFERENCES app.refunds (id),
  event text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  actor text NOT NULL CHECK (actor IN ('system', 'operator')),
  actor_id text NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX refund_events_refund ON app.refund_events (refund_id, id);

GRANT SELECT, INSERT, UPDATE ON app.refunds TO escrow_app;
GRANT SELECT, INSERT ON app.refund_events TO escrow_app;
