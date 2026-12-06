-- Why a staff member opened a deal, a dispute or an agreement (docs/04, section 9: viewing personal data needs a
-- stated reason, and the view is logged). One code from a fixed list, never free text, so the record cannot hold what
-- someone typed about a customer. Views recorded before this were not asked, and keep none; every new one must say why.

ALTER TABLE app.staff_views
  ADD COLUMN reason text CHECK (reason IN ('work_queue', 'customer_contact', 'dispute', 'money_check', 'compliance_review', 'incident'));
-- Checked for rows added from now on only: the sealed rows before it are never changed.
ALTER TABLE app.staff_views ADD CONSTRAINT staff_views_reason_given CHECK (reason IS NOT NULL) NOT VALID;

-- A sealed table whose columns change needs a new layout (0041): the seals before keep the columns they were made with.
INSERT INTO audit.layouts (source, version, columns, types)
SELECT 'app.staff_views', (SELECT max(l.version) + 1 FROM audit.layouts l WHERE l.source = 'app.staff_views'), c.columns, c.types
  FROM audit.columns_now('app.staff_views') c;
