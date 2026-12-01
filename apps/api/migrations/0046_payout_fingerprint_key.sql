-- The fingerprint of where each payout attempt was sent gets its own key (before live mode, from the forty-first
-- review: docs/money-review.md). Each fingerprint names the key that made it, by that key's own fingerprint (Argon2id,
-- never the key), so rotating the key keeps a payout's sends again going while the previous key is configured.
-- Fingerprints kept before this name no key: made with the handover code key, which no longer makes them, they count as
-- kept with none, and such a payout goes to a person when sent again.

ALTER TABLE app.transfer_attempts ADD COLUMN destination_key text CHECK (destination_key ~ '^[0-9a-f]{16}$');
ALTER TABLE app.transfer_attempts ADD CONSTRAINT transfer_attempts_key_with_hash CHECK (destination_key IS NULL OR destination_hash IS NOT NULL);
-- Both are written once, with the attempt: neither changes, nor is added to an attempt kept without them.
DROP TRIGGER transfer_attempts_set_once ON app.transfer_attempts;
CREATE FUNCTION app.transfer_attempts_destination_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.destination_hash IS DISTINCT FROM OLD.destination_hash OR NEW.destination_key IS DISTINCT FROM OLD.destination_key THEN
    RAISE EXCEPTION 'transfer_attempts destination is set once, with the attempt, and cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transfer_attempts_destination_fixed BEFORE UPDATE ON app.transfer_attempts FOR EACH ROW EXECUTE FUNCTION app.transfer_attempts_destination_fixed();
