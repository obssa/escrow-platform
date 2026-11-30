-- The hash-chained audit log (docs/02, section 3; docs/04, threat 7: an insider; docs/03, section 9). The records that
-- say who did what (deal, payout, refund, dispute, staff, sign-in and switch events, decisions, handled work) are rows
-- only added. Sealing makes any later change, deletion or insertion visible: each record, once committed, is linked
-- into one chain of hashes, in the order it committed, and a check recomputes the chain against the records as they
-- are stored now.
--
-- Records are sealed by the worker shortly after they commit, not as they are written: a chain written as each record
-- is added would make every transaction that records anything wait for the one before it. A record is sealed only once
-- no transaction older than it can still be running, so none is ever passed over.
--
-- What this cannot do alone: the database's owner could rewrite the records and the whole chain together. The chain's
-- newest hash is therefore reported by the worker after every sealing, so a copy kept outside the database shows it.

CREATE SCHEMA audit;

-- The records sealed, in a fixed order. Each gets the transaction that wrote it, so sealing can wait for it to commit.
CREATE TABLE audit.sources (name text PRIMARY KEY, position integer NOT NULL UNIQUE);
INSERT INTO audit.sources (name, position) VALUES
  ('app.deal_events', 1), ('app.decisions', 2), ('app.payout_events', 3), ('app.refund_events', 4), ('app.dispute_events', 5),
  ('app.switch_events', 6), ('app.work_handled', 7), ('app.auth_events', 8), ('app.staff_events', 9);

ALTER TABLE app.deal_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.decisions ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.payout_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.refund_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.dispute_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.switch_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.work_handled ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.auth_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
ALTER TABLE app.staff_events ADD COLUMN created_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
CREATE INDEX deal_events_sealing ON app.deal_events (created_xid, id);
CREATE INDEX decisions_sealing ON app.decisions (created_xid, id);
CREATE INDEX payout_events_sealing ON app.payout_events (created_xid, id);
CREATE INDEX refund_events_sealing ON app.refund_events (created_xid, id);
CREATE INDEX dispute_events_sealing ON app.dispute_events (created_xid, id);
CREATE INDEX switch_events_sealing ON app.switch_events (created_xid, id);
CREATE INDEX work_handled_sealing ON app.work_handled (created_xid, id);
CREATE INDEX auth_events_sealing ON app.auth_events (created_xid, id);
CREATE INDEX staff_events_sealing ON app.staff_events (created_xid, id);

-- The chain: one seal per record, each hash over the one before it, the record's place and its content's hash.
CREATE TABLE audit.seals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL REFERENCES audit.sources (name),
  row_id uuid NOT NULL,
  row_xid xid8 NOT NULL,
  row_hash text NOT NULL CHECK (row_hash ~ '^[0-9a-f]{64}$'),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  sealed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT seals_once UNIQUE (source, row_id)
);

-- Where sealing has reached in each source, and the chain's newest hash. Changed only by the sealing function.
CREATE TABLE audit.marks (
  source text PRIMARY KEY REFERENCES audit.sources (name),
  last_xid xid8 NOT NULL DEFAULT '0'::xid8,
  last_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
);
INSERT INTO audit.marks (source) SELECT name FROM audit.sources;
CREATE TABLE audit.head (only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one), hash text NOT NULL, seals bigint NOT NULL);
INSERT INTO audit.head (hash, seals) VALUES (repeat('0', 64), 0);

CREATE FUNCTION audit.refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit seals are only added' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
CREATE TRIGGER seals_only_added BEFORE UPDATE OR DELETE ON audit.seals FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER seals_no_truncate BEFORE TRUNCATE ON audit.seals FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- A record's content as stored now, in one fixed form (jsonb's own text: keys in a fixed order), as a hash.
CREATE FUNCTION audit.row_hash(p_source text, p_row_id uuid) RETURNS text LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  found text;
BEGIN
  EXECUTE format('SELECT encode(sha256(convert_to(to_jsonb(r)::text, %L)), %L) FROM %s r WHERE r.id = $1', 'UTF8', 'hex', p_source::regclass)
    INTO found USING p_row_id;
  RETURN found;
END;
$$;

CREATE FUNCTION audit.link(p_prev text, p_source text, p_row_id uuid, p_row_hash text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(p_prev || '|' || p_source || '|' || p_row_id::text || '|' || p_row_hash, 'UTF8')), 'hex');
$$;

-- Seals up to p_limit committed records, oldest first, and returns how many. One sealing at a time.
CREATE FUNCTION audit.seal(p_limit integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
  prev text;
  total bigint;
  done integer := 0;
  src record;
  r record;
  rh text;
  h text;
BEGIN
  SELECT hash, seals INTO prev, total FROM audit.head FOR UPDATE;
  FOR src IN SELECT s.name, m.last_xid, m.last_id FROM audit.sources s JOIN audit.marks m ON m.source = s.name ORDER BY s.position LOOP
    EXIT WHEN done >= p_limit;
    FOR r IN EXECUTE format(
      'SELECT id, created_xid FROM %s WHERE created_xid < $1 AND (created_xid, id) > ($2, $3) ORDER BY created_xid, id LIMIT $4',
      src.name::regclass) USING horizon, src.last_xid, src.last_id, p_limit - done LOOP
      rh := audit.row_hash(src.name, r.id);
      h := audit.link(prev, src.name, r.id, rh);
      INSERT INTO audit.seals (source, row_id, row_xid, row_hash, prev_hash, hash) VALUES (src.name, r.id, r.created_xid, rh, prev, h);
      UPDATE audit.marks SET last_xid = r.created_xid, last_id = r.id WHERE source = src.name;
      prev := h;
      total := total + 1;
      done := done + 1;
    END LOOP;
  END LOOP;
  UPDATE audit.head SET hash = prev, seals = total;
  RETURN done;
END;
$$;

-- Every problem found: a seal whose chain or record no longer matches, a record gone, or a record behind the mark that
-- was never sealed (added later with an old transaction id). Empty when the log is whole.
CREATE FUNCTION audit.verify() RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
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
    now_hash := audit.row_hash(s.source, s.row_id);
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
  END LOOP;
END;
$$;

GRANT USAGE ON SCHEMA audit TO escrow_app;
GRANT SELECT ON audit.seals, audit.head TO escrow_app;
GRANT EXECUTE ON FUNCTION audit.seal(integer), audit.verify() TO escrow_app;
REVOKE EXECUTE ON FUNCTION audit.seal(integer), audit.verify() FROM PUBLIC;
