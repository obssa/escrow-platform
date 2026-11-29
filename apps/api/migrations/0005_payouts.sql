-- Delivery, the checking time, and paying the seller. See docs/03-domain-and-money.md, sections 3.4, 4 and 9.

ALTER TABLE app.deals
  -- When the buyer's checking time ends. Set when the seller marks the deal delivered.
  ADD COLUMN inspection_ends_at timestamptz,
  -- Set once the end of the checking time has been looked at and the deal was not released automatically.
  ADD COLUMN auto_release_checked_at timestamptz;

CREATE INDEX deals_inspecting ON app.deals (inspection_ends_at) WHERE state = 'INSPECTING' AND auto_release_checked_at IS NULL;

-- Money going out to a seller. The id of a payout is the reference we give the provider,
-- so sending the same payout twice can never pay twice.
CREATE TABLE app.payouts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  holding_id uuid NOT NULL REFERENCES app.holdings (id),
  state text NOT NULL CHECK (state IN ('QUEUED', 'AWAITING_APPROVAL', 'APPROVED', 'SUBMITTED', 'FAILED', 'NEEDS_ATTENTION', 'CONFIRMED')),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 50),
  provider_reference text,
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency = 'ETB'),
  -- How many times it has been handed to the provider.
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  -- Not sent before this time. Larger payouts wait, which gives time to stop a mistake.
  not_before timestamptz NOT NULL,
  -- A short code saying why a person needs to look at it. Never personal data.
  attention text CHECK (length(attention) <= 100),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  -- The money of one holding is paid out once.
  CONSTRAINT payouts_one_per_holding UNIQUE (holding_id)
);

CREATE INDEX payouts_submitted ON app.payouts (id) WHERE state = 'SUBMITTED';

-- Every change of a payout's state, and who caused it.
CREATE TABLE app.payout_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  payout_id uuid NOT NULL REFERENCES app.payouts (id),
  event text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  actor text NOT NULL CHECK (actor IN ('system', 'operator')),
  actor_id text NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX payout_events_payout ON app.payout_events (payout_id, id);

-- Switches an operator can flip. The only one so far stops every payout from being sent.
CREATE TABLE app.switches (
  name text PRIMARY KEY CHECK (name IN ('payouts_paused')),
  is_on boolean NOT NULL,
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL
);

INSERT INTO app.switches (name, is_on, changed_by, changed_at) VALUES ('payouts_paused', false, 'migration', now());

GRANT SELECT, INSERT, UPDATE ON app.payouts TO escrow_app;
GRANT SELECT, INSERT ON app.payout_events TO escrow_app;
GRANT SELECT, UPDATE ON app.switches TO escrow_app;
