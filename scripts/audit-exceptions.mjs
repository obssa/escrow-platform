// Fails when an advisory the dependency audit lets pass has no end date, or its date has passed (pnpm-workspace.yaml).
// An exception is for a few days, while a fix becomes old enough to install; this keeps one from being forgotten.
// Every entry under auditConfig counts, of any kind (GHSA, CVE), and each must be on its own line with its date.
import { readFileSync } from "node:fs";

const lines = readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8").split(/\r?\n/);
const today = new Date().toISOString().slice(0, 10);
const problems = [];
let count = 0;
const start = lines.findIndex((line) => /^auditConfig\s*:/.test(line));
if (start >= 0) {
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const body = line.replace(/#.*$/, "");
    if (/\[\s*\S/.test(body)) problems.push(`write each audit exception on its own line, with its date: ${line.trim()}`);
    const entry = line.match(/^\s*-\s*([^\s#]+)(.*)$/);
    if (entry === null) continue;
    count += 1;
    const until = entry[2].match(/#\s*until (\d{4}-\d{2}-\d{2})\b/);
    if (until === null) problems.push(`${entry[1]} has no "# until YYYY-MM-DD"`);
    else if (until[1] < today) problems.push(`${entry[1]} was to be gone by ${until[1]}: install the fix and remove it`);
  }
}
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`${count} audit exception(s), all within their dates`);
