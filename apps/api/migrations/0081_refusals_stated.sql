-- A payout or refund the provider refused outright is booked as failed (security audit, Dec 2026, M3). Chapa never
-- answers "not found" for a transfer or refund it has no record of, so before this, a refusal was asked about, the
-- answer was always "unknown", and the money stayed in transit with no way out.
--
-- `refused_at` is set when the provider stated a refusal (it said no, rather than failing to answer) of a request under
-- this reference, while no earlier request under it was left without an answer and the provider never said it had it.
-- Nothing can have been made under such a reference, so a person may send the payout or refund again under a new one
-- without asking the provider about the old one first. Set once.
SET LOCAL lock_timeout = '5s';

ALTER TABLE app.transfer_attempts ADD COLUMN refused_at timestamptz;

-- Set once: a refusal is never written over or taken back (review of #205).
CREATE FUNCTION app.transfer_attempts_refusal_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.refused_at IS NOT NULL AND NEW.refused_at IS DISTINCT FROM OLD.refused_at THEN
    RAISE EXCEPTION 'transfer_attempts refused_at is set once and cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transfer_attempts_refusal_fixed BEFORE UPDATE ON app.transfer_attempts FOR EACH ROW EXECUTE FUNCTION app.transfer_attempts_refusal_fixed();
