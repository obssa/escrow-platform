-- Fixes from the first independent review of the ledger (29 Nov 2026). See docs/money-review.md.
--
-- The guards in 0001 stop the application. They cannot stop the role that owns these tables: an
-- owner can switch triggers off. So the ledger now also makes tampering detectable afterwards:
--
--   1. Each entry's fingerprint is worked out from what is actually stored (its event, reference and
--      every posting line). The standing checks recompute it, so a changed, added or removed line,
--      however it got there, shows up as a tampered entry.
--   2. Lines can be added to an entry only in the transaction that created it.
--   3. The chart of accounts cannot be changed in place.
--
-- In production the owner role is a separate login that is used only for migrations (docs/04).

-- The fingerprint of an entry from its parts, in one fixed form. JSON keeps the parts apart, so no
-- choice of event or reference text can make two different entries look the same.
CREATE FUNCTION ledger.fingerprint(p_event text, p_reference text, p_lines jsonb) RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT encode(sha256(convert_to(jsonb_build_object('event', p_event, 'reference', p_reference, 'postings', p_lines)::text, 'UTF8')), 'hex')
$$;

-- The fingerprint of an entry as it is stored now.
CREATE FUNCTION ledger.stored_fingerprint(p_entry_id bigint) RETURNS text
LANGUAGE sql STABLE
SET search_path = ledger, pg_temp
AS $$
  SELECT ledger.fingerprint(
    e.event,
    e.reference,
    coalesce(
      (SELECT jsonb_agg(
                jsonb_build_object('kind', p.account_kind, 'subject', p.account_subject, 'direction', p.direction, 'amount', p.amount::text, 'currency', p.currency)
                ORDER BY p.line)
         FROM ledger.postings p WHERE p.entry_id = e.id),
      '[]'::jsonb))
  FROM ledger.entries e
  WHERE e.id = p_entry_id
$$;

-- 2. The transaction that created each entry. Lines may be added only by that same transaction.
ALTER TABLE ledger.entries ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE FUNCTION ledger.lines_only_while_new() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
BEGIN
  IF (SELECT created_xid FROM ledger.entries WHERE id = NEW.entry_id) IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'lines can be added to ledger entry % only when it is written', NEW.entry_id USING ERRCODE = 'LG005';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER postings_only_while_new BEFORE INSERT ON ledger.postings
  FOR EACH ROW EXECUTE FUNCTION ledger.lines_only_while_new();

-- 3. The chart of accounts is fixed. Changing it is a new migration, never an edit.
CREATE TRIGGER account_kinds_fixed BEFORE UPDATE OR DELETE ON ledger.account_kinds
  FOR EACH ROW EXECUTE FUNCTION ledger.refuse_change();
CREATE TRIGGER account_kinds_no_truncate BEFORE TRUNCATE ON ledger.account_kinds
  FOR EACH STATEMENT EXECUTE FUNCTION ledger.refuse_change();

-- 1. Existing entries get fingerprints in the new form. This is the only time stored entries are
--    rewritten, done here in the migration, in the open, with the guard switched back on at once.
ALTER TABLE ledger.entries DISABLE TRIGGER entries_append_only;
UPDATE ledger.entries SET content_hash = ledger.stored_fingerprint(id);
ALTER TABLE ledger.entries ENABLE TRIGGER entries_append_only;

-- The only way to write an entry, now fingerprinting the parts in the fixed form above and checking
-- that what was stored is exactly what was asked for.
CREATE OR REPLACE FUNCTION ledger.post(p_key text, p_event text, p_reference text, p_postings jsonb)
RETURNS TABLE (posted_entry_id bigint, was_created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
DECLARE
  v_id bigint;
  v_existing_hash text;
  v_lines jsonb;
  v_hash text;
BEGIN
  SELECT coalesce(jsonb_agg(
           jsonb_build_object(
             'kind', t.elem ->> 'kind',
             'subject', t.elem ->> 'subject',
             'direction', t.elem ->> 'direction',
             'amount', ((t.elem ->> 'amount')::bigint)::text,
             'currency', t.elem ->> 'currency')
           ORDER BY t.ord), '[]'::jsonb)
    INTO v_lines
    FROM jsonb_array_elements(p_postings) WITH ORDINALITY AS t (elem, ord);
  v_hash := ledger.fingerprint(p_event, p_reference, v_lines);

  INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash)
  VALUES (p_key, p_event, p_reference, v_hash)
  ON CONFLICT ON CONSTRAINT entries_idempotency_key_unique DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT e.id, e.content_hash INTO v_id, v_existing_hash FROM ledger.entries e WHERE e.idempotency_key = p_key;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'concurrent post of key %', p_key USING ERRCODE = '40001';
    END IF;
    IF v_existing_hash <> v_hash THEN
      RAISE EXCEPTION 'idempotency key % was already used for a different entry', p_key USING ERRCODE = 'LG002';
    END IF;
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END IF;

  INSERT INTO ledger.postings (entry_id, line, account_kind, account_subject, direction, amount, currency)
  SELECT v_id, t.ord::integer, t.elem ->> 'kind', t.elem ->> 'subject', t.elem ->> 'direction', (t.elem ->> 'amount')::bigint, t.elem ->> 'currency'
  FROM jsonb_array_elements(p_postings) WITH ORDINALITY AS t (elem, ord)
  ORDER BY t.ord;

  PERFORM ledger.check_entry(v_id);
  IF ledger.stored_fingerprint(v_id) <> v_hash THEN
    RAISE EXCEPTION 'ledger entry % was not stored as asked', v_id USING ERRCODE = 'LG006';
  END IF;
  RETURN QUERY SELECT v_id, true;
END
$$;

REVOKE ALL ON FUNCTION ledger.fingerprint(text, text, jsonb), ledger.stored_fingerprint(bigint), ledger.lines_only_while_new() FROM PUBLIC;
-- The standing checks, which run as the application, recompute fingerprints.
GRANT EXECUTE ON FUNCTION ledger.fingerprint(text, text, jsonb), ledger.stored_fingerprint(bigint) TO escrow_app;
