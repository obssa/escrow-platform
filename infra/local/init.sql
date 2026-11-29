-- Local development only. Runs once, when the database container is first created.
--
-- The application connects as escrow_api, which is only a member of escrow_app: it can read the
-- ledger and call ledger.post(), and nothing more. Migrations run as escrow_owner.
CREATE ROLE escrow_app NOLOGIN;
CREATE ROLE escrow_api LOGIN PASSWORD 'local-app' IN ROLE escrow_app;

-- Only the roles that need this database may connect to it. Roles are server-wide, so without this a
-- login made for another database on the same server could reach this one's ledger function.
REVOKE CONNECT ON DATABASE escrow FROM PUBLIC;
GRANT CONNECT ON DATABASE escrow TO escrow_app, escrow_owner;
