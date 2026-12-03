-- Fixes from the sixty-fifth review (#141 to #143, API keys).
--
-- What a key does is the key's, not its maker's own: every row such a request writes in the records that say who
-- acted names the key too. The service sets `app.api_key` for the transaction once it has checked the key is still
-- valid (as it sets `app.tenant`); these columns take it from there, so no write can leave it out.

CREATE FUNCTION app.acting_key() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.api_key', true), '')::uuid
$$;

ALTER TABLE app.deal_events ADD COLUMN api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id);
ALTER TABLE app.agreement_evidence ADD COLUMN api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id);
ALTER TABLE app.payment_links ADD COLUMN api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id);
ALTER TABLE app.payment_link_versions ADD COLUMN api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id);
ALTER TABLE app.organisation_exports ADD COLUMN api_key_id uuid DEFAULT app.acting_key() REFERENCES app.api_keys (id);

-- An export's idempotency key is the key's own, apart from its maker's and the maker's other keys.
ALTER TABLE app.organisation_exports DROP CONSTRAINT organisation_exports_once;
CREATE UNIQUE INDEX organisation_exports_once ON app.organisation_exports (organisation_id, member_id, api_key_id, idempotency_key) NULLS NOT DISTINCT;

-- The time a key was last used is the service's, within a few minutes of the database's: no session can push it far
-- into the future and stop it being noted again.
CREATE OR REPLACE FUNCTION app.api_key_used(p_id uuid, p_at timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE app.api_keys SET last_used_at = least(p_at, now() + interval '5 minutes')
   WHERE id = p_id AND (last_used_at IS NULL OR last_used_at < least(p_at, now() + interval '5 minutes') - interval '1 minute')
$$;

-- A sealed table whose columns change needs a new layout (0041): the seals before keep the columns they were made with.
INSERT INTO audit.layouts (source, version, columns)
SELECT s.name, (SELECT max(l.version) + 1 FROM audit.layouts l WHERE l.source = s.name),
       array_agg(c.column_name::text ORDER BY c.ordinal_position)
  FROM audit.sources s
  JOIN information_schema.columns c ON c.table_schema = split_part(s.name, '.', 1) AND c.table_name = split_part(s.name, '.', 2)
 WHERE s.name IN ('app.deal_events', 'app.agreement_evidence', 'app.payment_links', 'app.payment_link_versions', 'app.organisation_exports')
 GROUP BY s.name;
