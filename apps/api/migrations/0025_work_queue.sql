-- The back office's work queue. See docs/03-domain-and-money.md, section 9, and docs/04.
--
-- Messages for people (a payout waiting for approval, a dispute in review, money that could not be used...) are
-- outbox rows the worker never takes. Staff see them as a queue, by role, and mark each handled with a note. Every
-- handling is kept here, rows only added; the outbox row is marked done in the same transaction.

CREATE TABLE app.work_handled (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  outbox_id uuid NOT NULL UNIQUE REFERENCES app.outbox (id),
  staff_id text NOT NULL CHECK (length(staff_id) BETWEEN 1 AND 100),
  staff_role text NOT NULL CHECK (length(staff_role) BETWEEN 1 AND 50),
  -- What was done, in the staff member's words. Never shown to customers; may name them, so never logged.
  note text NOT NULL CHECK (length(note) BETWEEN 1 AND 2000),
  at timestamptz NOT NULL
);

-- The queue: open messages for people, oldest first.
CREATE INDEX outbox_for_people ON app.outbox (topic, created_at) WHERE done_at IS NULL;

GRANT SELECT, INSERT ON app.work_handled TO escrow_app;
