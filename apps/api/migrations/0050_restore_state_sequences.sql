-- Fixes from the review of #102 and #105 (docs/money-review.md, fifty-fourth review).
--
-- restore_state read a sequence's place from pg_sequences, whose last_value is empty for a sequence set to be called
-- next (setval(..., false), ALTER ... RESTART): a sequence set right was named as behind. It now reads the sequence
-- itself: the next value it gives, against the highest id in its table. And advance_xid also refuses when the ids it
-- would use, with the oldest unfrozen transaction on the server, would come near wraparound protection.

CREATE OR REPLACE FUNCTION audit.restore_state(p_old_next xid8 DEFAULT NULL) RETURNS TABLE (gap numeric, target xid8, behind text[])
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t numeric := 0;
  s record;
  x xid8;
  top bigint;
  last bigint;
  called boolean;
BEGIN
  SELECT coalesce(max(last_xid::text::numeric), 0) INTO t FROM audit.marks;
  t := greatest(t, (SELECT coalesce(max(row_xid::text::numeric), 0) FROM audit.seals));
  FOR s IN SELECT name FROM audit.sources LOOP
    EXECUTE format('SELECT max(created_xid) FROM %s', s.name::regclass) INTO x;
    IF x IS NOT NULL THEN t := greatest(t, x::text::numeric); END IF;
  END LOOP;
  t := greatest(t, (SELECT coalesce(max(created_xid::text::numeric), 0) FROM ledger.entries));
  t := greatest(t, (SELECT coalesce(max(greatest(proposed_xid, decided_xid)::text::numeric), 0) FROM app.staff_changes));
  IF p_old_next IS NOT NULL THEN t := greatest(t, p_old_next::text::numeric - 1); END IF;
  target := t::text::xid8;
  gap := greatest(0, t + 1 - pg_snapshot_xmax(pg_current_snapshot())::text::numeric);
  behind := ARRAY[]::text[];
  FOR s IN SELECT unnest(ARRAY['audit.seals', 'ledger.entries']) AS tbl LOOP
    EXECUTE format('SELECT max(id) FROM %s', s.tbl::regclass) INTO top;
    EXECUTE format('SELECT last_value, is_called FROM %s', pg_get_serial_sequence(s.tbl, 'id')::regclass) INTO last, called;
    -- The next value the sequence gives must be above every id already in its table.
    IF top IS NOT NULL AND (CASE WHEN called THEN last + 1 ELSE last END) <= top THEN behind := behind || s.tbl; END IF;
  END LOOP;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE PROCEDURE audit.advance_xid(p_old_next xid8 DEFAULT NULL) LANGUAGE plpgsql AS $$
DECLARE
  goal xid8;
  left_to_use numeric;
  oldest numeric;
  used bigint := 0;
BEGIN
  SELECT r.target, r.gap INTO goal, left_to_use FROM audit.restore_state(p_old_next) r;
  IF left_to_use > 1000000000 THEN
    RAISE EXCEPTION 'the gap is over a billion transaction ids: set the counter with pg_resetwal -e, or restore physically';
  END IF;
  -- Wraparound protection counts from the oldest unfrozen transaction in any database on the server.
  SELECT max(pg_catalog.age(datfrozenxid)) INTO oldest FROM pg_catalog.pg_database;
  IF oldest + left_to_use > 1500000000 THEN
    RAISE EXCEPTION 'using % ids would bring the server near wraparound protection (the oldest unfrozen transaction is % old): vacuum first, or set the counter', left_to_use, oldest;
  END IF;
  WHILE pg_catalog.pg_current_xact_id() <= goal LOOP
    COMMIT;
    used := used + 1;
    IF used % 1000000 = 0 THEN
      RAISE NOTICE 'used % transaction ids', used;
    END IF;
  END LOOP;
END;
$$;
