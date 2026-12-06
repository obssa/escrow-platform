-- Why a staff member opened a deal, a dispute or an agreement (docs/04, section 9: viewing personal data needs a
-- stated reason, and the view is logged). One code from a fixed list, never free text, so the record cannot hold what
-- someone typed about a customer. Views recorded before this were not asked, and keep none; every new one must say why.

ALTER TABLE app.staff_views
  ADD COLUMN reason text CHECK (reason IN ('work_queue', 'customer_contact', 'dispute', 'money_check', 'compliance_review', 'incident'));

-- Every new row says why. A trigger, not a table check (review of #190): a restore copies the rows recorded before this,
-- which have none, by pg_restore or by logical replication (docs/03, section 9). Neither fires an ordinary trigger, and
-- both would be refused by a check, which the copy on a new server always applies. While old copies of the service are
-- still running during a deploy, their staff reads fail closed with this error until they are replaced.
CREATE FUNCTION app.staff_view_has_reason() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.reason IS NULL THEN
    RAISE EXCEPTION 'a staff view needs its reason' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_view_has_reason BEFORE INSERT ON app.staff_views FOR EACH ROW EXECUTE FUNCTION app.staff_view_has_reason();

-- A sealed table whose columns change needs a new layout (0041): the seals before keep the columns they were made with.
INSERT INTO audit.layouts (source, version, columns, types)
SELECT 'app.staff_views', (SELECT max(l.version) + 1 FROM audit.layouts l WHERE l.source = 'app.staff_views'), c.columns, c.types
  FROM audit.columns_now('app.staff_views') c;
