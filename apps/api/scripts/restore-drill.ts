import { execFileSync } from "node:child_process";
import { migrate } from "@escrow/ledger";
import pg from "pg";
import { allMigrations } from "../src/platform/migrations.js";

/**
 * The restore drill (docs/07, R2 gate; docs/03, section 9). Runs the logical-restore procedure for real, on two
 * throwaway PostgreSQL servers in Docker, and says whether the audit log came through whole:
 *
 *   pnpm drill:restore
 *
 * The old server is migrated, given sealed and unsealed records, and made to count further than a new server would
 * (as a server that has run for a while). Then the procedure's five steps, as docs/03 writes them: verify and write down
 * the head and the next transaction id; copy whole with pg_dump -Fc and the roles with pg_dumpall --roles-only, into an
 * empty database; see the gap; close it with audit.advance_xid; verify and compare the head. Last, a record written on
 * the new server must be sealed after the copied ones. Needs Docker. Leaves nothing behind.
 */

const IMAGE = "postgres:18.7-alpine";
const PASSWORD = "drill-only";
const run = Date.now().toString(36);
const names = { old: `restore-drill-old-${run}`, new: `restore-drill-new-${run}` } as const;
const steps: string[] = [];

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

function say(line: string): void {
  steps.push(line);
  console.log(line);
}

async function server(name: string): Promise<{ readonly uri: string }> {
  docker("run", "-d", "--name", name, "-e", `POSTGRES_PASSWORD=${PASSWORD}`, "-p", "127.0.0.1::5432", IMAGE);
  const port = docker("port", name, "5432/tcp").trim().split(":").pop();
  for (let tries = 0; tries < 120; tries += 1) {
    try {
      // Ready only once the start-up server has gone and the real one listens.
      docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      const probe = new pg.Client({ connectionString: `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres` });
      await probe.connect();
      await probe.end();
      return { uri: `postgres://postgres:${PASSWORD}@127.0.0.1:${port}` };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`${name} did not start`);
}

async function connect(uri: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: uri });
  await client.connect();
  return client;
}

async function one<T>(client: pg.Client, sql: string): Promise<T> {
  return (await client.query(sql)).rows[0] as T;
}

const record = (client: pg.Client, by: string) =>
  client.query("INSERT INTO app.switch_events (name, is_on, changed_by, at) VALUES ('payouts_paused', false, $1, now())", [by]);

async function main(): Promise<void> {
  const failures: string[] = [];
  const check = (ok: boolean, what: string): void => {
    say(`${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failures.push(what);
  };
  try {
    const [oldServer, newServer] = await Promise.all([server(names.old), server(names.new)]);

    // The old server: migrated, records sealed, two left unsealed, and counted further than a new server.
    const admin = await connect(`${oldServer.uri}/postgres`);
    await admin.query("CREATE DATABASE escrow");
    await admin.end();
    const old = await connect(`${oldServer.uri}/escrow`);
    await migrate(old, allMigrations());
    for (let n = 0; n < 20; n += 1) await record(old, `before_${n}`);
    await old.query("SELECT audit.seal(1000)");
    const ahead = await one<{ next: string }>(old, "SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS next");
    await old.query(`CALL audit.advance_xid('${BigInt(ahead.next) + 30_000n}')`);
    await record(old, "unsealed_1");
    await record(old, "unsealed_2");

    // (1) Verify, and write down the head and the next transaction id.
    const verifiedOld = (await old.query("SELECT * FROM audit.verify()")).rows;
    check(verifiedOld.length === 0, "(1) the old server's log verifies");
    const head = await one<{ hash: string; seals: string }>(old, "SELECT hash, seals::text FROM audit.head");
    const oldNext = (await one<{ next: string }>(old, "SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS next")).next;
    say(`     head ${head.hash.slice(0, 16)}… after ${head.seals} seals; next transaction id ${oldNext}`);
    await old.end();

    // (2) Copied whole: the roles, then pg_dump -Fc of the database, restored into an empty one with no migrations.
    const roles = docker("exec", names.old, "pg_dumpall", "-U", "postgres", "--roles-only")
      .split("\n")
      .filter((line) => /\bescrow_/.test(line))
      .join("\n");
    docker("exec", names.old, "pg_dump", "-U", "postgres", "-Fc", "-f", "/tmp/escrow.dump", "escrow");
    const local = `restore-drill-${run}.dump`;
    docker("cp", `${names.old}:/tmp/escrow.dump`, local);
    docker("cp", local, `${names.new}:/tmp/escrow.dump`);
    execFileSync(process.platform === "win32" ? "cmd" : "rm", process.platform === "win32" ? ["/c", "del", local] : [local]);
    const fresh = await connect(`${newServer.uri}/postgres`);
    for (const line of roles.split("\n").filter((l) => l.trim() !== "")) await fresh.query(line);
    await fresh.query("CREATE DATABASE escrow");
    await fresh.end();
    docker("exec", names.new, "pg_restore", "-U", "postgres", "-d", "escrow", "/tmp/escrow.dump");
    say("     (2) restored whole into an empty database, roles first");

    // (3) The gap, the target and any sequence behind.
    const copy = await connect(`${newServer.uri}/escrow`);
    const before = await one<{ gap: string; target: string; behind: string[] }>(
      copy,
      `SELECT gap::text, target::text, behind FROM audit.restore_state('${oldNext}')`,
    );
    say(`     (3) gap ${before.gap} transaction ids, target ${before.target}, sequences behind: ${before.behind.join(", ") || "none"}`);
    check(BigInt(before.gap) > 0n, "(3) the new server starts behind the copy, as expected");
    check(before.behind.length === 0, "(3) no id sequence is behind its table");
    check(BigInt(before.target) === BigInt(oldNext) - 1n, "(3) the target is the old server's last transaction id");

    // (4) Closed with the procedure (as on a managed server).
    const began = Date.now();
    await copy.query("SET synchronous_commit = off");
    await copy.query(`CALL audit.advance_xid('${oldNext}')`);
    say(`     (4) closed in ${((Date.now() - began) / 1000).toFixed(1)} s`);

    // (5) No gap, the log verifies, and the head is the one written down.
    const after = await one<{ gap: string }>(copy, `SELECT gap::text FROM audit.restore_state('${oldNext}')`);
    check(after.gap === "0", "(5) no gap left");
    check((await copy.query("SELECT * FROM audit.verify()")).rows.length === 0, "(5) the copy's log verifies");
    const copiedHead = await one<{ hash: string; seals: string }>(copy, "SELECT hash, seals::text FROM audit.head");
    check(copiedHead.hash === head.hash && copiedHead.seals === head.seals, "(5) the head matches what was written down");

    // Afterwards: the copied unsealed records, then a new one, sealed in that order, and the log still whole.
    await record(copy, "after_restore");
    let sealed = 0;
    for (let round = 0; round < 50 && sealed < 3; round += 1) sealed += (await one<{ n: number }>(copy, "SELECT audit.seal(1000) AS n")).n;
    const order = (
      await copy.query(
        "SELECT e.changed_by FROM audit.seals s JOIN app.switch_events e ON e.id = s.row_id WHERE e.changed_by IN ('unsealed_1', 'unsealed_2', 'after_restore') ORDER BY s.id",
      )
    ).rows.map((row) => row.changed_by as string);
    check(order.join(",") === "unsealed_1,unsealed_2,after_restore", "afterwards, the copied unsealed records and then a new one are sealed in order");
    check((await copy.query("SELECT * FROM audit.verify()")).rows.length === 0, "afterwards, the log still verifies");
    await copy.end();
  } finally {
    for (const name of Object.values(names))
      try {
        docker("rm", "-f", "-v", name);
      } catch {
        // Not started.
      }
  }
  say(failures.length === 0 ? "The restore drill passed." : `The restore drill FAILED: ${failures.length} check(s).`);
  if (failures.length > 0) process.exitCode = 1;
}

await main();
