import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Starts one real PostgreSQL for the whole run. Needs Docker.
    globalSetup: ["../../packages/ledger/test/global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/index.ts", "src/main.ts"],
      reporter: ["text-summary", "json-summary"],
      // API code moves money. These floors only ever go up.
      thresholds: { lines: 95, functions: 95, branches: 95, statements: 95 },
    },
  },
});
