-- Rows kept apart by person as well as by organisation (security audit, Dec 2026, S5; docs/04, section 3).
--
-- Until now row-level security separated organisations only: a person's own requests ran with no organisation set and
-- saw every deal, and every account, session, device and passkey; only each query's own party check kept them to
-- theirs. A transaction can now act for one person (`app.person`, set by `transactAsPerson`). It then sees, and may
-- write, only the deals it is a party to and what hangs off them, and only that person's account, sessions, devices,
-- passkeys, passkey challenges, sign-in events, Telegram link and link codes. A query that forgets its party check finds nothing.
--
-- With neither set (sign-in, before anyone is known, and system work) or `app.tenant` = '*', every row, as before.
-- An organisation's transaction never sets a person. Totals across people (limits, the payout wait) come from
-- SECURITY DEFINER functions that return only a sum or a time.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.person() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.person', true), '') $$;

-- Whether this transaction sees every deal: system work ('*'), or neither an organisation nor a person set.
CREATE FUNCTION app.sees_every_deal() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(app.tenant() = '*', false) OR (app.tenant() IS NULL AND app.person() IS NULL)
$$;

-- Deals: an organisation's own, or a person's own (as buyer or seller, including a deal with an organisation).
DROP POLICY seen ON app.deals;
DROP POLICY made ON app.deals;
DROP POLICY changed ON app.deals;
CREATE POLICY seen ON app.deals FOR SELECT USING (
  app.sees_every_deal() OR app.tenant() = organisation_id::text OR (app.tenant() IS NULL AND app.person() IN (buyer_id, seller_id))
);
-- A person's own transaction makes only deals of their own with no organisation; an organisation's, only its own.
CREATE POLICY made ON app.deals FOR INSERT WITH CHECK (
  app.tenant() = '*' OR app.tenant() = organisation_id::text
  OR (app.tenant() IS NULL AND organisation_id IS NULL AND (app.person() IS NULL OR app.person() IN (buyer_id, seller_id)))
);
CREATE POLICY changed ON app.deals FOR UPDATE
  USING (app.sees_every_deal() OR app.tenant() = organisation_id::text OR (app.tenant() IS NULL AND app.person() IN (buyer_id, seller_id)))
  WITH CHECK (app.sees_every_deal() OR app.tenant() = organisation_id::text OR (app.tenant() IS NULL AND app.person() IN (buyer_id, seller_id)));

-- What hangs off a deal goes through its deal, whose policy above decides (as in 0059), now for a person too.

DROP POLICY through_its_deal ON app.deal_terms;
CREATE POLICY through_its_deal ON app.deal_terms
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_terms.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_terms.deal_id));

DROP POLICY through_its_deal ON app.agreement_evidence;
CREATE POLICY through_its_deal ON app.agreement_evidence
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = agreement_evidence.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = agreement_evidence.deal_id));

DROP POLICY through_its_deal ON app.deal_events;
CREATE POLICY through_its_deal ON app.deal_events
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_events.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_events.deal_id));

DROP POLICY through_its_deal ON app.decisions;
CREATE POLICY through_its_deal ON app.decisions
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = decisions.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = decisions.deal_id));

DROP POLICY through_its_deal ON app.holdings;
CREATE POLICY through_its_deal ON app.holdings
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = holdings.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = holdings.deal_id));

DROP POLICY through_its_deal ON app.payments;
CREATE POLICY through_its_deal ON app.payments
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payments.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payments.deal_id));

DROP POLICY through_its_deal ON app.payouts;
CREATE POLICY through_its_deal ON app.payouts
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payouts.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payouts.deal_id));

DROP POLICY through_its_deal ON app.refunds;
CREATE POLICY through_its_deal ON app.refunds
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = refunds.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = refunds.deal_id));

DROP POLICY through_its_deal ON app.handover_codes;
CREATE POLICY through_its_deal ON app.handover_codes
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = handover_codes.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = handover_codes.deal_id));

DROP POLICY through_its_deal ON app.cancel_requests;
CREATE POLICY through_its_deal ON app.cancel_requests
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = cancel_requests.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = cancel_requests.deal_id));

DROP POLICY through_its_deal ON app.disputes;
CREATE POLICY through_its_deal ON app.disputes
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = disputes.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = disputes.deal_id));

DROP POLICY through_its_deal ON app.staff_views;
CREATE POLICY through_its_deal ON app.staff_views
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = staff_views.deal_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = staff_views.deal_id));

DROP POLICY through_its_payout ON app.payout_events;
CREATE POLICY through_its_payout ON app.payout_events
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = payout_events.payout_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = payout_events.payout_id));

DROP POLICY through_its_refund ON app.refund_events;
CREATE POLICY through_its_refund ON app.refund_events
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = refund_events.refund_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = refund_events.refund_id));

DROP POLICY through_its_dispute ON app.dispute_events;
CREATE POLICY through_its_dispute ON app.dispute_events
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_events.dispute_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_events.dispute_id));

DROP POLICY through_its_dispute ON app.dispute_offers;
CREATE POLICY through_its_dispute ON app.dispute_offers
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_offers.dispute_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_offers.dispute_id));

DROP POLICY through_its_dispute ON app.dispute_appeals;
CREATE POLICY through_its_dispute ON app.dispute_appeals
  USING (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_appeals.dispute_id))
  WITH CHECK (app.sees_every_deal() OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_appeals.dispute_id));

DROP POLICY through_its_transfer ON app.transfer_attempts;
CREATE POLICY through_its_transfer ON app.transfer_attempts
  USING (
    app.sees_every_deal()
    OR (kind = 'payout' AND EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = transfer_attempts.owner_id))
    OR (kind = 'refund' AND EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = transfer_attempts.owner_id))
  )
  WITH CHECK (
    app.sees_every_deal()
    OR (kind = 'payout' AND EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = transfer_attempts.owner_id))
    OR (kind = 'refund' AND EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = transfer_attempts.owner_id))
  );

-- A person's own account and what signs them in. An organisation's transaction sets no person and reads its members'
-- names, as before.

ALTER TABLE app.accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.accounts USING (app.person() IS NULL OR id::text = app.person()) WITH CHECK (app.person() IS NULL OR id::text = app.person());

ALTER TABLE app.sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.sessions USING (app.person() IS NULL OR account_id::text = app.person()) WITH CHECK (app.person() IS NULL OR account_id::text = app.person());

ALTER TABLE app.devices ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.devices USING (app.person() IS NULL OR account_id::text = app.person()) WITH CHECK (app.person() IS NULL OR account_id::text = app.person());

ALTER TABLE app.passkeys ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.passkeys USING (app.person() IS NULL OR account_id::text = app.person()) WITH CHECK (app.person() IS NULL OR account_id::text = app.person());

ALTER TABLE app.passkey_challenges ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.passkey_challenges USING (app.person() IS NULL OR account_id::text = app.person()) WITH CHECK (app.person() IS NULL OR account_id::text = app.person());

ALTER TABLE app.auth_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.auth_events USING (app.person() IS NULL OR account_id::text = app.person()) WITH CHECK (app.person() IS NULL OR account_id::text = app.person());

ALTER TABLE app.telegram_link_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.telegram_link_codes USING (app.person() IS NULL OR person_id = app.person()) WITH CHECK (app.person() IS NULL OR person_id = app.person());

ALTER TABLE app.telegram_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON app.telegram_links USING (app.person() IS NULL OR person_id = app.person()) WITH CHECK (app.person() IS NULL OR person_id = app.person());

-- The payout wait for a person (docs/04, threat 3): the last time they trusted a new device or added a passkey. Asked
-- about the payee, whoever's transaction asks, so the wait never shrinks because the rows were not visible.
CREATE FUNCTION app.person_payout_changed_at(p_account uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT greatest(
    (SELECT max(d.trusted_at) FROM app.devices d WHERE d.account_id = p_account),
    (SELECT max(k.created_at) FROM app.passkeys k WHERE k.account_id = p_account))
$$;
REVOKE EXECUTE ON FUNCTION app.person_payout_changed_at(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.person_payout_changed_at(uuid) TO escrow_app;
