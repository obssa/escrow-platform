-- Fix from the independent review of #22 (29 Nov 2026). See docs/money-review.md.
--
-- Money collected for a deal but not used was owed back from one shared account, `unallocated_receipts`,
-- which keeps no running balance. A return for one payment could then use money owed for another, and the
-- ledger would not refuse it. Each such payment now has its own account, `owed_back:<payment_id>`, with a
-- running balance that may never go below zero, so the ledger itself refuses to give back more than that
-- payment brought in.
--
-- `unallocated_receipts` stays for money that arrives matching no payment at all. Entries already written
-- stay as they are (the ledger is append-only); only test data exists before this migration.

INSERT INTO ledger.account_kinds (kind, normal_side, per_subject, tracked, customer_liability) VALUES
  ('owed_back', 'credit', true, true, true);
