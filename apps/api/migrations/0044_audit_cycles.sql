-- Fixes from the review of #92 (docs/money-review.md, forty-seventh review).
--
-- 1. Each rolling cycle (of the seals, and of each table's records) has an end fixed when it starts, so it always comes
--    round however fast records arrive; before, a cycle chasing a growing top could never wrap.
-- 2. The last seal already checked must still be there, unchanged: if the newest records are cut off with their seals
--    (and the head wound back), that is reported every round until put right.
-- 3. The head is compared with the last seal in one statement, so a sealing that commits meanwhile is no false alarm.
-- 4. Every sealed table is scanned, also one added later.

ALTER TABLE audit.checkpoint ADD COLUMN rehash_end bigint NOT NULL DEFAULT 0;
ALTER TABLE audit.scan ADD COLUMN end_xid xid8 NOT NULL DEFAULT '0'::xid8;
ALTER TABLE audit.scan ADD COLUMN end_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';

CREATE OR REPLACE FUNCTION audit.check() RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  new_limit constant integer := 500;
  old_limit constant integer := 300;
  scan_each constant integer := 100;
  cp record;
  s record;
  prev_hash text;
  now_hash text;
  last_seen bigint;
  last_seen_hash text;
  cut boolean := false;
  end_id bigint;
  rehashed bigint;
  r record;
  sc record;
  scanned integer;
  v_last_xid xid8;
  v_last_id uuid;
BEGIN
  SELECT * INTO cp FROM audit.checkpoint FOR UPDATE;
  INSERT INTO audit.scan (source) SELECT name FROM audit.sources ON CONFLICT (source) DO NOTHING;

  -- 2. The last seal already checked is still there, unchanged; otherwise the newest records were cut off.
  IF cp.chain_id > 0 AND NOT EXISTS (SELECT 1 FROM audit.seals WHERE id = cp.chain_id AND hash = cp.chain_hash) THEN
    RETURN NEXT format('seal %s, already checked, is gone or changed: the newest records may have been cut off', cp.chain_id);
    cut := true;
  END IF;

  -- 1. The newest seals (not while the last one checked is missing: the check stays there until it is put right).
  last_seen := cp.chain_id;
  last_seen_hash := cp.chain_hash;
  IF NOT cut THEN
    prev_hash := cp.chain_hash;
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
      prev_hash := s.hash;
      last_seen := s.id;
      last_seen_hash := s.hash;
    END LOOP;
  END IF;

  -- 3. The head and the last seal, read together.
  IF EXISTS (SELECT 1 FROM audit.seals) AND (SELECT hash FROM audit.seals ORDER BY id DESC LIMIT 1) IS DISTINCT FROM (SELECT hash FROM audit.head) THEN
    RETURN NEXT 'the head does not match the last seal';
  END IF;

  -- The rolling slice of all seals, up to the end fixed when this cycle began.
  rehashed := cp.rehash_id;
  end_id := cp.rehash_end;
  IF rehashed = 0 OR end_id = 0 THEN
    SELECT coalesce(max(id), 0) INTO end_id FROM audit.seals;
    rehashed := 0;
  END IF;
  SELECT x.hash INTO prev_hash FROM audit.seals x WHERE x.id <= rehashed ORDER BY x.id DESC LIMIT 1;
  IF prev_hash IS NULL THEN prev_hash := repeat('0', 64); END IF;
  FOR s IN SELECT * FROM audit.seals WHERE id > rehashed AND id <= end_id ORDER BY id LIMIT old_limit LOOP
    IF s.prev_hash <> prev_hash OR s.hash <> audit.link(s.prev_hash, s.source, s.row_id, s.row_hash) THEN
      RETURN NEXT format('seal %s: the chain is broken', s.id);
    END IF;
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
    END IF;
    prev_hash := s.hash;
    rehashed := s.id;
  END LOOP;
  IF rehashed >= end_id OR NOT EXISTS (SELECT 1 FROM audit.seals WHERE id > rehashed AND id <= end_id) THEN
    rehashed := 0;
    end_id := 0;
  END IF;

  -- The rolling slice of each table's records behind the seal, up to the mark fixed when its cycle began.
  FOR sc IN SELECT c.source, c.last_xid, c.last_id, c.end_xid, c.end_id, m2.last_xid AS mark_xid, m2.last_id AS mark_id
              FROM audit.scan c JOIN audit.marks m2 ON m2.source = c.source ORDER BY c.source LOOP
    IF (sc.last_xid, sc.last_id) = ('0'::xid8, '00000000-0000-0000-0000-000000000000'::uuid) OR (sc.end_xid, sc.end_id) = ('0'::xid8, '00000000-0000-0000-0000-000000000000'::uuid) THEN
      sc.end_xid := sc.mark_xid;
      sc.end_id := sc.mark_id;
    END IF;
    scanned := 0;
    v_last_xid := NULL;
    FOR r IN EXECUTE format(
      'SELECT r.id, r.created_xid, EXISTS (SELECT 1 FROM audit.seals x WHERE x.source = %L AND x.row_id = r.id) AS sealed
         FROM %s r WHERE (r.created_xid, r.id) > ($1, $2) AND (r.created_xid, r.id) <= ($3, $4) ORDER BY r.created_xid, r.id LIMIT $5',
      sc.source, sc.source::regclass) USING sc.last_xid, sc.last_id, sc.end_xid, sc.end_id, scan_each
    LOOP
      IF NOT r.sealed THEN RETURN NEXT format('%s %s: behind the seal but never sealed', sc.source, r.id); END IF;
      scanned := scanned + 1;
      v_last_xid := r.created_xid;
      v_last_id := r.id;
    END LOOP;
    IF v_last_xid IS NULL OR scanned < scan_each THEN
      UPDATE audit.scan SET last_xid = '0'::xid8, last_id = '00000000-0000-0000-0000-000000000000', end_xid = '0'::xid8,
             end_id = '00000000-0000-0000-0000-000000000000' WHERE source = sc.source;
    ELSE
      UPDATE audit.scan SET last_xid = v_last_xid, last_id = v_last_id, end_xid = sc.end_xid, end_id = sc.end_id WHERE source = sc.source;
    END IF;
  END LOOP;

  UPDATE audit.checkpoint SET chain_id = last_seen, chain_hash = last_seen_hash, rehash_id = rehashed, rehash_end = end_id;
END;
$$;
