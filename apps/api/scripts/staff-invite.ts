import { inviteCommand } from "../src/staff/invite-command.js";

/**
 * See src/staff/invite-command.ts. The one-time link is shown on the operator's own terminal, which is the point of the
 * command: it is written straight to the terminal, never to a log.
 */
process.exitCode = await inviteCommand(process.argv.slice(2), process.env, (line) =>
  process.stdout.write(`${line}
`),
);
