import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Queryable, text } from "./post.js";

/**
 * A small migration runner. Each migration is a plain SQL file that runs once, in its own transaction.
 * A migration that has been applied is never edited: a changed file is refused.
 */

export interface Migration {
  /** The file name, for example "0001_ledger.sql". Migrations run in the order of their ids. */
  readonly id: string;
  readonly sql: string;
}

export const LEDGER_MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

export function loadMigrations(dir: string = LEDGER_MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ id: name, sql: readFileSync(join(dir, name), "utf8") }));
}

/** The same file gives the same checksum on every operating system. */
export function checksum(sql: string): string {
  return createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
}

// Any fixed number: two runners started together wait for each other instead of both applying.
const LOCK_ID = 721_730_01;

/**
 * Applies the migrations that have not run yet and returns their ids.
 *
 * `db` must be one dedicated connection (not a pool), connected as the role that will own the tables.
 */
export async function migrate(db: Queryable, migrations: readonly Migration[]): Promise<string[]> {
  const applied: string[] = [];
  await db.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        id text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const done = await db.query("SELECT id, checksum FROM public.schema_migrations");
    const known = new Map(done.rows.map((row) => [text(row, "id"), text(row, "checksum")]));

    for (const migration of [...migrations].sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id))) {
      const sum = checksum(migration.sql);
      const previous = known.get(migration.id);
      if (previous !== undefined) {
        if (previous !== sum) throw new Error(`migration ${migration.id} was changed after it was applied`);
        continue;
      }
      await db.query("BEGIN");
      try {
        await db.query(migration.sql);
        await db.query("INSERT INTO public.schema_migrations (id, checksum) VALUES ($1, $2)", [migration.id, sum]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
      applied.push(migration.id);
    }
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
  return applied;
}
