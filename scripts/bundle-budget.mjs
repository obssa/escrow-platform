// The first page's JavaScript, against its budget (docs/02, section 9: initial JavaScript under 150 KB compressed, so a
// page loads in under 3 s on a slow 3G phone). Reads the web app's build: for every route, the scripts a browser must
// load before the page works when it is opened directly (the route manifest, the entry, and the modules of the route and
// of each route above it, with what they import), compressed with gzip as a server would send them.
//
//   node scripts/bundle-budget.mjs [build/client directory]
//
// Run by `pnpm check:bundle`, which builds the web app first. Fails when any route is over budget.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const BUDGET_BYTES = 150 * 1024;
const client = process.argv[2] ?? "apps/web/build/client";
const assets = join(client, "assets");

const manifestFile = readdirSync(assets).find((name) => /^manifest-[\w-]+\.js$/.test(name));
if (manifestFile === undefined) {
  console.error(`No route manifest in ${assets}: build the web app first.`);
  process.exit(1);
}
const text = readFileSync(join(assets, manifestFile), "utf8");
const manifest = JSON.parse(text.slice(text.indexOf("=") + 1).replace(/;\s*$/, ""));

const sizes = new Map();
const gzipped = (path) => {
  if (!sizes.has(path)) sizes.set(path, gzipSync(readFileSync(join(client, path)), { level: 9 }).length);
  return sizes.get(path);
};

const rows = [];
for (const route of Object.values(manifest.routes)) {
  const files = new Set([`/assets/${manifestFile}`, manifest.entry.module, ...manifest.entry.imports]);
  for (let at = route; at !== undefined; at = manifest.routes[at.parentId]) {
    if (at.module !== undefined) files.add(at.module);
    for (const imported of at.imports ?? []) files.add(imported);
  }
  const bytes = [...files].reduce((sum, file) => sum + gzipped(file), 0);
  rows.push({ route: route.id, kb: (bytes / 1024).toFixed(1), over: bytes > BUDGET_BYTES });
}
rows.sort((a, b) => Number(b.kb) - Number(a.kb));
console.table(rows.slice(0, 10));
const over = rows.filter((row) => row.over);
if (over.length > 0) {
  console.error(`Over the ${BUDGET_BYTES / 1024} KB budget: ${over.map((row) => `${row.route} (${row.kb} KB)`).join(", ")}`);
  process.exit(1);
}
console.log(`Every one of ${rows.length} routes loads at most ${rows[0]?.kb} KB of compressed JavaScript first (budget ${BUDGET_BYTES / 1024} KB).`);
