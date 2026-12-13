import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "@agent-control-stack/vercel-bridge-contract": fileURLToPath(
        new URL("./packages/vercel-bridge-contract/src/index.ts", import.meta.url)
      ),
      "@agent-control-stack/moa-orchestrator": fileURLToPath(
        new URL("./packages/moa-orchestrator/src/index.ts", import.meta.url)
      ),
      "@agent-control-stack/mission-control-contract": fileURLToPath(
        new URL("./packages/mission-control-contract/src/index.ts", import.meta.url)
      ),
      "@agent-control-stack/black-box-recorder": fileURLToPath(
        new URL("./packages/black-box-recorder/src/index.ts", import.meta.url)
      ),
      "@agent-control-stack/procedural-learning": fileURLToPath(
        new URL("./packages/procedural-learning/src/index.ts", import.meta.url)
      )
    }
  },
  test: {
    // Keep SQLite-heavy integration suites responsive on large-core hosts;
    // unconstrained worker fan-out starves child-process fixtures and makes
    // the 5s default expire before their assertions run.
    maxWorkers: 4,
    testTimeout: 15_000,
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "apps/mission-control-web/src/**/*.test.tsx",
      "harness/**/*.test.ts",
      "evals/**/*.test.ts",
      "tests/**/*.test.ts"
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "json"],
      include: ["packages/**/*.ts", "apps/**/*.ts", "harness/**/*.ts", "evals/**/*.ts"],
      exclude: ["**/*.test.ts", "**/*.test-support.ts", "**/dist/**", "**/*.d.ts", "**/cli.ts"],
      thresholds: { statements: 75, branches: 70, functions: 85, lines: 75 }
    }
  }
});
