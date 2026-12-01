-- An organisation as the seller in a deal (R3 step 3; docs/adr/0006-organisations-and-payment-links.md, sections 1-2).
--
-- A deal may belong to an organisation, which is then its seller. Row-level security on deals: a transaction acting for
-- an organisation sees only that organisation's deals; with no organisation set (a person's own requests, where being a
-- party already decides what is seen) or '*' (system work), every deal. So a person who buys from an organisation still
-- sees their deal. Totals that must count every deal (the limits) come from one SECURITY DEFINER function that returns
-- only a sum, so acting for an organisation never makes a limit count too little.

ALTER TABLE app.deals ADD COLUMN organisation_id uuid REFERENCES app.organisations (id);
ALTER TABLE app.deals ADD CONSTRAINT deals_organisation_sells CHECK (organisation_id IS NULL OR seller_id = organisation_id::text);
CREATE INDEX deals_organisation ON app.deals (organisation_id, created_at) WHERE organisation_id IS NOT NULL;

-- Who the parties are, and whose deal it is, never change.
CREATE FUNCTION app.deals_keep_parties() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organisation_id IS DISTINCT FROM OLD.organisation_id OR NEW.buyer_id <> OLD.buyer_id OR NEW.seller_id <> OLD.seller_id THEN
    RAISE EXCEPTION 'a deal''s parties never change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deals_keep_parties BEFORE UPDATE ON app.deals FOR EACH ROW EXECUTE FUNCTION app.deals_keep_parties();

ALTER TABLE app.deals ENABLE ROW LEVEL SECURITY;
CREATE POLICY seen ON app.deals FOR SELECT USING (app.tenant() IS NULL OR app.tenant() = '*' OR app.tenant() = organisation_id::text);
-- A deal is made for an organisation only by a transaction acting for it, and a person's own transaction makes only their own.
CREATE POLICY made ON app.deals FOR INSERT
  WITH CHECK ((app.tenant() IS NULL AND organisation_id IS NULL) OR app.tenant() = '*' OR app.tenant() = organisation_id::text);
CREATE POLICY changed ON app.deals FOR UPDATE
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR app.tenant() = organisation_id::text)
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR app.tenant() = organisation_id::text);

-- Evidence of acceptance names the person, and the organisation they accepted for.
ALTER TABLE app.agreement_evidence ADD COLUMN organisation_id uuid REFERENCES app.organisations (id);

-- The money held by deals whose terms were set since a time, for one party or (null) the whole platform: what limits
-- count. Every deal, whatever the transaction acts for; only the sum leaves.
CREATE FUNCTION app.held_since(p_mode text, p_since timestamptz, p_party text, p_except uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(sum((t.quote -> 'buyerPays' ->> 'amount')::bigint), 0)::bigint
    FROM app.deals d JOIN app.deal_terms t ON t.deal_id = d.id AND t.version = d.terms_version
   WHERE d.mode = p_mode AND d.terms_set_at >= p_since AND d.state NOT IN ('CANCELLED', 'EXPIRED')
     AND (p_party IS NULL OR d.buyer_id = p_party OR d.seller_id = p_party)
     AND (p_except IS NULL OR d.id <> p_except)
$$;

-- Whether a party id is an organisation's, in a mode: a person may not name one as the other side of a deal.
CREATE FUNCTION app.is_organisation(p_party text, p_mode text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.organisations o WHERE o.id::text = p_party AND o.mode = p_mode)
$$;

-- The payout wait for an organisation (docs/04, threat 3): the last time someone who may change where it is paid
-- (an owner or finance member) trusted a new device or added a passkey, or became such a member. Null: never.
CREATE FUNCTION app.organisation_payout_changed_at(p_organisation uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT greatest(
    (SELECT max(d.trusted_at) FROM app.devices d JOIN app.organisation_members m ON d.account_id::text = m.member_id
      WHERE m.organisation_id = p_organisation AND m.removed_at IS NULL AND m.role IN ('owner', 'finance')),
    (SELECT max(k.created_at) FROM app.passkeys k JOIN app.organisation_members m ON k.account_id::text = m.member_id
      WHERE m.organisation_id = p_organisation AND m.removed_at IS NULL AND m.role IN ('owner', 'finance')),
    (SELECT max(e.at) FROM app.organisation_events e
      WHERE e.organisation_id = p_organisation AND e.event IN ('created', 'joined', 'role_changed') AND e.role IN ('owner', 'finance')))
$$;

REVOKE EXECUTE ON FUNCTION app.held_since(text, timestamptz, text, uuid), app.is_organisation(text, text), app.organisation_payout_changed_at(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.held_since(text, timestamptz, text, uuid), app.is_organisation(text, text), app.organisation_payout_changed_at(uuid) TO escrow_app;
