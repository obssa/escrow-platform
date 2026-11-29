import { defineConfig } from "@playwright/test";

// PW_CHANNEL=msedge uses the browser already installed on a Windows machine. CI installs Chromium.
export default defineConfig({
  testDir: "tests/prototype",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    channel: process.env.PW_CHANNEL || undefined,
  },
  webServer: {
    command: "node scripts/serve.mjs prototype 4173",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
  },
  projects: [
    { name: "phone", use: { viewport: { width: 360, height: 780 } } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
});
