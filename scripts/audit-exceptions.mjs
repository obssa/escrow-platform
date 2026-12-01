// Fails when an advisory the dependency audit lets pass has no end date, or its date has passed (pnpm-workspace.yaml).
// An exception is for a few days, while a fix becomes old enough to install; this keeps one from being forgotten.
import { readFileSync } from "node:fs";

const text = readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8");
const today = new Date().toISOString().slice(0, 10);
const problems = [];
let count = 0;
for (const line of text.split(/\r?\n/)) {
  const advisory = line.match(/^\s*-\s*(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})\b(.*)$/);
  if (advisory === null) continue;
  count += 1;
  const until = advisory[2].match(/#\s*until (\d{4}-\d{2}-\d{2})\b/);
  if (until === null) problems.push(`${advisory[1]} has no "# until YYYY-MM-DD"`);
  else if (until[1] < today) problems.push(`${advisory[1]} was to be gone by ${until[1]}: install the fix and remove it`);
}
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`${count} audit exception(s), all within their dates`);
