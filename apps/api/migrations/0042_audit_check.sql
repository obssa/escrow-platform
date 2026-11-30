-- Fixes from the review of #90 (docs/money-review.md, forty-fifth review).
--
-- 1. The log is checked a little at a time, every round: the seals added since the last look (their chain and their
--    records), and a rolling slice of older seals re-hashed against their records. Nothing reads the whole log at once,
--    so the check costs the same whatever the log's size. `audit.verify()` still reads all of it, for a person or a test.
-- 2. A sealed table whose columns (names and types) differ from its newest layout is not sealed until a layout is
--    added: its records wait, and the alarm says so. Before, they were sealed under the old layout and stayed half
--    protected for good.
-- 3. Records stamped with a transaction id the server has not reached are reported, never left waiting unseen.
-- 4. Sealing shares its limit across the tables, writes nothing when there is nothing to seal, and the trigger
--    functions name the catalogue's own functions.

ALTER TABLE audit.layouts ADD COLUMN types text[];
UPDATE audit.layouts l SET types = (
  SELECT array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY array_position(l.columns, a.attname::text))
    FROM pg_attribute a WHERE a.attrelid = l.source::regclass AND a.attname::text = ANY (l.columns) AND NOT a.attisdropped
);
ALTER TABLE audit.layouts ALTER COLUMN types SET NOT NULL;

-- The columns and their types a table has now, in order.
CREATE FUNCTION audit.columns_now(p_source text) RETURNS TABLE (columns text[], types text[]) LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT array_agg(a.attname::text ORDER BY a.attnum), array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum)
    FROM pg_attribute a WHERE a.attrelid = p_source::regclass AND a.attnum > 0 AND NOT a.attisdropped;
$$;

CREATE OR REPLACE FUNCTION audit.stamp_xid() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.created_xid := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION audit.records_only_added() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% records are only added', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

-- The tables ready to be sealed: their newest layout matches their columns.
CREATE FUNCTION audit.ready() RETURNS TABLE (name text, pos integer, last_xid xid8, last_id uuid, version integer, columns text[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.name, s.position, m.last_xid, m.last_id, l.version, l.columns
    FROM audit.sources s
    JOIN audit.marks m ON m.source = s.name
    JOIN LATERAL (SELECT version, columns, types FROM audit.layouts WHERE source = s.name ORDER BY version DESC LIMIT 1) l ON true
    JOIN LATERAL audit.columns_now(s.name) c ON true
   WHERE c.columns = l.columns AND c.types = l.types
   ORDER BY s.position;
$$;

CREATE OR REPLACE FUNCTION audit.seal(p_limit integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
  tables integer;
  share integer;
  prev text;
  total bigint;
  done integer := 0;
  src record;
  r record;
  v_last_xid xid8;
  v_last_id uuid;
  h text;
  any_work boolean := false;
  has_work boolean;
  pass integer;
BEGIN
  -- Nothing to seal: nothing is written, not even a lock.
  FOR src IN SELECT * FROM audit.ready() LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s r WHERE r.created_xid < $1 AND (r.created_xid, r.id) > ($2, $3))', src.name::regclass)
      INTO has_work USING horizon, src.last_xid, src.last_id;
    IF has_work THEN any_work := true; EXIT; END IF;
  END LOOP;
  IF NOT any_work THEN RETURN 0; END IF;

  SELECT hash, seals INTO prev, total FROM audit.head FOR UPDATE;
  SELECT count(*) INTO tables FROM audit.sources;
  -- A fair share for each table first, then whatever is left, so a backlog in one never holds the others back.
  share := greatest(1, ceil(p_limit::numeric / tables)::integer);
  FOR pass IN 1..2 LOOP
    FOR src IN SELECT * FROM audit.ready() LOOP
      EXIT WHEN done >= p_limit;
      v_last_xid := NULL;
      FOR r IN EXECUTE format(
        'SELECT r.id, r.created_xid,
                encode(sha256(convert_to((SELECT coalesce(jsonb_object_agg(e.key, e.value), %L::jsonb) FROM jsonb_each(to_jsonb(r)) e WHERE e.key = ANY($5))::text, %L)), %L) AS row_hash
           FROM %s r WHERE r.created_xid < $1 AND (r.created_xid, r.id) > ($2, $3) ORDER BY r.created_xid, r.id LIMIT $4',
        '{}', 'UTF8', 'hex', src.name::regclass)
        USING horizon, src.last_xid, src.last_id, CASE WHEN pass = 1 THEN least(share, p_limit - done) ELSE p_limit - done END, src.columns
      LOOP
        h := audit.link(prev, src.name, r.id, r.row_hash);
        INSERT INTO audit.seals (source, row_id, row_xid, row_hash, prev_hash, hash, layout)
        VALUES (src.name, r.id, r.created_xid, r.row_hash, prev, h, src.version);
        prev := h;
        total := total + 1;
        done := done + 1;
        v_last_xid := r.created_xid;
        v_last_id := r.id;
      END LOOP;
      IF v_last_xid IS NOT NULL THEN
        UPDATE audit.marks SET last_xid = v_last_xid, last_id = v_last_id WHERE source = src.name;
      END IF;
    END LOOP;
  END LOOP;
  IF done > 0 THEN
    UPDATE audit.head SET hash = prev, seals = total;
  END IF;
  RETURN done;
END;
$$;

-- What waits: how many records past the mark, the oldest of them (to tell a record waiting long from new ones arriving),
-- how many are stamped beyond any transaction the server has reached, and which tables are not sealed for a layout.
DROP FUNCTION audit.pending();
CREATE FUNCTION audit.pending() RETURNS TABLE (waiting bigint, oldest text, impossible bigint, unready text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ceiling xid8 := pg_snapshot_xmax(pg_current_snapshot());
  m record;
  n bigint;
  o text;
  f bigint;
BEGIN
  waiting := 0;
  impossible := 0;
  oldest := NULL;
  FOR m IN SELECT source, last_xid, last_id FROM audit.marks ORDER BY source LOOP
    EXECUTE format(
      'SELECT count(*), min(r.created_xid::text || %L || r.id::text) FILTER (WHERE r.created_xid < $3), count(*) FILTER (WHERE r.created_xid >= $3)
         FROM %s r WHERE (r.created_xid, r.id) > ($1, $2)', ':', m.source::regclass)
      INTO n, o, f USING m.last_xid, m.last_id, ceiling;
    waiting := waiting + n;
    impossible := impossible + f;
    IF o IS NOT NULL AND (oldest IS NULL OR o < oldest) THEN oldest := m.source || ':' || o; END IF;
  END LOOP;
  SELECT array_agg(s.name ORDER BY s.position) INTO unready FROM audit.sources s WHERE s.name NOT IN (SELECT name FROM audit.ready());
  RETURN NEXT;
END;
$$;

-- The check, a little at a time: where it has reached in the chain, and where its rolling re-hash of older seals is.
CREATE TABLE audit.checkpoint (
  only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  chain_id bigint NOT NULL DEFAULT 0,
  chain_hash text NOT NULL DEFAULT repeat('0', 64),
  rehash_id bigint NOT NULL DEFAULT 0
);
INSERT INTO audit.checkpoint DEFAULT VALUES;

-- Checks up to p_new seals added since the last look (chain and record), and re-hashes up to p_old older seals in turn,
-- returning every problem found. The chain checkpoint never moves past a problem, so it is reported again each time.
-- Records added behind the seal with the guards switched off are found by the full check, `audit.verify()`.
CREATE FUNCTION audit.check(p_new integer, p_old integer) RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  cp record;
  prev text;
  s record;
  now_hash text;
  broken boolean := false;
  last_ok bigint;
  last_ok_hash text;
  rehashed bigint;
BEGIN
  SELECT * INTO cp FROM audit.checkpoint FOR UPDATE;
  prev := cp.chain_hash;
  last_ok := cp.chain_id;
  last_ok_hash := cp.chain_hash;
  FOR s IN SELECT * FROM audit.seals WHERE id > cp.chain_id ORDER BY id LIMIT p_new LOOP
    IF s.prev_hash <> prev OR s.hash <> audit.link(prev, s.source, s.row_id, s.row_hash) THEN
      RETURN NEXT format('seal %s: the chain is broken', s.id);
      broken := true;
    END IF;
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
      broken := true;
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
      broken := true;
    END IF;
    EXIT WHEN broken;
    prev := s.hash;
    last_ok := s.id;
    last_ok_hash := s.hash;
  END LOOP;
  rehashed := cp.rehash_id;
  FOR s IN SELECT * FROM audit.seals WHERE id > cp.rehash_id AND id <= last_ok ORDER BY id LIMIT p_old LOOP
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
    END IF;
    rehashed := s.id;
  END LOOP;
  -- Round again once the older seals have all been looked at.
  IF rehashed = cp.rehash_id OR rehashed >= last_ok THEN rehashed := 0; END IF;
  UPDATE audit.checkpoint SET chain_id = last_ok, chain_hash = last_ok_hash, rehash_id = rehashed;
END;
$$;

-- The full check, also comparing types now.
CREATE OR REPLACE FUNCTION audit.verify() RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  prev text := repeat('0', 64);
  s record;
  now_hash text;
  src record;
  missing bigint;
BEGIN
  FOR s IN SELECT * FROM audit.seals ORDER BY id LOOP
    IF s.prev_hash <> prev OR s.hash <> audit.link(prev, s.source, s.row_id, s.row_hash) THEN
      RETURN NEXT format('seal %s: the chain is broken', s.id);
    END IF;
    now_hash := audit.row_hash(s.source, s.row_id, s.layout);
    IF now_hash IS NULL THEN
      RETURN NEXT format('seal %s: %s %s is gone', s.id, s.source, s.row_id);
    ELSIF now_hash <> s.row_hash THEN
      RETURN NEXT format('seal %s: %s %s was changed', s.id, s.source, s.row_id);
    END IF;
    prev := s.hash;
  END LOOP;
  IF prev <> (SELECT hash FROM audit.head) THEN
    RETURN NEXT 'the head does not match the last seal';
  END IF;
  FOR src IN SELECT m.source, m.last_xid, m.last_id FROM audit.marks m LOOP
    EXECUTE format(
      'SELECT count(*) FROM %s r WHERE (r.created_xid, r.id) <= ($1, $2) AND NOT EXISTS (SELECT 1 FROM audit.seals x WHERE x.source = %L AND x.row_id = r.id)',
      src.source::regclass, src.source) INTO missing USING src.last_xid, src.last_id;
    IF missing > 0 THEN
      RETURN NEXT format('%s: %s records behind the seal were never sealed', src.source, missing);
    END IF;
    IF src.source NOT IN (SELECT name FROM audit.ready()) THEN
      RETURN NEXT format('%s: its columns or their types differ from its newest layout; add a layout in a migration', src.source);
    END IF;
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION audit.pending(), audit.check(integer, integer) TO escrow_app;
REVOKE EXECUTE ON FUNCTION audit.pending(), audit.check(integer, integer) FROM PUBLIC;
