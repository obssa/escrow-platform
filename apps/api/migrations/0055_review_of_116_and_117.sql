-- Fixes from the fifty-seventh independent review (of #116 and #117).

-- Whether the provider holds the transfer made under each reference: it accepted it, or said it has it. Per attempt, so
-- a payout or refund requeued under a new reference starts again from "not held" (deals/books.ts, coverage).
ALTER TABLE app.transfer_attempts ADD COLUMN provider_has_it_at timestamptz;
UPDATE app.transfer_attempts t SET provider_has_it_at = o.updated_at
  FROM app.payouts o WHERE t.kind = 'payout' AND t.reference = coalesce(o.retry_reference, o.id) AND o.state = 'SUBMITTED' AND o.provider_reference IS NOT NULL;
UPDATE app.transfer_attempts t SET provider_has_it_at = r.updated_at
  FROM app.refunds r WHERE t.kind = 'refund' AND t.reference = coalesce(r.retry_reference, r.id) AND r.state = 'SUBMITTED' AND r.provider_reference IS NOT NULL;

-- Before an organisation's payout goes out, under the payout's lock: wait for any change of its members (which takes this
-- lock exclusively, org-flow.ts) and for any device trusted or passkey added by an owner or finance member (which locks
-- their account FOR UPDATE), so one made meanwhile is seen by the new-device check (review of #117; as #81 for people).
CREATE FUNCTION app.lock_organisation_payees(p_organisation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('org:' || p_organisation::text, 0));
  PERFORM 1 FROM app.accounts a JOIN app.organisation_members m ON a.id::text = m.member_id
    WHERE m.organisation_id = p_organisation AND m.removed_at IS NULL AND m.role IN ('owner', 'finance')
    ORDER BY a.id FOR SHARE OF a;
END $$;
REVOKE EXECUTE ON FUNCTION app.lock_organisation_payees(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_organisation_payees(uuid) TO escrow_app;

-- An organisation is the seller only of its own deals, made acting for it, and never a buyer (ADR 0006, section 5): kept
-- by the database too, not only by the code (review of #117).
CREATE FUNCTION app.deals_organisation_party() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app.is_organisation(NEW.buyer_id, NEW.mode) OR (NEW.organisation_id IS NULL AND app.is_organisation(NEW.seller_id, NEW.mode)) THEN
    RAISE EXCEPTION 'an organisation is a party only as the seller of its own deal' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deals_organisation_party BEFORE INSERT ON app.deals FOR EACH ROW EXECUTE FUNCTION app.deals_organisation_party();

-- Invitations shown before #116 were kept in the record of the request. They are taken out (review of #116).
UPDATE app.idempotency_keys SET response = response - 'invite'
 WHERE scope LIKE '% orgs.invite' AND jsonb_typeof(response) = 'object' AND response ? 'invite';
