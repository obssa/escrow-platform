-- Two people may book a payout or refund as never made (security audit, Dec 2026, M2-M3). Chapa never answers that it
-- has no record of a transfer or refund, and finds a refund only by the id a lost answer held. So a payout or refund
-- whose outcome stays unknown could not leave "sent", and its money stayed in transit with no way out.
--
-- A person who has checked with the provider (its dashboard, or its support) puts forward that it was never made; a
-- second person approves it. Only then is the money owed again, and the reference is recorded as ruled not made: a
-- requeue still asks the provider about it, but its silence then counts as "never heard of it". The reference stays
-- watched: if the provider later says it was made after all, the payout or refund is held, as for any given-up
-- reference (for a refund under Chapa, found only by the id a lost answer held, the watch cannot see it). Each step is
-- also kept in the payout's or refund's sealed history. The evidence is a short code, never free text.
SET LOCAL lock_timeout = '5s';

ALTER TABLE app.transfer_attempts ADD COLUMN ruled_not_made_at timestamptz;
-- When the latest request under a reference went out: a ruling waits a day from the last request, not the first.
ALTER TABLE app.transfer_attempts ADD COLUMN last_request_at timestamptz;

-- Set once, as `refused_at` is (0081).
CREATE OR REPLACE FUNCTION app.transfer_attempts_refusal_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.refused_at IS NOT NULL AND NEW.refused_at IS DISTINCT FROM OLD.refused_at)
     OR (OLD.ruled_not_made_at IS NOT NULL AND NEW.ruled_not_made_at IS DISTINCT FROM OLD.ruled_not_made_at) THEN
    RAISE EXCEPTION 'transfer_attempts refused_at and ruled_not_made_at are set once and cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE app.not_made_rulings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  kind text NOT NULL CHECK (kind IN ('payout', 'refund')),
  -- The payout or refund, and its attempt as it was when the ruling was put forward: approved only while unchanged.
  owner_id uuid NOT NULL,
  reference uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt >= 1),
  requests integer NOT NULL CHECK (requests >= 0),
  evidence text NOT NULL CHECK (evidence IN ('PROVIDER_DASHBOARD_SHOWS_NONE', 'PROVIDER_SUPPORT_CONFIRMED_NONE')),
  proposed_by text NOT NULL CHECK (length(proposed_by) BETWEEN 1 AND 100),
  proposed_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'APPROVED', 'REFUSED', 'LAPSED')),
  decided_by text CHECK (length(decided_by) BETWEEN 1 AND 100),
  decided_at timestamptz,
  CHECK ((state = 'OPEN') = (decided_at IS NULL)),
  -- Nobody approves what they put forward.
  CHECK (state <> 'APPROVED' OR (decided_by IS NOT NULL AND decided_by <> proposed_by))
);

-- One open ruling per payout or refund.
CREATE UNIQUE INDEX not_made_rulings_one_open ON app.not_made_rulings (kind, owner_id) WHERE state = 'OPEN';

-- Decided once; what was put forward never changes.
CREATE FUNCTION app.not_made_rulings_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'OPEN'
     OR (NEW.mode, NEW.kind, NEW.owner_id, NEW.reference, NEW.attempt, NEW.requests, NEW.evidence, NEW.proposed_by, NEW.proposed_at)
        IS DISTINCT FROM (OLD.mode, OLD.kind, OLD.owner_id, OLD.reference, OLD.attempt, OLD.requests, OLD.evidence, OLD.proposed_by, OLD.proposed_at) THEN
    RAISE EXCEPTION 'a ruling is decided once, and what was put forward never changes' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER not_made_rulings_fixed BEFORE UPDATE ON app.not_made_rulings FOR EACH ROW EXECUTE FUNCTION app.not_made_rulings_fixed();
CREATE TRIGGER not_made_rulings_kept BEFORE DELETE ON app.not_made_rulings FOR EACH ROW EXECUTE FUNCTION app.not_made_rulings_fixed();

GRANT SELECT, INSERT, UPDATE ON app.not_made_rulings TO escrow_app;

-- Staff and system work only: no person or organisation reads or writes a ruling.
ALTER TABLE app.not_made_rulings ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_only ON app.not_made_rulings USING (app.sees_every_deal()) WITH CHECK (app.sees_every_deal());
