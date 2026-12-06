-- Which deals, disputes and agreements a staff member looked at (docs/04, section 9: views of personal data are
-- recorded; docs/incidents.md, a data breach). One row for each successful read; written before the answer is sent, so
-- what was not recorded was not shown. Only added, and sealed into the audit chain like the other records.

CREATE TABLE app.staff_views (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  staff_id text NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 100),
  what text NOT NULL CHECK (what IN ('deal', 'dispute', 'agreement')),
  subject_id text NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 100),
  -- The deal it is about, a dispute's too: "who saw deal X" finds every view of it (review of #184).
  deal_id uuid NOT NULL,
  at timestamptz NOT NULL,
  created_xid xid8 NOT NULL DEFAULT pg_current_xact_id()
);
CREATE INDEX staff_views_by_staff ON app.staff_views (staff_id, at);
CREATE INDEX staff_views_by_subject ON app.staff_views (subject_id, at);
CREATE INDEX staff_views_by_deal ON app.staff_views (deal_id, at);
-- Sealing and the rolling check read in this order, as for every other sealed table (0040): one row per staff read
-- makes this the largest of them.
CREATE INDEX staff_views_sealing ON app.staff_views (created_xid, id);

GRANT SELECT, INSERT ON app.staff_views TO escrow_app;

-- It names a deal, so it is kept apart like every table that does (ADR 0006, section 2). Staff work runs with no
-- organisation set, and sees and writes every row.
ALTER TABLE app.staff_views ENABLE ROW LEVEL SECURITY;
CREATE POLICY through_its_deal ON app.staff_views
  USING (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = staff_views.deal_id))
  WITH CHECK (app.tenant() IS NULL OR app.tenant() = '*' OR EXISTS (SELECT 1 FROM app.deals d WHERE d.id = staff_views.deal_id));

INSERT INTO audit.sources (name, position) VALUES ('app.staff_views', 10);
-- Where sealing and the rolling check have got to in it: nowhere yet.
INSERT INTO audit.marks (source) VALUES ('app.staff_views');
INSERT INTO audit.scan (source) VALUES ('app.staff_views');
CREATE TRIGGER audit_stamp_xid BEFORE INSERT ON app.staff_views FOR EACH ROW EXECUTE FUNCTION audit.stamp_xid();
CREATE TRIGGER audit_only_added BEFORE UPDATE OR DELETE ON app.staff_views FOR EACH ROW EXECUTE FUNCTION audit.records_only_added();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON app.staff_views FOR EACH STATEMENT EXECUTE FUNCTION audit.records_only_added();
INSERT INTO audit.layouts (source, version, columns, types)
SELECT 'app.staff_views', 1, c.columns, c.types FROM audit.columns_now('app.staff_views') c;
