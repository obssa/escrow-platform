-- Fixes from the independent review of #42-#44 (30 Nov 2026). See docs/money-review.md.

-- An event about an offer (made, declined, withdrawn, accepted) names the offer, so the dispute's history, which is
-- only ever added to, says on its own which offer each step was about.
ALTER TABLE app.dispute_events ADD COLUMN offer_id uuid REFERENCES app.dispute_offers (id);

-- A refund says why: a cancel both sides agreed, or a dispute settled for the buyer.
ALTER TABLE app.refunds ADD CONSTRAINT refunds_cancelled_reason CHECK (source <> 'cancelled' OR reason IN ('CANCELLED_BY_AGREEMENT', 'DISPUTE_DECIDED_FOR_BUYER'));
