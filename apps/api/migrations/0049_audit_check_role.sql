-- The audit log's check runs as its own role (docs/03, section 9; before live mode).
--
-- audit.check() moves its own place forward each time it runs, and tells what it finds only to whoever ran it. Run by
-- any session of the application's role, it would move on and keep its findings from the worker that raises the alarm.
-- Now only escrow_audit may run it: the worker connects for it with a login of its own (AUDIT_DATABASE_URL). The
-- application still seals, and still sees what waits (audit.pending()).

DO $$ BEGIN CREATE ROLE escrow_audit NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
GRANT USAGE ON SCHEMA audit TO escrow_audit;
REVOKE EXECUTE ON FUNCTION audit.check() FROM escrow_app;
GRANT EXECUTE ON FUNCTION audit.check() TO escrow_audit;
