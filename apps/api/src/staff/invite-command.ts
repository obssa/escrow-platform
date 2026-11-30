import { parseArgs } from "node:util";
import pg from "pg";
import { STAFF_ROLES, type StaffRole } from "../http/auth.js";
import { readConfig } from "../runtime/config.js";
import { inviteStaff, STAFF_LIMITS } from "./staff-flow.js";

/**
 * Invites a staff member from the server itself (docs/adr/0005-sign-in.md, section 4). This is how the first
 * administrator is made: nobody can sign in to the back office before them. It prints a one-time link to the back
 * office, valid 24 hours, on which they make their passkey. Give it to them in person or over a channel you trust.
 *
 *   pnpm --filter @escrow/api staff:invite --name "Full Name" --role administrator
 */

const USAGE = `Usage: staff:invite --name "Full Name" --role <${STAFF_ROLES.join("|")}>`;

export async function inviteCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  print: (line: string) => void,
): Promise<number> {
  let args: { name?: string | undefined; role?: string | undefined };
  try {
    args = parseArgs({ args: [...argv], options: { name: { type: "string" }, role: { type: "string" } }, strict: true }).values;
  } catch {
    print(USAGE);
    return 2;
  }
  const role = STAFF_ROLES.find((known) => known === args.role);
  if (args.name === undefined || role === undefined) {
    print(USAGE);
    return 2;
  }
  const config = readConfig(env);
  if (!config.ok) {
    for (const problem of config.error) print(problem);
    return 1;
  }
  const pool = new pg.Pool({ connectionString: config.value.databaseUrl, max: 1 });
  try {
    const made = await inviteStaff({ pool, mode: config.value.mode, now: () => Date.now() }, { name: args.name, role: role as StaffRole, by: "server" });
    if (!made.ok) {
      print("The name must be 1 to 100 characters.");
      return 2;
    }
    print(`Invited ${args.name.trim()} as ${role}. This link works once, for ${STAFF_LIMITS.inviteHours} hours:`);
    // In the fragment, which browsers never send to a server: the invitation is in no request line and no access log.
    print(`${config.value.staffPasskeyOrigin}/enrol#invite=${made.value.invite}`);
    return 0;
  } finally {
    await pool.end();
  }
}
