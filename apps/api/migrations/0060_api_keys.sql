-- An organisation's API keys (R4 step 2; docs/adr/0007-developer-platform.md, section 1). A key is the organisation's,
-- made by one of its members, with scopes; it acts as its maker may, for its organisation only. Only the key's SHA-256
-- is kept (the key is 32 random bytes, so a fast hash is enough), with its last four characters to tell keys apart.
-- A revoked key stays, as a record, and is never brought back.

CREATE TABLE app.api_keys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  last_four text NOT NULL CHECK (last_four ~ '^[A-Za-z0-9_-]{4}$'),
  scopes text[] NOT NULL CHECK (
    cardinality(scopes) BETWEEN 1 AND 6
    AND scopes <@ ARRAY['deals.read', 'deals.write', 'links.read', 'links.write', 'statements.read', 'webhooks.manage']::text[]
  ),
  made_by text NOT NULL CHECK (length(made_by) BETWEEN 1 AND 100),
  made_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_by text CHECK (length(revoked_by) BETWEEN 1 AND 100),
  revoked_at timestamptz,
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL))
);
CREATE INDEX api_keys_organisation ON app.api_keys (organisation_id, made_at DESC);

-- Only its use and its revoking change a key, and a revoked key stays revoked.
CREATE FUNCTION app.api_keys_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by) THEN
    RAISE EXCEPTION 'a revoked API key stays revoked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER api_keys_keep BEFORE UPDATE ON app.api_keys FOR EACH ROW EXECUTE FUNCTION app.api_keys_keep();

ALTER TABLE app.api_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.api_keys
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
GRANT SELECT, INSERT ON app.api_keys TO escrow_app;
GRANT UPDATE (revoked_by, revoked_at) ON app.api_keys TO escrow_app;

-- Before a tenant is known: the key a request carries, found by its hash, if it is not revoked; nothing else.
CREATE FUNCTION app.api_key_for(p_key_hash text, p_mode text) RETURNS TABLE (id uuid, organisation_id uuid, made_by text, scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.id, k.organisation_id, k.made_by, k.scopes FROM app.api_keys k
   WHERE k.key_hash = p_key_hash AND k.mode = p_mode AND k.revoked_at IS NULL
$$;

-- When a key was last used, at most once a minute so every request is not a write.
CREATE FUNCTION app.api_key_used(p_id uuid, p_at timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE app.api_keys SET last_used_at = p_at WHERE id = p_id AND (last_used_at IS NULL OR last_used_at < p_at - interval '1 minute')
$$;

REVOKE EXECUTE ON FUNCTION app.api_key_for(text, text), app.api_key_used(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.api_key_for(text, text), app.api_key_used(uuid, timestamptz) TO escrow_app;

-- The organisation's record says when a key was made or revoked, and which.
ALTER TABLE app.organisation_events DROP CONSTRAINT organisation_events_event_check;
ALTER TABLE app.organisation_events ADD CONSTRAINT organisation_events_event_check
  CHECK (event IN ('created', 'invited', 'invite_revoked', 'joined', 'role_changed', 'removed', 'key_made', 'key_revoked'));
ALTER TABLE app.organisation_events ADD COLUMN key_id uuid REFERENCES app.api_keys (id);
