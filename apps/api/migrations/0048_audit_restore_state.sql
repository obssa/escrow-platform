-- Fixes from the review of #100 (docs/money-review.md, fifty-third review).
--
-- The gap looked only at the audit tables, but the ledger and staff changes also compare their transaction ids with the
-- current one; it gave a count to turn into a target by hand; and nothing showed an id sequence left behind (logical
-- replication does not copy sequences), which stops sealing at the first new seal. One function now says all of it, and
-- the procedure works out its own target.

DROP PROCEDURE audit.advance_xid(xid8);
DROP FUNCTION audit.restore_gap();

-- What a restored copy still needs before the application starts. `p_old_next` is the old server's next transaction id,
-- written down before the copy was made (docs/03, section 9): every id it handed out is below it, recorded or not.
-- gap: how many ids this server must still use (0 when it is past every id in the copy); target: the highest id that
-- must lie behind it; behind: id sequences below the highest id already used in their table. Owner only.
CREATE FUNCTION audit.restore_state(p_old_next xid8 DEFAULT NULL) RETURNS TABLE (gap numeric, target xid8, behind text[])
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t numeric := 0;
  s record;
  x xid8;
  top bigint;
  last bigint;
BEGIN
  SELECT coalesce(max(last_xid::text::numeric), 0) INTO t FROM audit.marks;
  t := greatest(t, (SELECT coalesce(max(row_xid::text::numeric), 0) FROM audit.seals));
  FOR s IN SELECT name FROM audit.sources LOOP
    EXECUTE format('SELECT max(created_xid) FROM %s', s.name::regclass) INTO x;
    IF x IS NOT NULL THEN t := greatest(t, x::text::numeric); END IF;
  END LOOP;
  -- Compared with the current transaction's id by the ledger (an entry gains postings only in the transaction that made
  -- it) and by staff changes (a role changes only in the one that approved it).
  t := greatest(t, (SELECT coalesce(max(created_xid::text::numeric), 0) FROM ledger.entries));
  t := greatest(t, (SELECT coalesce(max(greatest(proposed_xid, decided_xid)::text::numeric), 0) FROM app.staff_changes));
  IF p_old_next IS NOT NULL THEN t := greatest(t, p_old_next::text::numeric - 1); END IF;
  target := t::text::xid8;
  gap := greatest(0, t + 1 - pg_snapshot_xmax(pg_current_snapshot())::text::numeric);
  behind := ARRAY[]::text[];
  FOR s IN SELECT unnest(ARRAY['audit.seals', 'ledger.entries']) AS tbl LOOP
    EXECUTE format('SELECT max(id) FROM %s', s.tbl::regclass) INTO top;
    SELECT q.last_value INTO last FROM pg_sequences q
     WHERE format('%I.%I', q.schemaname, q.sequencename)::regclass = pg_get_serial_sequence(s.tbl, 'id')::regclass;
    IF top IS NOT NULL AND coalesce(last, 0) < top THEN behind := behind || s.tbl; END IF;
  END LOOP;
  RETURN NEXT;
END;
$$;

-- Uses transaction ids, one committed transaction each, until the server is past the restore's target (with the old
-- server's next id, as for restore_state). For a server whose counter cannot be set (a managed one: elsewhere
-- `pg_resetwal -e` is quicker). Called alone (`CALL`), never in a transaction block, with the application stopped.
-- Refused for a gap so large it would bring on wraparound protection. Owner only.
CREATE PROCEDURE audit.advance_xid(p_old_next xid8 DEFAULT NULL) LANGUAGE plpgsql AS $$
DECLARE
  goal xid8;
  left_to_use numeric;
  used bigint := 0;
BEGIN
  SELECT r.target, r.gap INTO goal, left_to_use FROM audit.restore_state(p_old_next) r;
  IF left_to_use > 1000000000 THEN
    RAISE EXCEPTION 'the gap is over a billion transaction ids: set the counter with pg_resetwal -e, or restore physically';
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

REVOKE EXECUTE ON FUNCTION audit.restore_state(xid8) FROM PUBLIC;
REVOKE EXECUTE ON PROCEDURE audit.advance_xid(xid8) FROM PUBLIC;
