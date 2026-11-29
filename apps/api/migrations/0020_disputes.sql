-- Disputes. See docs/03-domain-and-money.md, section 8, and docs/08-agreement-and-terms.md.
--
-- A dispute names the agreed point or term it is about, under the version of the terms both sides accepted. Opening it
-- freezes the money; it then moves only by an offer both sides accept, or by a decision a person records.

CREATE TABLE app.disputes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  opened_by text NOT NULL CHECK (opened_by IN ('buyer', 'seller')),
  opened_by_id text NOT NULL CHECK (length(opened_by_id) BETWEEN 1 AND 100),
  -- The dispute machine (docs/03, section 3.5).
  state text NOT NULL CHECK (state IN ('OPEN', 'NEGOTIATING', 'IN_REVIEW', 'DECIDED', 'APPEALED', 'REFERRED_EXTERNAL', 'FINAL', 'CLOSED', 'WITHDRAWN')),
  -- Why, as a code.
  reason text NOT NULL CHECK (reason IN ('NOT_DELIVERED', 'NOT_AS_DESCRIBED', 'DAMAGED', 'NOT_WORKING', 'BUYER_NOT_CONFIRMING', 'OTHER')),
  -- What it is about: one of the agreed acceptance points (by its place in the list), or one term of the deal.
  terms_version integer NOT NULL CHECK (terms_version >= 1),
  point_index integer CHECK (point_index >= 0),
  term text CHECK (term IN ('item', 'condition', 'included', 'delivery')),
  CONSTRAINT disputes_about_one_thing CHECK ((point_index IS NULL) <> (term IS NULL)),
  -- The opener's own words. Personal data: shown to the parties and the case handler, never logged.
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  -- When the two sides' time to agree ends and a case handler takes over.
  negotiation_ends_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

-- A deal has at most one dispute that is still going on.
CREATE UNIQUE INDEX disputes_one_live_per_deal ON app.disputes (deal_id) WHERE state NOT IN ('CLOSED', 'WITHDRAWN');
CREATE INDEX disputes_negotiation_due ON app.disputes (negotiation_ends_at) WHERE state = 'NEGOTIATING';

-- Every change of a dispute's state, and who caused it. Rows are only ever added.
CREATE TABLE app.dispute_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  dispute_id uuid NOT NULL REFERENCES app.disputes (id),
  event text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  actor text NOT NULL CHECK (actor IN ('buyer', 'seller', 'system', 'operator')),
  actor_id text NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX dispute_events_dispute ON app.dispute_events (dispute_id, id);

GRANT SELECT, INSERT, UPDATE ON app.disputes TO escrow_app;
GRANT SELECT, INSERT ON app.dispute_events TO escrow_app;
