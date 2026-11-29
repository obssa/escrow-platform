-- A case handler's decision on a dispute. See docs/03-domain-and-money.md, section 8.
--
-- When the two sides' time to agree ends, the dispute goes to review. A case handler records the outcome, the agreed
-- point or term that decides it, a reason from the template, and a note. The money stays frozen until the decision can
-- no longer be appealed (`appeal_until`); then it is carried out and the dispute closes.

ALTER TABLE app.disputes
  ADD COLUMN outcome text CHECK (outcome IN ('RELEASE', 'REFUND')),
  ADD COLUMN decided_by_id text CHECK (length(decided_by_id) BETWEEN 1 AND 100),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN appeal_until timestamptz,
  -- What decides it: one agreed acceptance point (its place in the list) or one term, like the dispute itself.
  ADD COLUMN deciding_point integer CHECK (deciding_point >= 0),
  ADD COLUMN deciding_term text CHECK (deciding_term IN ('item', 'condition', 'included', 'delivery')),
  -- Why, from the template, and the case handler's own words to both sides.
  ADD COLUMN decision_reason text CHECK (decision_reason IN ('NOT_DELIVERED', 'NOT_AS_AGREED', 'AS_AGREED', 'NO_EVIDENCE', 'OTHER')),
  ADD COLUMN decision_note text CHECK (length(decision_note) BETWEEN 1 AND 2000),
  ADD CONSTRAINT disputes_decision_complete CHECK (
    (outcome IS NULL) = (decided_at IS NULL)
    AND (outcome IS NULL) = (decided_by_id IS NULL)
    AND (outcome IS NULL) = (appeal_until IS NULL)
    AND (outcome IS NULL) = (decision_reason IS NULL)
    AND (outcome IS NULL) = (decision_note IS NULL)
    AND (outcome IS NULL OR ((deciding_point IS NULL) <> (deciding_term IS NULL)))
  );

-- The worker finds disputes to carry out by these.
CREATE INDEX disputes_carry_out_due ON app.disputes (appeal_until) WHERE state = 'DECIDED';
