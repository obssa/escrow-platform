-- Fixes from the sixty-sixth review (#145 and #147, webhooks).
--
-- 1. A worker settles only the deliveries it still holds: each claim has its own token, and the settling names it. A
--    delivery taken over by another worker after the first one's lease ran out is that worker's alone.
ALTER TABLE app.webhook_deliveries ADD COLUMN claim_token uuid;
GRANT UPDATE (claim_token) ON app.webhook_deliveries TO escrow_app;

-- 2. What a receiver answered may hold its own customers' details: its first characters are kept for a time, then
--    forgotten. An attempt stays as it was in everything else; only its excerpt may be emptied, never written.
DROP TRIGGER webhook_attempts_only_added ON app.webhook_attempts;
CREATE FUNCTION app.webhook_attempts_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'webhook attempts are only added' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.excerpt IS NOT NULL OR (to_jsonb(NEW) - 'excerpt') IS DISTINCT FROM (to_jsonb(OLD) - 'excerpt') THEN
    RAISE EXCEPTION 'only a webhook attempt''s excerpt may be forgotten' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_attempts_keep BEFORE UPDATE OR DELETE ON app.webhook_attempts FOR EACH ROW EXECUTE FUNCTION app.webhook_attempts_keep();
GRANT UPDATE (excerpt) ON app.webhook_attempts TO escrow_app;
CREATE INDEX webhook_attempts_excerpts ON app.webhook_attempts (at) WHERE excerpt IS NOT NULL;
