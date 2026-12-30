import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react()],
  // Keep in sync with tsconfig.json `paths` and vite.config.ts.
  resolve: { alias: [{ find: /^@\//, replacement: fileURLToPath(new URL("./src/", import.meta.url)) }] },
  define: {
    "process.env.NODE_ENV": JSON.stringify("test"),
  },
  test: {
    // Leave capacity for the Vite coordinator and DOM updates so worker
    // processes do not starve ordinary async waits on small CI runners.
    maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
    // Node 25+ defines its own localStorage, undefined without a backing file,
    // which hides the jsdom one that components and tests rely on.
    execArgv: ["--no-experimental-webstorage"],
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.ts"],
    coverage: {
      // This fixture was test-local before the suite was split. Keep it out of
      // production coverage while retaining the pre-existing source universe.
      exclude: ["src/testing/modelSettingsDialog.tsx"],
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      reportsDirectory: "./coverage",
      // Baseline measured 2026-08-31: ~46.6% stmts / 39.9% branch / 43.7%
      // funcs / 51.1% lines. Thresholds sit a few points below that so
      // normal coverage noise doesn't break CI, while still catching a
      // real regression. Raise them as coverage improves.
      thresholds: {
        statements: 40,
        branches: 35,
        functions: 35,
        lines: 45,
      },
    },
  },
});
