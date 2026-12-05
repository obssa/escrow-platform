-- Limits shared by every process of the service (R6; docs/adr/0009-shared-limits.md). A count of requests per limit,
-- partition and window. Unlogged: a crash of the database forgets the counts, which lets at most one window's worth
-- through again; nothing here is a record of anything.

CREATE UNLOGGED TABLE app.rate_counts (
  -- The limit's name and the partition: an address (an IPv6 address by its /64) or a key's id.
  bucket text NOT NULL CHECK (length(bucket) BETWEEN 1 AND 200),
  -- The window's start, in seconds since 1970: a multiple of the limit's window.
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits >= 1),
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX rate_counts_window ON app.rate_counts (window_start);

GRANT SELECT, INSERT, UPDATE (hits), DELETE ON app.rate_counts TO escrow_app;
