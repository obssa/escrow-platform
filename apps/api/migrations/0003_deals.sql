-- Deals and their agreements. See docs/03-domain-and-money.md, section 3, and docs/08-agreement-and-terms.md.
--
-- A deal row holds the current state. Everything that proves how it got there is kept in tables
-- the application can add to but never change: every version of the terms, every confirmation
-- and acceptance, every state change and every automatic decision.

CREATE TABLE app.deals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Test deals use the simulated provider and can never reach a real one.
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  state text NOT NULL CHECK (state IN (
    'DRAFT', 'PROPOSED', 'AGREED', 'ACTIVE', 'DELIVERED', 'INSPECTING', 'RETURNING', 'DISPUTED', 'ACCEPTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'
  )),
  buyer_id text NOT NULL CHECK (length(buyer_id) BETWEEN 1 AND 100),
  seller_id text NOT NULL CHECK (length(seller_id) BETWEEN 1 AND 100),
  category text NOT NULL,
  -- The price in the current version of the terms, in santim.
  price bigint NOT NULL CHECK (price > 0),
  currency text NOT NULL CHECK (currency = 'ETB'),
  -- The rule set in force when the deal was created. It never changes for this deal.
  rule_set_version integer NOT NULL CHECK (rule_set_version >= 1),
  -- The current version of the terms and where each side stands on it.
  terms_version integer NOT NULL CHECK (terms_version >= 1),
  terms_fingerprint text NOT NULL CHECK (terms_fingerprint ~ '^[0-9a-f]{64}$'),
  agreement jsonb NOT NULL,
  acceptance_deadline timestamptz NOT NULL,
  funding_deadline timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT deals_two_parties CHECK (buyer_id <> seller_id)
);

CREATE INDEX deals_buyer ON app.deals (buyer_id, created_at);
CREATE INDEX deals_seller ON app.deals (seller_id, created_at);
CREATE INDEX deals_created ON app.deals (mode, created_at);

-- Every version of the terms, exactly as both sides were shown it. A new version makes the one before it void.
CREATE TABLE app.deal_terms (
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  version integer NOT NULL CHECK (version >= 1),
  -- SHA-256 of the canonical document. Both sides accept this exact value.
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  document jsonb NOT NULL,
  -- The money breakdown shown with this version: price, fee, VAT, what the buyer pays, what the seller receives.
  quote jsonb NOT NULL,
  proposed_by text NOT NULL CHECK (proposed_by IN ('buyer', 'seller')),
  -- Why the terms were changed. Empty for the first version.
  reason text NOT NULL CHECK (length(reason) <= 500),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (deal_id, version)
);

-- Proof of agreement: who proposed, who confirmed which key point, who accepted, for which exact version, and when.
CREATE TABLE app.agreement_evidence (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  version integer NOT NULL,
  fingerprint text NOT NULL,
  side text NOT NULL CHECK (side IN ('buyer', 'seller')),
  user_id text NOT NULL,
  -- The person's verification level at that moment.
  level text NOT NULL,
  action text NOT NULL CHECK (action IN ('proposed', 'confirmed_point', 'accepted')),
  -- Which key point, when the action is confirmed_point.
  point text,
  at timestamptz NOT NULL,
  CONSTRAINT evidence_point_only_for_confirmation CHECK ((action = 'confirmed_point') = (point IS NOT NULL)),
  FOREIGN KEY (deal_id, version) REFERENCES app.deal_terms (deal_id, version)
);

CREATE INDEX agreement_evidence_deal ON app.agreement_evidence (deal_id, id);

-- Every change of a deal's state: what happened, who caused it, from which state to which.
CREATE TABLE app.deal_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  event text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  actor text NOT NULL CHECK (actor IN ('buyer', 'seller', 'system', 'operator')),
  -- The person, or empty when the system acted.
  actor_id text NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX deal_events_deal ON app.deal_events (deal_id, id);

-- Why the system allowed, refused or referred something: the inputs, the rule set version and the reasons.
CREATE TABLE app.decisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid REFERENCES app.deals (id),
  kind text NOT NULL,
  rule_set_version integer NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allow', 'deny', 'review')),
  record jsonb NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX decisions_deal ON app.decisions (deal_id, id);

-- The money side of a deal: one holding per deal for now (one per milestone later).
-- The amounts are fixed when both sides agree. The ledger records what actually arrives and leaves.
CREATE TABLE app.holdings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  deal_id uuid NOT NULL REFERENCES app.deals (id),
  state text NOT NULL CHECK (state IN (
    'UNFUNDED', 'PART_FUNDED', 'FUNDED', 'FROZEN', 'RELEASE_PENDING', 'REFUND_PENDING', 'SPLIT_PENDING', 'RELEASED', 'REFUNDED', 'SETTLED', 'CLOSED'
  )),
  terms_version integer NOT NULL,
  currency text NOT NULL CHECK (currency = 'ETB'),
  -- What the buyer must pay in, and how it is divided on release. Always: amount = seller_receives + fee + vat.
  amount bigint NOT NULL CHECK (amount > 0),
  seller_receives bigint NOT NULL CHECK (seller_receives > 0),
  fee bigint NOT NULL CHECK (fee >= 0),
  vat bigint NOT NULL CHECK (vat >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT holdings_parts_add_up CHECK (amount = seller_receives + fee + vat),
  FOREIGN KEY (deal_id, terms_version) REFERENCES app.deal_terms (deal_id, version)
);

CREATE INDEX holdings_deal ON app.holdings (deal_id);

-- The application may change only the two tables that hold current state. The records of what
-- happened can be added to and read, nothing else.
GRANT SELECT, INSERT, UPDATE ON app.deals, app.holdings TO escrow_app;
GRANT SELECT, INSERT ON app.deal_terms, app.agreement_evidence, app.deal_events, app.decisions TO escrow_app;
