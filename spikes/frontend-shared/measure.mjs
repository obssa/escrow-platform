// Measures both front-end spikes the same way. Run from the repository root:
//   node spikes/frontend-shared/measure.mjs
// Builds each app, starts it, and loads the deal page in a real browser on an emulated slow phone
// connection. Writes spikes/frontend-shared/results.json. On Windows set PW_CHANNEL=msedge.
import { execSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";

const root = new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const RUNS = 3;
// Chrome DevTools' "Slow 3G": 400 ms round trip, 400 kbit/s each way. And a phone four times slower than this computer.
const SLOW_3G = { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 };
const CPU_SLOWDOWN = 4;
const MARKER = "spike-server-only-7f3a";

const apps = [
  {
    name: "React Router 8.5.2",
    dir: "spikes/frontend-rr",
    port: 3101,
    client: "build/client",
    start: ["node_modules/@react-router/serve/bin.cjs", "./build/server/index.js"],
  },
  { name: "TanStack Start 1.169.7", dir: "spikes/frontend-tss", port: 3102, client: "dist/client", start: ["serve.mjs"] },
];

const files = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const time = (command, cwd, env = {}) => {
  const began = Date.now();
  execSync(command, { cwd, stdio: "pipe", env: { ...process.env, ...env } });
  return (Date.now() - began) / 1000;
};

function serve(app) {
  const child = spawn(process.execPath, app.start, {
    cwd: join(root, app.dir),
    env: { ...process.env, PORT: String(app.port), NODE_ENV: "production" },
    stdio: "ignore",
  });
  return child;
}

async function waitUp(port) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`nothing listening on ${port}`);
}

/** A fresh slow phone: a new browser context with the network and the processor slowed down. */
async function slowPhone(browser, javaScript = true) {
  const context = await browser.newContext({ javaScriptEnabled: javaScript, viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", SLOW_3G);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
  return { context, page };
}

/** True once React has attached itself to the first button, which is when a tap starts to do anything. */
const hydrated = (page) =>
  page.evaluate(() => {
    const button = document.querySelector("[data-point=price] button");
    return button !== null && Object.keys(button).some((key) => key.startsWith("__reactProps"));
  });

/** Loads the deal page on the slow phone and goes through the agreement once the page is ready. */
async function journey(browser, port, id) {
  const { context, page } = await slowPhone(browser);
  const scripts = new Map();
  page.on("response", async (response) => {
    if (response.request().resourceType() === "script" && !scripts.has(response.url())) {
      try {
        scripts.set(response.url(), gzipSync(await response.body()).length);
      } catch {}
    }
  });

  const began = Date.now();
  await page.goto(`http://127.0.0.1:${port}/deals/${id}`, { waitUntil: "commit" });
  await page.locator("h1").waitFor();
  const contentShown = (Date.now() - began) / 1000;
  while (!(await hydrated(page))) {
    if (Date.now() - began > 90_000) throw new Error("the page never became ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const ready = (Date.now() - began) / 1000;

  for (const point of ["price", "item", "deadline", "release", "problem", "safety"]) {
    await page.locator(`[data-point=${point}] button`).click();
    await page.locator(`[data-point=${point}][data-done=true]`).waitFor({ timeout: 60_000 });
  }
  await page.locator("button.accept:not([disabled])").click();
  await page.getByRole("status").waitFor({ timeout: 60_000 });
  const accepted = (Date.now() - began) / 1000;

  await context.close();
  return { contentShown, ready, accepted, scriptKbGzip: [...scripts.values()].reduce((a, b) => a + b, 0) / 1024, scriptFiles: scripts.size };
}

/** Taps the first point the moment it appears, then waits. Does that one early tap ever take effect? */
async function earlyTap(browser, port, id) {
  const { context, page } = await slowPhone(browser);
  await page.goto(`http://127.0.0.1:${port}/deals/${id}`, { waitUntil: "commit" });
  await page.locator("[data-point=price] button").click();
  const worked = await page
    .locator("[data-point=price][data-done=true]")
    .waitFor({ timeout: 20_000 })
    .then(
      () => true,
      () => false,
    );
  await context.close();
  return worked;
}

async function withoutJavaScript(browser, port, id) {
  try {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/deals/${id}`);
    await page.locator("[data-point=price] button").click();
    await page.locator("[data-point=price][data-done=true]").waitFor({ timeout: 5_000 });
    await context.close();
    return true;
  } catch {
    return false;
  }
}

const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
const results = [];
for (const app of apps) {
  const cwd = join(root, app.dir);
  const result = { name: app.name };

  result.buildSeconds = time("corepack pnpm build", cwd);
  const clientFiles = files(join(cwd, app.client));
  result.clientJsKbGzipAllFiles = clientFiles.filter((f) => f.endsWith(".js")).reduce((sum, f) => sum + gzipSync(readFileSync(f)).length, 0) / 1024;
  result.serverCodeInBrowserFiles = clientFiles.some((f) => readFileSync(f, "utf8").includes(MARKER));
  result.typecheckSeconds = time("corepack pnpm check:types", cwd);

  const server = serve(app);
  try {
    await waitUp(app.port);
    const html = await (await fetch(`http://127.0.0.1:${app.port}/deals/html-check`)).text();
    result.serverRendered = html.includes("Samsung Galaxy A54");
    result.serverCodeInHtml = html.includes(MARKER);
    result.worksWithoutJavaScript = await withoutJavaScript(browser, app.port, "nojs");
    const runs = [];
    for (let n = 0; n < RUNS; n += 1) runs.push(await journey(browser, app.port, `run-${n}`));
    result.earlyTapTakesEffect = await earlyTap(browser, app.port, "early-tap");
    result.runs = runs;
    for (const key of ["contentShown", "ready", "accepted", "scriptKbGzip", "scriptFiles"]) result[`median_${key}`] = median(runs.map((r) => r[key]));
  } finally {
    server.kill();
  }
  results.push(result);
  console.log(JSON.stringify(result));
}
await browser.close();
writeFileSync(
  new URL("./results.json", import.meta.url),
  `${JSON.stringify({ conditions: { network: "Slow 3G (400 ms, 400 kbit/s)", cpuSlowdown: CPU_SLOWDOWN, viewport: "360x740", runs: RUNS }, results }, null, 2)}\n`,
);
