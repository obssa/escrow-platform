-- A person sends a payout or refund again after fixing what stopped it. See docs/03-domain-and-money.md, section 3.4.
--
-- 1. After a transfer has really failed, the provider may keep answering its reference with that failure, so a
--    new attempt needs a new reference. The payout or refund keeps its id (and its ledger history); the reference
--    given to the provider is its id until a person requeues it after a failure, and a new one from then on.
--    The old reference is checked with the provider first: a requeue is refused while the provider may still make
--    the old transfer, so the same money can never go out twice.
ALTER TABLE app.payouts ADD COLUMN retry_reference uuid UNIQUE;
ALTER TABLE app.refunds ADD COLUMN retry_reference uuid UNIQUE;

-- 2. Why a person changed a payout or refund, as a short code. Never free text, which could hold personal data.
ALTER TABLE app.payout_events ADD COLUMN reason text CHECK (reason ~ '^[A-Z_]{1,40}$');
ALTER TABLE app.refund_events ADD COLUMN reason text CHECK (reason ~ '^[A-Z_]{1,40}$');

-- 3. When the latest request to the provider whose outcome we never learned was made (an outage, a cut-off call,
--    a crash between recording a send and hearing back). Such a request may still be made by the provider for a
--    while, so a refusal of a later resend is booked as a failure only once that time is safely past. A definite
--    answer from the provider clears it. Fix from the independent review of #26.
ALTER TABLE app.payouts ADD COLUMN unanswered_at timestamptz;
ALTER TABLE app.refunds ADD COLUMN unanswered_at timestamptz;

-- 4. A database that recorded money owed back before migration 0011 keeps it in the shared account, where the
--    returns of 0011 onwards cannot reach it. Only test data can be in that state (live mode cannot be configured
--    yet), so stop here with a clear message instead of failing returns one by one later.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ledger.entries e JOIN ledger.postings p ON p.entry_id = e.id
     WHERE e.event = 'unmatched_payment' AND p.account_kind = 'unallocated_receipts'
  ) THEN
    RAISE EXCEPTION 'this database holds money owed back from before migration 0011; it can only be test data: reset it (docker compose -f infra/local/compose.yaml down -v, then pnpm sandbox:db)';
  END IF;
END
$$;
