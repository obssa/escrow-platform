-- Statements and exports (R3 step 7; docs/adr/0006-organisations-and-payment-links.md, section 4).
--
-- Every export an organisation's member downloads is recorded: who, when, which period, what kind and how many rows.
-- Exports are an insider risk (docs/04), so the record is only ever added to, and isolated like the organisation's
-- other tables. The idempotency key makes a request sent twice one record.

CREATE TABLE app.organisation_exports (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organisation_id uuid NOT NULL REFERENCES app.organisations (id),
  member_id text NOT NULL CHECK (length(member_id) BETWEEN 1 AND 100),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('deals', 'movements')),
  -- The period as days in Addis Ababa, both included.
  period_from date NOT NULL,
  period_to date NOT NULL,
  row_count integer NOT NULL CHECK (row_count >= 0),
  made_at timestamptz NOT NULL,
  CONSTRAINT organisation_exports_period CHECK (period_to >= period_from AND period_to - period_from < 366),
  CONSTRAINT organisation_exports_once UNIQUE (organisation_id, member_id, idempotency_key)
);
CREATE INDEX organisation_exports_newest ON app.organisation_exports (organisation_id, made_at DESC);
CREATE TRIGGER organisation_exports_only_added BEFORE UPDATE OR DELETE ON app.organisation_exports FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

ALTER TABLE app.organisation_exports ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON app.organisation_exports
  USING (app.tenant() = '*' OR app.tenant() = organisation_id::text) WITH CHECK (app.tenant() = '*' OR app.tenant() = organisation_id::text);

GRANT SELECT, INSERT ON app.organisation_exports TO escrow_app;
