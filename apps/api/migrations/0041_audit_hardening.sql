-- Fixes from the review of #89 (docs/money-review.md, forty-fourth review).
--
-- 1. A record's hash never depends on who computes it: the time zone, date and number formats are fixed inside the
--    functions, so a session's settings (anyone's, the application's too) cannot make a record look changed.
-- 2. A record is hashed over the columns its table had when it was sealed (its layout), so a later migration that adds a
--    column to a sealed table does not break the seals before it. Changing a sealed table's columns needs a new layout
--    here; the check reports a table whose columns differ from its newest layout.
-- 3. The database, not the application, says which transaction wrote a record, so none can be kept out of the chain.
-- 4. The records refuse being changed or deleted in the database itself, as the ledger does; edits by the owner with the
--    guards switched off still show when the chain is checked.
-- 5. Sealing does one query per table and writes its mark and the head once, not once per record, and nothing at all
--    when there is nothing to seal. `audit.pending()` says how many committed records wait, for an alarm when sealing
--    is held back.

-- 2. Layouts: the columns hashed, per table and version.
CREATE TABLE audit.layouts (
  source text NOT NULL REFERENCES audit.sources (name),
  version integer NOT NULL CHECK (version >= 1),
  columns text[] NOT NULL CHECK (cardinality(columns) >= 1),
  PRIMARY KEY (source, version)
);
INSERT INTO audit.layouts (source, version, columns)
SELECT s.name, 1, array_agg(c.column_name::text ORDER BY c.ordinal_position)
  FROM audit.sources s
  JOIN information_schema.columns c ON c.table_schema = split_part(s.name, '.', 1) AND c.table_name = split_part(s.name, '.', 2)
 GROUP BY s.name;
ALTER TABLE audit.seals ADD COLUMN layout integer NOT NULL DEFAULT 1;
GRANT SELECT ON audit.layouts TO escrow_app;

-- 3. The writing transaction, set by the database.
CREATE FUNCTION audit.stamp_xid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_xid := pg_current_xact_id();
  RETURN NEW;
END;
$$;

-- 4. Records only added.
CREATE FUNCTION audit.records_only_added() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are only added', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOR t IN SELECT name FROM audit.sources LOOP
    EXECUTE format('CREATE TRIGGER audit_stamp_xid BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION audit.stamp_xid()', t::regclass);
    EXECUTE format('CREATE TRIGGER audit_only_added BEFORE UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION audit.records_only_added()', t::regclass);
    EXECUTE format('CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION audit.records_only_added()', t::regclass);
  END LOOP;
END;
$$;

-- 1 and 2. The hash of a record's content under a layout, in one fixed form whatever the session's settings.
DROP FUNCTION audit.row_hash(text, uuid);
CREATE FUNCTION audit.row_hash(p_source text, p_row_id uuid, p_layout integer) RETURNS text LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  cols text[];
  found text;
BEGIN
  SELECT columns INTO cols FROM audit.layouts WHERE source = p_source AND version = p_layout;
  EXECUTE format(
    'SELECT encode(sha256(convert_to((SELECT coalesce(jsonb_object_agg(e.key, e.value), %L::jsonb) FROM jsonb_each(to_jsonb(r)) e WHERE e.key = ANY($2))::text, %L)), %L)
       FROM %s r WHERE r.id = $1',
    '{}', 'UTF8', 'hex', p_source::regclass) INTO found USING p_row_id, cols;
  RETURN found;
END;
$$;

-- 5. Sealing, one query per table.
CREATE OR REPLACE FUNCTION audit.seal(p_limit integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
  prev text;
  total bigint;
  done integer := 0;
  src record;
  r record;
  v_last_xid xid8;
  v_last_id uuid;
  h text;
BEGIN
  SELECT hash, seals INTO prev, total FROM audit.head FOR UPDATE;
  FOR src IN
    SELECT s.name, m.last_xid, m.last_id, l.version, l.columns
      FROM audit.sources s JOIN audit.marks m ON m.source = s.name
      JOIN LATERAL (SELECT version, columns FROM audit.layouts WHERE source = s.name ORDER BY version DESC LIMIT 1) l ON true
     ORDER BY s.position
  LOOP
    EXIT WHEN done >= p_limit;
    v_last_xid := NULL;
    FOR r IN EXECUTE format(
      'SELECT r.id, r.created_xid,
              encode(sha256(convert_to((SELECT coalesce(jsonb_object_agg(e.key, e.value), %L::jsonb) FROM jsonb_each(to_jsonb(r)) e WHERE e.key = ANY($5))::text, %L)), %L) AS row_hash
         FROM %s r WHERE r.created_xid < $1 AND (r.created_xid, r.id) > ($2, $3) ORDER BY r.created_xid, r.id LIMIT $4',
      '{}', 'UTF8', 'hex', src.name::regclass) USING horizon, src.last_xid, src.last_id, p_limit - done, src.columns
    LOOP
      h := audit.link(prev, src.name, r.id, r.row_hash);
      INSERT INTO audit.seals (source, row_id, row_xid, row_hash, prev_hash, hash, layout) VALUES (src.name, r.id, r.created_xid, r.row_hash, prev, h, src.version);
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
  IF done > 0 THEN
    UPDATE audit.head SET hash = prev, seals = total;
  END IF;
  RETURN done;
END;
$$;

-- How many committed records wait to be sealed (an alarm when this stays above zero: sealing is held back).
CREATE FUNCTION audit.pending() RETURNS bigint LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
  m record;
  n bigint;
  total bigint := 0;
BEGIN
  FOR m IN SELECT source, last_xid, last_id FROM audit.marks LOOP
    EXECUTE format('SELECT count(*) FROM %s r WHERE (r.created_xid, r.id) > ($1, $2)', m.source::regclass) INTO n USING m.last_xid, m.last_id;
    total := total + n;
  END LOOP;
  RETURN total;
END;
$$;

CREATE OR REPLACE FUNCTION audit.verify() RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC' SET DateStyle = 'ISO, MDY' SET IntervalStyle = 'postgres' SET extra_float_digits = '1' SET bytea_output = 'hex' AS $$
DECLARE
  prev text := repeat('0', 64);
  s record;
  now_hash text;
  src record;
  missing bigint;
  actual text[];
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
    -- A sealed table whose columns changed without a new layout: new records would be hashed without the new columns.
    SELECT array_agg(c.column_name::text ORDER BY c.ordinal_position) INTO actual
      FROM information_schema.columns c
     WHERE c.table_schema = split_part(src.source, '.', 1) AND c.table_name = split_part(src.source, '.', 2);
    IF actual IS DISTINCT FROM (SELECT columns FROM audit.layouts WHERE source = src.source ORDER BY version DESC LIMIT 1) THEN
      RETURN NEXT format('%s: its columns differ from its newest layout; add a layout in a migration', src.source);
    END IF;
  END LOOP;
END;
$$;

GRANT EXECUTE ON FUNCTION audit.pending() TO escrow_app;
REVOKE EXECUTE ON FUNCTION audit.pending() FROM PUBLIC;
