-- Appeals against a case handler's decision. See docs/03-domain-and-money.md, section 8.
--
-- Before the appeal time ends, either side may appeal, in their own words. The decision is then not carried out; a
-- different case handler decides finally, and that decision is carried out at once. One appeal per dispute.

CREATE TABLE app.dispute_appeals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  dispute_id uuid NOT NULL UNIQUE REFERENCES app.disputes (id),
  appealed_by text NOT NULL CHECK (appealed_by IN ('buyer', 'seller')),
  appealed_by_id text NOT NULL CHECK (length(appealed_by_id) BETWEEN 1 AND 100),
  -- The appellant's words. Personal data: shown to both sides and the case handlers, never logged.
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL,
  -- The final decision, like the first: outcome, what decides it, why, and who.
  final_outcome text CHECK (final_outcome IN ('RELEASE', 'REFUND')),
  final_by_id text CHECK (length(final_by_id) BETWEEN 1 AND 100),
  final_at timestamptz,
  final_point integer CHECK (final_point >= 0),
  final_term text CHECK (final_term IN ('item', 'condition', 'included', 'delivery')),
  final_reason text CHECK (final_reason IN ('NOT_DELIVERED', 'NOT_AS_AGREED', 'AS_AGREED', 'NO_EVIDENCE', 'OTHER')),
  final_note text CHECK (length(final_note) BETWEEN 1 AND 2000),
  CONSTRAINT dispute_appeals_final_complete CHECK (
    (final_outcome IS NULL) = (final_at IS NULL)
    AND (final_outcome IS NULL) = (final_by_id IS NULL)
    AND (final_outcome IS NULL) = (final_reason IS NULL)
    AND (final_outcome IS NULL) = (final_note IS NULL)
    AND (final_outcome IS NULL OR ((final_point IS NULL) <> (final_term IS NULL)))
  )
);

GRANT SELECT, INSERT, UPDATE ON app.dispute_appeals TO escrow_app;
