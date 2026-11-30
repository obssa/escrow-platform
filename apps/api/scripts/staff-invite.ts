import { inviteCommand } from "../src/staff/invite-command.js";

/** See src/staff/invite-command.ts. */
process.exitCode = await inviteCommand(process.argv.slice(2), process.env, (line) => console.log(line));
