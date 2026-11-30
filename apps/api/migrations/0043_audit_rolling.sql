-- Fixes from the review of #91 (docs/money-review.md, forty-sixth review).
--
-- The check now goes over the whole log again and again, a slice per round, in three parts:
--   1. the seals added since the last look: their chain and their records (it no longer stops at a problem: what it
--      found is found again by the rolling parts, each time round);
--   2. a rolling slice of all the seals: each one's chain link to the seal before it (so a seal edited or deleted with
--      its record shows) and its record as stored now;
--   3. a rolling slice of each table's records behind its mark: each must have its seal (so a record added behind the
--      seal with the guards off, or a record deleted with its seal, shows).
-- A seal deleted with its record shows as a broken link (the next seal's previous hash no longer matches). Seal ids may
-- skip numbers (a rolled-back sealing uses some up), so only the hashes are compared. Its limits are its own: callers
-- cannot stop or skip it. `audit.pending()` finds the oldest waiting record by its
-- transaction and id, not by text, and counts at most a fixed number, so a backlog does not slow every round.

CREATE TABLE audit.scan (
  source text PRIMARY KEY REFERENCES audit.sources (name),
  last_xid xid8 NOT NULL DEFAULT '0'::xid8,
  last_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
);
INSERT INTO audit.scan (source) SELECT name FROM audit.sources;

DROP FUNCTION audit.check(integer, integer);
CREATE FUNCTION audit.check() RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  new_limit constant integer := 500;
  old_limit constant integer := 300;
  scan_limit constant integer := 300;
  cp record;
  s record;
  prev_id bigint;
  prev_hash text;
  now_hash text;
  last_seen bigint;
  last_seen_hash text;
  top bigint;
  rehashed bigint;
  m record;
  r record;
  sc record;
  scanned integer;
  v_last_xid xid8;
  v_last_id uuid;
BEGIN
  SELECT * INTO cp FROM audit.checkpoint FOR UPDATE;

  -- 1. The newest seals.
  prev_id := cp.chain_id;
  prev_hash := cp.chain_hash;
  last_seen := cp.chain_id;
  last_seen_hash := cp.chain_hash;
  FOR s IN SELECT * FROM audit.seals WHERE id > cp.chain_id ORDER BY id LIMIT new_limit LOOP
    IF s.prev_hash <> prev_hash OR s.hash <> audit.link(s.prev_hash, s.source, s.row_id, s.row_hash) THEN
      RETURN NEXT format('seal %s: the chain is broken', s.id);
    END IF;
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
    END IF;
    prev_id := s.id;
    prev_hash := s.hash;
    last_seen := s.id;
    last_seen_hash := s.hash;
  END LOOP;

  -- 2. A rolling slice of every seal: its link to the seal before it, and its record.
  SELECT coalesce(max(id), 0) INTO top FROM audit.seals;
  rehashed := cp.rehash_id;
  SELECT x.id, x.hash INTO prev_id, prev_hash FROM audit.seals x WHERE x.id <= cp.rehash_id ORDER BY x.id DESC LIMIT 1;
  IF prev_id IS NULL THEN prev_id := 0; prev_hash := repeat('0', 64); END IF;
  FOR s IN SELECT * FROM audit.seals WHERE id > cp.rehash_id ORDER BY id LIMIT old_limit LOOP
    IF s.prev_hash <> prev_hash OR s.hash <> audit.link(s.prev_hash, s.source, s.row_id, s.row_hash) THEN
      RETURN NEXT format('seal %s: the chain is broken', s.id);
    END IF;
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
    END IF;
    prev_id := s.id;
    prev_hash := s.hash;
    rehashed := s.id;
  END LOOP;
  IF rehashed >= top THEN rehashed := 0; END IF;
  IF top > 0 AND (SELECT hash FROM audit.seals WHERE id = top) IS DISTINCT FROM (SELECT hash FROM audit.head) THEN
    RETURN NEXT 'the head does not match the last seal';
  END IF;

  -- 3. A rolling slice of each table's records behind its mark: each must have its seal.
  FOR sc IN SELECT c.source, c.last_xid, c.last_id, m2.last_xid AS mark_xid, m2.last_id AS mark_id
              FROM audit.scan c JOIN audit.marks m2 ON m2.source = c.source ORDER BY c.source LOOP
    scanned := 0;
    v_last_xid := NULL;
    FOR r IN EXECUTE format(
      'SELECT r.id, r.created_xid, EXISTS (SELECT 1 FROM audit.seals x WHERE x.source = %L AND x.row_id = r.id) AS sealed
         FROM %s r WHERE (r.created_xid, r.id) > ($1, $2) AND (r.created_xid, r.id) <= ($3, $4) ORDER BY r.created_xid, r.id LIMIT $5',
      sc.source, sc.source::regclass) USING sc.last_xid, sc.last_id, sc.mark_xid, sc.mark_id, scan_limit / 3
    LOOP
      IF NOT r.sealed THEN RETURN NEXT format('%s %s: behind the seal but never sealed', sc.source, r.id); END IF;
      scanned := scanned + 1;
      v_last_xid := r.created_xid;
      v_last_id := r.id;
    END LOOP;
    IF v_last_xid IS NULL OR scanned < scan_limit / 3 THEN
      UPDATE audit.scan SET last_xid = '0'::xid8, last_id = '00000000-0000-0000-0000-000000000000' WHERE source = sc.source;
    ELSE
      UPDATE audit.scan SET last_xid = v_last_xid, last_id = v_last_id WHERE source = sc.source;
    END IF;
  END LOOP;

  UPDATE audit.checkpoint SET chain_id = last_seen, chain_hash = last_seen_hash, rehash_id = rehashed;
END;
$$;

DROP FUNCTION audit.pending();
CREATE FUNCTION audit.pending() RETURNS TABLE (waiting bigint, oldest text, impossible bigint, unready text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ceiling xid8 := pg_snapshot_xmax(pg_current_snapshot());
  cap constant integer := 10000;
  m record;
  n bigint;
  o_xid xid8;
  o_id uuid;
  best_xid xid8;
  best_id uuid;
  best_source text;
  f bigint;
BEGIN
  waiting := 0;
  impossible := 0;
  FOR m IN SELECT source, last_xid, last_id FROM audit.marks LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM %s r WHERE (r.created_xid, r.id) > ($1, $2) LIMIT $3) c', m.source::regclass)
      INTO n USING m.last_xid, m.last_id, cap;
    waiting := least(cap, waiting + n);
    EXECUTE format('SELECT r.created_xid, r.id FROM %s r WHERE (r.created_xid, r.id) > ($1, $2) AND r.created_xid < $3 ORDER BY r.created_xid, r.id LIMIT 1', m.source::regclass)
      INTO o_xid, o_id USING m.last_xid, m.last_id, ceiling;
    IF o_xid IS NOT NULL AND (best_xid IS NULL OR (o_xid, o_id) < (best_xid, best_id)) THEN
      best_xid := o_xid;
      best_id := o_id;
      best_source := m.source;
    END IF;
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM %s r WHERE r.created_xid >= $1 LIMIT $2) c', m.source::regclass) INTO f USING ceiling, cap;
    impossible := impossible + f;
  END LOOP;
  oldest := CASE WHEN best_xid IS NULL THEN NULL ELSE best_source || ':' || best_xid::text || ':' || best_id::text END;
  SELECT array_agg(s.name ORDER BY s.position) INTO unready FROM audit.sources s WHERE s.name NOT IN (SELECT name FROM audit.ready());
  RETURN NEXT;
END;
$$;

GRANT EXECUTE ON FUNCTION audit.pending(), audit.check() TO escrow_app;
REVOKE EXECUTE ON FUNCTION audit.pending(), audit.check() FROM PUBLIC;
