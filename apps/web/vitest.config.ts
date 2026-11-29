import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["app/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // The screens themselves are covered by the browser tests in e2e/.
      include: ["app/lib/**/*.ts"],
      exclude: ["app/**/*.test.ts"],
      reporter: ["text-summary", "json-summary"],
      thresholds: { lines: 95, functions: 95, branches: 95, statements: 95 },
    },
  },
});
