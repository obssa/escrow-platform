import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../test/db.js";
import { checksum, loadMigrations, migrate } from "./migrate.js";

describe("the migration runner", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await freshDatabase({ migrated: false });
  });
  afterAll(async () => {
    await db.close();
  });

  const tableExists = async (name: string): Promise<boolean> => {
    const result = await db.owner.query("SELECT to_regclass($1) IS NOT NULL AS found", [name]);
    return result.rows[0].found === true;
  };

  it("finds the SQL files in order", () => {
    const found = loadMigrations();
    expect(found.map((m) => m.id)).toEqual([...found.map((m) => m.id)].sort());
    expect(found[0]?.id).toBe("0001_ledger.sql");
    expect(found[0]?.sql).toContain("CREATE SCHEMA ledger");
  });

  it("gives the same checksum whatever the line endings", () => {
    expect(checksum("a\nb\n")).toBe(checksum("a\r\nb\r\n"));
    expect(checksum("a\nb\n")).not.toBe(checksum("a\nc\n"));
  });

  it("applies each migration once, even when two runners start together", async () => {
    const second = new pg.Client({ connectionString: db.ownerUri });
    await second.connect();
    try {
      const [first, other] = await Promise.all([migrate(db.owner, loadMigrations()), migrate(second, loadMigrations())]);
      expect([...first, ...other]).toEqual(loadMigrations().map((m) => m.id));
    } finally {
      await second.end();
    }
    expect(await tableExists("ledger.entries")).toBe(true);
    expect(await migrate(db.owner, loadMigrations())).toEqual([]);
  });

  it("runs new migrations in the order of their ids, whatever order they are given in", async () => {
    const applied = await migrate(db.owner, [
      { id: "9003_b.sql", sql: "CREATE TABLE public.b (a_id integer REFERENCES public.a (id))" },
      { id: "9002_a.sql", sql: "CREATE TABLE public.a (id integer PRIMARY KEY)" },
    ]);
    expect(applied).toEqual(["9002_a.sql", "9003_b.sql"]);
  });

  it("refuses a migration that was changed after it was applied", async () => {
    const changed = [{ id: "9002_a.sql", sql: "CREATE TABLE public.a (id bigint PRIMARY KEY)" }];
    await expect(migrate(db.owner, changed)).rejects.toThrow("migration 9002_a.sql was changed after it was applied");
  });

  it("leaves nothing behind when a migration fails part way", async () => {
    const bad = [{ id: "9004_bad.sql", sql: "CREATE TABLE public.half_done (id integer); SELECT 1 / 0;" }];
    await expect(migrate(db.owner, bad)).rejects.toThrow();
    expect(await tableExists("public.half_done")).toBe(false);
    const recorded = await db.owner.query("SELECT 1 FROM public.schema_migrations WHERE id = '9004_bad.sql'");
    expect(recorded.rows).toEqual([]);
    // The lock was released, so the runner still works afterwards.
    expect(await migrate(db.owner, loadMigrations())).toEqual([]);
  });
});
