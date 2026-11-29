-- Fix from the independent review of #21 (29 Nov 2026). See docs/money-review.md.
--
-- Daily and monthly limits used to count a deal on the day it was created, at its current terms. Raising
-- the price of an older deal therefore counted against no day at all, and could be used to go past a
-- person's limits and the platform's daily cap. A deal now counts on the day its current terms were set:
-- a change of terms is checked like a new deal of the new amount, on the day of the change.

ALTER TABLE app.deals ADD COLUMN terms_set_at timestamptz;

UPDATE app.deals d SET terms_set_at = t.created_at
  FROM app.deal_terms t
 WHERE t.deal_id = d.id AND t.version = d.terms_version;

-- A deal that somehow has no row for its current version keeps its creation time, which is never later.
UPDATE app.deals SET terms_set_at = created_at WHERE terms_set_at IS NULL;

ALTER TABLE app.deals ALTER COLUMN terms_set_at SET NOT NULL;

CREATE INDEX deals_terms_set ON app.deals (mode, terms_set_at);
CREATE INDEX deals_buyer_terms_set ON app.deals (buyer_id, terms_set_at);
CREATE INDEX deals_seller_terms_set ON app.deals (seller_id, terms_set_at);
