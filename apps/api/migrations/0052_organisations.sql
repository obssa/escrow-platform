-- Organisations, their members and invitations (R3 step 2; docs/adr/0006-organisations-and-payment-links.md).
--
-- Every table here carries an organisation and is isolated by row-level security on app.tenant, which a transaction
-- acting for an organisation sets (SET LOCAL, through set_config). Unset, nothing is visible: these fail closed. '*' is
-- every organisation, set on purpose by system work. The few things needed before a tenant is known (the organisations
-- a person belongs to, an invitation found by its hash) go through SECURITY DEFINER functions that return only those.

CREATE FUNCTION app.tenant() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant', true), '') $$;

CREATE TABLE app.organisations (
  id uuid PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name = btrim(name)),
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL
);

-- A member is a party id, as deals keep them (an account's UUID; a name in test mode). Removed members keep their row.
CREATE TABLE app.organisation_members (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  member_id text NOT NULL CHECK (length(member_id) BETWEEN 1 AND 100),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'finance', 'developer', 'viewer')),
  added_by text NOT NULL CHECK (length(added_by) BETWEEN 1 AND 100),
  added_at timestamptz NOT NULL,
  removed_at timestamptz
);
CREATE UNIQUE INDEX organisation_members_once ON app.organisation_members (organisation_id, member_id) WHERE removed_at IS NULL;
CREATE INDEX organisation_members_of ON app.organisation_members (member_id) WHERE removed_at IS NULL;

CREATE TABLE app.organisation_invites (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'finance', 'developer', 'viewer')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  made_by text NOT NULL CHECK (length(made_by) BETWEEN 1 AND 100),
  made_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_by text CHECK (length(used_by) BETWEEN 1 AND 100),
  used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT organisation_invites_used_whole CHECK ((used_by IS NULL) = (used_at IS NULL))
);

-- What happened, in order, never changed: who made it, who joined, whose role changed, who left.
CREATE TABLE app.organisation_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  event text NOT NULL CHECK (event IN ('created', 'invited', 'invite_revoked', 'joined', 'role_changed', 'removed')),
  by_id text NOT NULL CHECK (length(by_id) BETWEEN 1 AND 100),
  member_id text CHECK (length(member_id) BETWEEN 1 AND 100),
  role text CHECK (role IN ('owner', 'admin', 'finance', 'developer', 'viewer')),
  at timestamptz NOT NULL
);
CREATE TRIGGER organisation_events_only_added BEFORE UPDATE OR DELETE ON app.organisation_events FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

-- Row-level security: a transaction sees an organisation's rows only when it acts for that organisation, or for all.
ALTER TABLE app.organisations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.organisations USING (app.tenant() = '*' OR app.tenant() = id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = id::text);
ALTER TABLE app.organisation_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.organisation_members
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
ALTER TABLE app.organisation_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.organisation_invites
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
ALTER TABLE app.organisation_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.organisation_events
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);

GRANT SELECT, INSERT ON app.organisations, app.organisation_members, app.organisation_invites, app.organisation_events TO escrow_app;
GRANT UPDATE (role, removed_at) ON app.organisation_members TO escrow_app;
GRANT UPDATE (used_by, used_at, revoked_at) ON app.organisation_invites TO escrow_app;

-- Before a tenant is known: the organisations a person belongs to, with their role, in one mode.
CREATE FUNCTION app.organisations_of(p_member text, p_mode text) RETURNS TABLE (id uuid, name text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.id, o.name, m.role FROM app.organisation_members m JOIN app.organisations o ON o.id = m.organisation_id
   WHERE m.member_id = p_member AND m.removed_at IS NULL AND o.mode = p_mode ORDER BY o.name, o.id
$$;

-- Before a tenant is known: which organisation an invitation is for, found by its hash; nothing else.
CREATE FUNCTION app.organisation_of_invite(p_token_hash text, p_mode text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.organisation_id FROM app.organisation_invites i JOIN app.organisations o ON o.id = i.organisation_id
   WHERE i.token_hash = p_token_hash AND o.mode = p_mode
$$;

REVOKE EXECUTE ON FUNCTION app.organisations_of(text, text), app.organisation_of_invite(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organisations_of(text, text), app.organisation_of_invite(text, text) TO escrow_app;
