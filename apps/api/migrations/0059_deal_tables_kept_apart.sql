-- The R3 gate (ADR 0006, section 2): what hangs off a deal is kept apart as the deal is. Until now a transaction acting
-- for an organisation reached a deal's terms, payments, holdings, payouts and the rest only through a deal it could see;
-- a query that went to one of them directly could have read another organisation's. Each now has a policy of its own:
-- a row is visible, and may be written, only when its deal is, so the deals' policies (0053) decide for all of them.
--
-- As on deals: with `app.tenant` unset (a person's own requests, where `asParty` decides) or '*' (system work), every
-- row; acting for an organisation, only the rows of its own deals. Deeper tables go through their parent, which goes
-- through its deal: payout and refund events, dispute offers, appeals and events, and the references of transfers.

ALTER TABLE app.deal_terms ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.deal_terms
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_terms.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_terms.deal_id));

ALTER TABLE app.agreement_evidence ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.agreement_evidence
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = agreement_evidence.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = agreement_evidence.deal_id));

ALTER TABLE app.deal_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.deal_events
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_events.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = deal_events.deal_id));

ALTER TABLE app.decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.decisions
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = decisions.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = decisions.deal_id));

ALTER TABLE app.holdings ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.holdings
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = holdings.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = holdings.deal_id));

ALTER TABLE app.payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.payments
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payments.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payments.deal_id));

ALTER TABLE app.payouts ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.payouts
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payouts.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = payouts.deal_id));

ALTER TABLE app.refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.refunds
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = refunds.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = refunds.deal_id));

ALTER TABLE app.handover_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.handover_codes
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = handover_codes.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = handover_codes.deal_id));

ALTER TABLE app.cancel_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.cancel_requests
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = cancel_requests.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = cancel_requests.deal_id));

ALTER TABLE app.disputes ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.disputes
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = disputes.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = disputes.deal_id));

ALTER TABLE app.payout_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_payout ON app.payout_events
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = payout_events.payout_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = payout_events.payout_id));

ALTER TABLE app.refund_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_refund ON app.refund_events
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = refund_events.refund_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = refund_events.refund_id));

ALTER TABLE app.dispute_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_dispute ON app.dispute_events
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_events.dispute_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_events.dispute_id));

ALTER TABLE app.dispute_offers ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_dispute ON app.dispute_offers
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_offers.dispute_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_offers.dispute_id));

ALTER TABLE app.dispute_appeals ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_dispute ON app.dispute_appeals
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_appeals.dispute_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.disputes x WHERE x.id = dispute_appeals.dispute_id));

-- A transfer's references belong to a payout or a refund (`kind`), each of which goes through its deal.
ALTER TABLE app.transfer_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_transfer ON app.transfer_attempts
  USING (
    app.tenant() IS NULL OR app.tenant() = '*'
    OR (kind = 'payout' AND EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = transfer_attempts.owner_id))
    OR (kind = 'refund' AND EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = transfer_attempts.owner_id))
  )
  WITH CHECK (
    app.tenant() IS NULL OR app.tenant() = '*'
    OR (kind = 'payout' AND EXISTS (SELECT 1 FROM app.payouts p WHERE p.id = transfer_attempts.owner_id))
    OR (kind = 'refund' AND EXISTS (SELECT 1 FROM app.refunds r WHERE r.id = transfer_attempts.owner_id))
  );
