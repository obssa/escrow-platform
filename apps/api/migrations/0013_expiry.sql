-- Deals that run out of time: a proposal nobody accepted, an agreed deal nobody paid. See docs/03-domain-and-money.md,
-- section 4.4.

-- When an overdue deal that could not expire yet (the provider could not say whether the buyer paid, or a payment
-- was still in progress) is looked at again. Until then it is left alone, so it cannot crowd out the others.
ALTER TABLE app.deals ADD COLUMN expiry_next_at timestamptz;

-- The worker finds overdue deals by these, in each mode.
CREATE INDEX deals_acceptance_due ON app.deals (mode, acceptance_deadline) WHERE state = 'PROPOSED';
CREATE INDEX deals_funding_due ON app.deals (mode, funding_deadline) WHERE state = 'AGREED';
