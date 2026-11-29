-- The ledger. See docs/03-domain-and-money.md, section 2.
--
-- Three guarantees are enforced here, in the database, so that no application bug can break them:
--   1. Every journal entry balances (debits = credits), checked when it is written and again at commit.
--   2. Money held for a deal, owed to a seller or in transit can never go below zero.
--   3. Entries and postings are never changed or deleted. A correction is a new entry.
--
-- The application role cannot write to these tables at all. It can only call ledger.post().

CREATE SCHEMA ledger;

-- The role the application connects as. Deployment creates a login user that is a member of it.
-- Roles belong to the whole server, not to one database, so it may already exist, and another
-- database on the same server may be creating it at this very moment. Both are fine.
DO $$
BEGIN
  CREATE ROLE escrow_app NOLOGIN;
EXCEPTION
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- The chart of accounts. Must match ACCOUNT_KINDS in packages/ledger/src/accounts.ts; a test compares them.
CREATE TABLE ledger.account_kinds (
  kind text PRIMARY KEY,
  -- The side on which this kind of account grows.
  normal_side text NOT NULL CHECK (normal_side IN ('debit', 'credit')),
  -- True when there is one account per provider, holding, payout or refund.
  per_subject boolean NOT NULL,
  -- True when the balance is kept in ledger.balances and may never go below zero.
  tracked boolean NOT NULL,
  -- True when the balance is money we owe to customers (used by the coverage check).
  customer_liability boolean NOT NULL
);

INSERT INTO ledger.account_kinds (kind, normal_side, per_subject, tracked, customer_liability) VALUES
  ('provider_balance', 'debit', true, false, false),
  ('provider_pending', 'debit', true, false, false),
  ('operating_buffer', 'credit', true, false, false),
  ('deal_held', 'credit', true, true, true),
  ('seller_payable', 'credit', true, true, true),
  ('payout_in_transit', 'credit', true, true, true),
  ('refund_in_transit', 'credit', true, true, true),
  ('unallocated_receipts', 'credit', false, false, true),
  ('vat_payable', 'credit', false, false, false),
  ('fee_revenue', 'credit', false, false, false),
  ('provider_charges', 'debit', false, false, false);

-- One row per business event.
CREATE TABLE ledger.entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  event text NOT NULL CHECK (length(event) BETWEEN 1 AND 64),
  -- The deal or holding the entry belongs to, for searching. May be empty.
  reference text NOT NULL CHECK (length(reference) <= 100),
  -- Fingerprint of the event, reference and postings. Detects a key reused for a different entry.
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  posted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT entries_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX entries_reference ON ledger.entries (reference) WHERE reference <> '';

-- The lines of an entry. Amounts are whole santim and always above zero; the direction says which side.
CREATE TABLE ledger.postings (
  entry_id bigint NOT NULL REFERENCES ledger.entries (id),
  line integer NOT NULL CHECK (line >= 1),
  account_kind text NOT NULL REFERENCES ledger.account_kinds (kind),
  account_subject text NOT NULL CHECK (length(account_subject) <= 100),
  direction text NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency = 'ETB'),
  PRIMARY KEY (entry_id, line)
);

CREATE INDEX postings_account ON ledger.postings (account_kind, account_subject);

-- Running balances of the per-deal accounts, updated in the same transaction as the posting.
-- Shared accounts such as provider_balance are deliberately not kept here: one row that every
-- payment has to lock would make every payment wait in a queue (docs/03, section 2.4).
CREATE TABLE ledger.balances (
  account_kind text NOT NULL REFERENCES ledger.account_kinds (kind),
  account_subject text NOT NULL,
  currency text NOT NULL,
  balance bigint NOT NULL,
  PRIMARY KEY (account_kind, account_subject, currency),
  CONSTRAINT balances_not_negative CHECK (balance >= 0)
);

-- Guarantee 2: apply each posting to its running balance. The CHECK above refuses a balance below zero.
-- The trigger functions run as the owner of the ledger, whoever caused them and whenever they fire.
CREATE FUNCTION ledger.apply_posting() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
DECLARE
  k ledger.account_kinds%ROWTYPE;
  delta bigint;
BEGIN
  SELECT * INTO k FROM ledger.account_kinds WHERE kind = NEW.account_kind;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown account kind %', NEW.account_kind USING ERRCODE = 'LG004';
  END IF;
  IF k.per_subject <> (NEW.account_subject <> '') THEN
    RAISE EXCEPTION 'account % has a wrong subject', NEW.account_kind USING ERRCODE = 'LG004';
  END IF;

  IF k.tracked THEN
    delta := CASE WHEN NEW.direction = k.normal_side THEN NEW.amount ELSE -NEW.amount END;
    -- Update first: an INSERT ... ON CONFLICT would test the CHECK against the delta alone and refuse every decrease.
    UPDATE ledger.balances
      SET balance = balance + delta
      WHERE account_kind = NEW.account_kind AND account_subject = NEW.account_subject AND currency = NEW.currency;
    IF NOT FOUND THEN
      INSERT INTO ledger.balances AS b (account_kind, account_subject, currency, balance)
      VALUES (NEW.account_kind, NEW.account_subject, NEW.currency, delta)
      ON CONFLICT (account_kind, account_subject, currency) DO UPDATE SET balance = b.balance + EXCLUDED.balance;
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER postings_apply BEFORE INSERT ON ledger.postings
  FOR EACH ROW EXECUTE FUNCTION ledger.apply_posting();

-- Guarantee 1: an entry has at least two postings, one currency, and equal debits and credits.
CREATE FUNCTION ledger.check_entry(p_entry_id bigint) RETURNS void
LANGUAGE plpgsql
SET search_path = ledger, pg_temp
AS $$
DECLARE
  n bigint;
  debits numeric;
  credits numeric;
  currencies bigint;
BEGIN
  SELECT count(*),
         coalesce(sum(amount) FILTER (WHERE direction = 'debit'), 0),
         coalesce(sum(amount) FILTER (WHERE direction = 'credit'), 0),
         count(DISTINCT currency)
    INTO n, debits, credits, currencies
    FROM ledger.postings
    WHERE entry_id = p_entry_id;
  IF n < 2 OR currencies <> 1 OR debits <> credits THEN
    RAISE EXCEPTION 'ledger entry % does not balance: % postings, debits %, credits %', p_entry_id, n, debits, credits
      USING ERRCODE = 'LG001';
  END IF;
END
$$;

CREATE FUNCTION ledger.entry_must_balance() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
BEGIN
  PERFORM ledger.check_entry(NEW.id);
  RETURN NULL;
END
$$;

CREATE FUNCTION ledger.posting_entry_must_balance() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
BEGIN
  PERFORM ledger.check_entry(NEW.entry_id);
  RETURN NULL;
END
$$;

-- Checked at commit, whoever wrote the rows and however they wrote them.
CREATE CONSTRAINT TRIGGER entries_balance AFTER INSERT ON ledger.entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.entry_must_balance();

CREATE CONSTRAINT TRIGGER postings_balance AFTER INSERT ON ledger.postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.posting_entry_must_balance();

-- Guarantee 3: no change, no delete, no truncate.
CREATE FUNCTION ledger.refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows are never changed or deleted (%.%)', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'LG003';
END
$$;

CREATE TRIGGER entries_append_only BEFORE UPDATE OR DELETE ON ledger.entries
  FOR EACH ROW EXECUTE FUNCTION ledger.refuse_change();
CREATE TRIGGER entries_no_truncate BEFORE TRUNCATE ON ledger.entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger.refuse_change();
CREATE TRIGGER postings_append_only BEFORE UPDATE OR DELETE ON ledger.postings
  FOR EACH ROW EXECUTE FUNCTION ledger.refuse_change();
CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE ON ledger.postings
  FOR EACH STATEMENT EXECUTE FUNCTION ledger.refuse_change();

-- The only way to write an entry.
--
-- Safe to repeat: the same key with the same content returns the first entry and writes nothing.
-- The same key with different content is refused. Postings arrive as a JSON array of
-- {kind, subject, direction, amount, currency}, with the amount as a string of digits.
CREATE FUNCTION ledger.post(p_key text, p_event text, p_reference text, p_postings jsonb)
RETURNS TABLE (posted_entry_id bigint, was_created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ledger, pg_temp
AS $$
DECLARE
  v_id bigint;
  v_existing_hash text;
  v_hash text := encode(sha256(convert_to(p_event || E'\n' || p_reference || E'\n' || p_postings::text, 'UTF8')), 'hex');
BEGIN
  INSERT INTO ledger.entries (idempotency_key, event, reference, content_hash)
  VALUES (p_key, p_event, p_reference, v_hash)
  ON CONFLICT ON CONSTRAINT entries_idempotency_key_unique DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT e.id, e.content_hash INTO v_id, v_existing_hash FROM ledger.entries e WHERE e.idempotency_key = p_key;
    IF v_id IS NULL THEN
      -- Another transaction holds the key and this one cannot see it yet. The caller retries.
      RAISE EXCEPTION 'concurrent post of key %', p_key USING ERRCODE = '40001';
    END IF;
    IF v_existing_hash <> v_hash THEN
      RAISE EXCEPTION 'idempotency key % was already used for a different entry', p_key USING ERRCODE = 'LG002';
    END IF;
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END IF;

  INSERT INTO ledger.postings (entry_id, line, account_kind, account_subject, direction, amount, currency)
  SELECT v_id, t.ord::integer, t.elem ->> 'kind', t.elem ->> 'subject', t.elem ->> 'direction', (t.elem ->> 'amount')::bigint, t.elem ->> 'currency'
  FROM jsonb_array_elements(p_postings) WITH ORDINALITY AS t (elem, ord)
  ORDER BY t.ord;

  -- Fail now with a clear message rather than at commit.
  PERFORM ledger.check_entry(v_id);
  RETURN QUERY SELECT v_id, true;
END
$$;

-- Permissions: the application may read, and may write only through ledger.post().
REVOKE ALL ON SCHEMA ledger FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA ledger FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ledger FROM PUBLIC;
GRANT USAGE ON SCHEMA ledger TO escrow_app;
GRANT SELECT ON ALL TABLES IN SCHEMA ledger TO escrow_app;
GRANT EXECUTE ON FUNCTION ledger.post(text, text, text, jsonb) TO escrow_app;
