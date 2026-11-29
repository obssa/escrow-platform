// Prints the highest stable version of each package that has been public for at least 8 days,
// which is what the 7-day release-age rule in pnpm-workspace.yaml will accept.
// Run: node scripts/safe-version.mjs typescript vitest
//
// "Highest" means by version number, not by date: a project that also patches an older line
// (for example a backport release) can publish an old version after a newer one.
import { execSync } from "node:child_process";

const cutoff = Date.now() - 8 * 24 * 60 * 60 * 1000;
const parts = (version) => version.split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

for (const name of process.argv.slice(2)) {
  const times = JSON.parse(execSync(`npm view ${name} time --json`, { encoding: "utf8" }));
  const eligible = Object.entries(times).filter(([version, date]) => /^\d+\.\d+\.\d+$/.test(version) && new Date(date).getTime() < cutoff);
  if (eligible.length === 0) {
    console.log(`${name}: no stable version is old enough yet`);
    continue;
  }
  const [version, date] = eligible.reduce((best, entry) => (newer(entry[0], best[0]) ? entry : best));
  console.log(`${name} ${version} (${date.slice(0, 10)})`);
}
