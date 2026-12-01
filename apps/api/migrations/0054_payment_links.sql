-- Payment links (R3 step 4; docs/adr/0006-organisations-and-payment-links.md, section 3).
--
-- An organisation fixes terms once and shares a link. Making the link, and each change of its terms, is the
-- organisation's acceptance of those terms: each version is kept, never changed, with the member who made it and when.
-- A buyer who opens the link reads its terms through one SECURITY DEFINER function, by its public code, that returns only
-- what a buyer is shown. Buying makes a deal from the link's current version, with the organisation as the seller.

CREATE TABLE app.payment_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- Ten characters a person can read aloud and type: no 0, 1, i, l or o.
  code text NOT NULL UNIQUE CHECK (code ~ '^[2-9a-hjkmnp-z]{10}$'),
  -- The current version of its terms.
  version integer NOT NULL CHECK (version >= 1),
  -- How many deals it may make, if limited, and how many it has made.
  max_deals integer CHECK (max_deals BETWEEN 1 AND 100000),
  deals_made integer NOT NULL DEFAULT 0 CHECK (deals_made >= 0),
  ends_at timestamptz,
  disabled_by text CHECK (length(disabled_by) BETWEEN 1 AND 100),
  disabled_at timestamptz,
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT payment_links_within_limit CHECK (max_deals IS NULL OR deals_made <= max_deals),
  CONSTRAINT payment_links_disabled_whole CHECK ((disabled_by IS NULL) = (disabled_at IS NULL))
);
CREATE INDEX payment_links_of ON app.payment_links (organisation_id, created_at);

-- Each version of a link's terms: the organisation's acceptance of them, by a member, at a time. Only ever added to.
CREATE TABLE app.payment_link_versions (
  link_id uuid NOT NULL REFERENCES app.payment_links (id),
  version integer NOT NULL CHECK (version >= 1),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  terms jsonb NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  made_by text NOT NULL CHECK (length(made_by) BETWEEN 1 AND 100),
  made_at timestamptz NOT NULL,
  PRIMARY KEY (link_id, version),
  CONSTRAINT payment_link_versions_of UNIQUE (link_id, version, organisation_id)
);
CREATE TRIGGER payment_link_versions_only_added BEFORE UPDATE OR DELETE ON app.payment_link_versions FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

-- A deal made from a link names the version it was made from, which belongs to the deal's own organisation.
ALTER TABLE app.deals ADD COLUMN payment_link_id uuid, ADD COLUMN payment_link_version integer;
ALTER TABLE app.deals ADD CONSTRAINT deals_from_link FOREIGN KEY (payment_link_id, payment_link_version, organisation_id)
  REFERENCES app.payment_link_versions (link_id, version, organisation_id);
ALTER TABLE app.deals ADD CONSTRAINT deals_from_link_whole
  CHECK ((payment_link_id IS NULL) = (payment_link_version IS NULL) AND (payment_link_id IS NULL OR organisation_id IS NOT NULL));
CREATE INDEX deals_payment_link ON app.deals (payment_link_id) WHERE payment_link_id IS NOT NULL;

-- A deal's parties, its organisation and the link it came from stay as they were made.
CREATE OR REPLACE FUNCTION app.deals_keep_parties() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organisation_id IS DISTINCT FROM OLD.organisation_id OR NEW.buyer_id <> OLD.buyer_id OR NEW.seller_id <> OLD.seller_id
     OR NEW.payment_link_id IS DISTINCT FROM OLD.payment_link_id OR NEW.payment_link_version IS DISTINCT FROM OLD.payment_link_version THEN
    RAISE EXCEPTION 'a deal''s parties never change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Row-level security, as for the organisation's other tables (0052): unset, nothing is visible.
ALTER TABLE app.payment_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.payment_links
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);
ALTER TABLE app.payment_link_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.payment_link_versions
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);

GRANT SELECT, INSERT ON app.payment_links, app.payment_link_versions TO escrow_app;
GRANT UPDATE (version, deals_made, disabled_by, disabled_at, updated_at) ON app.payment_links TO escrow_app;

-- Before a tenant is known: what a buyer is shown of a link, by its public code. Not its organisation's id, not who made
-- it, not how many deals it made.
CREATE FUNCTION app.payment_link_public(p_code text, p_mode text)
RETURNS TABLE (organisation_name text, version integer, terms jsonb, fingerprint text, ends_at timestamptz, disabled boolean, sold_out boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.name, l.version, v.terms, v.fingerprint, l.ends_at, l.disabled_at IS NOT NULL, l.max_deals IS NOT NULL AND l.deals_made >= l.max_deals
    FROM app.payment_links l
    JOIN app.organisations o ON o.id = l.organisation_id
    JOIN app.payment_link_versions v ON v.link_id = l.id AND v.version = l.version
   WHERE l.code = p_code AND l.mode = p_mode
$$;

-- Before a tenant is known: which organisation a link is for, so buying can act for it; nothing else.
CREATE FUNCTION app.organisation_of_payment_link(p_code text, p_mode text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.organisation_id FROM app.payment_links l WHERE l.code = p_code AND l.mode = p_mode
$$;

REVOKE EXECUTE ON FUNCTION app.payment_link_public(text, text), app.organisation_of_payment_link(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.payment_link_public(text, text), app.organisation_of_payment_link(text, text) TO escrow_app;
