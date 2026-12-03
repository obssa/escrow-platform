import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/index.ts"],
      reporter: ["text-summary", "json-summary"],
      // What integrators run against money. These floors only ever go up.
      thresholds: { lines: 95, functions: 95, branches: 95, statements: 95 },
    },
  },
});
