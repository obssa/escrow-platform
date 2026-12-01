import { migrate } from "@escrow/ledger";
import pg from "pg";
import { allMigrations } from "../src/platform/migrations.js";

/**
 * Applies pending migrations as the tables' owner, then exits: `pnpm migrate`. A deployment runs this as its own job,
 * with the owner's login given to it alone, so the serving process never holds that login (docs/02, section 5).
 *
 *   MIGRATION_DATABASE_URL=postgres://owner@host/escrow pnpm migrate
 */
const url = process.env["MIGRATION_DATABASE_URL"];
if (url === undefined || !/^postgres(ql)?:\/\//.test(url)) {
  process.stderr.write("MIGRATION_DATABASE_URL must be the owner's postgres:// address\n");
  process.exit(2);
}
const owner = new pg.Client({ connectionString: url });
await owner.connect();
try {
  const applied = await migrate(owner, allMigrations());
  process.stdout.write(`applied ${applied.length} migration(s)\n`);
} finally {
  await owner.end();
}
