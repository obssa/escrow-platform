// Checks every text and background token pair against WCAG 2.2 AA (4.5:1) in both themes.
// Run: node scripts/contrast.mjs   (add --markdown to print a table for the docs)
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../prototype/styles/tokens.css", import.meta.url), "utf8");

function block(selector) {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const vars = {};
  for (const m of css.slice(open, close).matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) vars[m[1]] = m[2];
  return vars;
}

const light = block(":root {");
const dark = { ...light, ...block(':root[data-theme="dark"] {') };

const channel = (v) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// [text token, background token, where it is used]
const pairs = [
  ["text", "bg", "Body text on the page"],
  ["text", "surface", "Body text on cards"],
  ["text-2", "bg", "Secondary text on the page"],
  ["text-2", "surface", "Secondary text on cards"],
  ["text-2", "surface-2", "Secondary text on tinted areas"],
  ["text-3", "surface", "Labels and hints on cards"],
  ["text-3", "bg", "Labels and hints on the page"],
  ["on-primary", "primary", "Main button"],
  ["primary", "surface", "Links and ghost buttons"],
  ["primary", "primary-soft", "Selected items"],
  ["text", "primary-soft", "Plain-words block"],
  ["held", "held-soft", "Held status"],
  ["ok", "ok-soft", "Released status"],
  ["danger", "danger-soft", "Frozen status"],
  ["info", "info-soft", "Waiting status"],
  ["text-2", "muted-soft", "Neutral status"],
  ["text", "held-soft", "Warning banner text"],
  ["text", "danger-soft", "Danger banner text"],
  ["text", "info-soft", "Info banner text"],
  ["text", "ok-soft", "Success banner text"],
  ["surface", "danger", "Danger button"],
  ["nav-text", "nav-bg", "Navigation and hero text"],
  ["nav-text-2", "nav-bg", "Navigation secondary text"],
  ["nav-text", "nav-active", "Current navigation item"],
  ["nav-bg", "nav-accent", "Accent button on navy"],
  ["nav-accent", "nav-bg", "Eyebrow on navy"],
];

const markdown = process.argv.includes("--markdown");
let failures = 0;
if (markdown) console.log("| Use | Text | Background | Light | Dark |\n|---|---|---|---|---|");
for (const [fg, bg, use] of pairs) {
  const results = [light, dark].map((t) => ratio(t[fg], t[bg]));
  const bad = results.some((r) => r < 4.5);
  if (bad) failures++;
  const fmt = (r) => `${r.toFixed(2)}${r < 4.5 ? " FAIL" : ""}`;
  if (markdown) console.log(`| ${use} | \`--${fg}\` | \`--${bg}\` | ${fmt(results[0])} | ${fmt(results[1])} |`);
  else console.log(`${bad ? "FAIL" : "ok  "}  ${fmt(results[0]).padEnd(11)} ${fmt(results[1]).padEnd(11)} --${fg} on --${bg}  (${use})`);
}
if (failures) {
  console.error(`\n${failures} pair(s) below 4.5:1`);
  process.exit(1);
}
if (!markdown) console.log(`\nAll ${pairs.length} pairs pass 4.5:1 in light and dark.`);
