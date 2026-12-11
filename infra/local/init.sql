-- Local development only. Runs once, when the database container is first created.
--
-- The application connects as escrow_api, which is only a member of escrow_app: it can read the
-- ledger and call ledger.post(), and nothing more. Migrations run as escrow_owner.
CREATE ROLE escrow_app NOLOGIN;
CREATE ROLE escrow_api LOGIN PASSWORD 'local-app' IN ROLE escrow_app;
-- The audit log's check has its own login: only escrow_audit may run it. On a volume made before this, run these three
-- lines once by hand.
CREATE ROLE escrow_audit NOLOGIN;
CREATE ROLE escrow_check LOGIN PASSWORD 'local-check' IN ROLE escrow_audit;
GRANT CONNECT ON DATABASE escrow TO escrow_audit;
-- The API sets this inside its own transactions; set for the database, it also covers any session opened by hand, the
-- owner's included. On a volume made before this line, run it once by hand.
ALTER DATABASE escrow SET idle_in_transaction_session_timeout = '30s';
-- The API's own login: a statement outside a transaction is cut after 30 s (inside one, the API sets 15 s itself). Not
-- for the owner, whose migrations may take longer. On a volume made before this line, run it once by hand.
ALTER ROLE escrow_api SET statement_timeout = '30s';

-- Only the roles that need this database may connect to it. Roles are server-wide, so without this a
-- login made for another database on the same server could reach this one's ledger function.
REVOKE CONNECT ON DATABASE escrow FROM PUBLIC;
GRANT CONNECT ON DATABASE escrow TO escrow_app, escrow_owner;
