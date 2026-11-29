import { defineConfig, devices } from "@playwright/test";
import { WEB_URL } from "./e2e/stack.js";

// Browser tests of the real system. On Windows set PW_CHANNEL=msedge to use the installed Edge.
const channel = process.env["PW_CHANNEL"];

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/stack.ts",
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env["CI"] ? "github" : "list",
  use: { baseURL: WEB_URL, ...(channel ? { channel } : {}) },
  projects: [
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 360, height: 740 }, ...(channel ? { channel } : {}) } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, ...(channel ? { channel } : {}) } },
  ],
});
