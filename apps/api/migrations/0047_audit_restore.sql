-- Restoring the audit log from a logical copy (pg_dump, logical replication) into another server (docs/03, section 9).
--
-- Records carry the transaction id that wrote them (created_xid), and sealing goes forward in that order. A logical copy
-- keeps the ids as data, but the new server counts transactions from its own, usually lower, place: until it passes
-- every id in the copy, records it writes sort before ones already sealed (and are never sealed), and records copied
-- before they were sealed wait. These two let the owner see the gap and close it before the application starts.

-- How many transaction ids the server must still use before the copied log is behind it: 0 when it is. Owner only.
CREATE FUNCTION audit.restore_gap() RETURNS numeric LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target numeric := 0;
  s record;
  x xid8;
BEGIN
  SELECT coalesce(max(last_xid::text::numeric), 0) INTO target FROM audit.marks;
  target := greatest(target, (SELECT coalesce(max(row_xid::text::numeric), 0) FROM audit.seals));
  FOR s IN SELECT name FROM audit.sources LOOP
    EXECUTE format('SELECT max(created_xid) FROM %s', s.name::regclass) INTO x;
    IF x IS NOT NULL THEN target := greatest(target, x::text::numeric); END IF;
  END LOOP;
  -- The next id the server will hand out must be above every id in the copy.
  RETURN greatest(0, target + 1 - pg_snapshot_xmax(pg_current_snapshot())::text::numeric);
END;
$$;

-- Uses transaction ids, one committed transaction each, until the server's next one is above p_target. For a server
-- whose counter cannot be set (a managed one: elsewhere `pg_resetwal -e` is quicker). Called alone (`CALL`), never in a
-- transaction block, and with the application stopped. Refused for a gap so large it would bring on wraparound
-- protection: then the counter must be set, or the copy restored physically. Owner only.
CREATE PROCEDURE audit.advance_xid(p_target xid8) LANGUAGE plpgsql AS $$
DECLARE
  used bigint := 0;
BEGIN
  IF p_target::text::numeric - pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text::numeric > 1000000000 THEN
    RAISE EXCEPTION 'the gap is over a billion transaction ids: set the counter with pg_resetwal -e, or restore physically';
  END IF;
  WHILE pg_catalog.pg_current_xact_id() <= p_target LOOP
    COMMIT;
    used := used + 1;
    IF used % 1000000 = 0 THEN
      RAISE NOTICE 'used % transaction ids', used;
    END IF;
  END LOOP;
END;
$$;

REVOKE EXECUTE ON FUNCTION audit.restore_gap() FROM PUBLIC;
REVOKE EXECUTE ON PROCEDURE audit.advance_xid(xid8) FROM PUBLIC;
