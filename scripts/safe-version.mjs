// Prints the newest stable version of each package that has been public for at least 8 days,
// which is what the 7-day release-age rule in pnpm-workspace.yaml will accept.
// Run: node scripts/safe-version.mjs typescript vitest
import { execSync } from "node:child_process";

const cutoff = Date.now() - 8 * 24 * 60 * 60 * 1000;
for (const name of process.argv.slice(2)) {
  const times = JSON.parse(execSync(`npm view ${name} time --json`, { encoding: "utf8" }));
  const best = Object.entries(times)
    .filter(([version, date]) => /^\d+\.\d+\.\d+$/.test(version) && new Date(date).getTime() < cutoff)
    .sort((a, b) => new Date(b[1]) - new Date(a[1]))[0];
  console.log(`${name} ${best[0]} (${best[1].slice(0, 10)})`);
}
