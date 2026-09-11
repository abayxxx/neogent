import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/security/**/*.test.ts", "tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          hookTimeout: 30_000,
          testTimeout: 30_000,
          // Process-group and OS-sandbox tests are intentionally serialized to avoid
          // CPU starvation creating false timeout results on local/CI runners.
          maxWorkers: 1,
        },
      },
    ],
    coverage: {
      exclude: ["tests/**"],
      include: [
        "shared/contracts.ts",
        "server/agents/**/*.ts",
        "server/classification/**/*.ts",
        "server/jobs/**/*.ts",
        "server/config.ts",
        "server/http-security.ts",
        "server/http/**/*.ts",
        "server/integrations/**/*.ts",
        "server/orchestration/action-chain.ts",
        "server/orchestration/action-executor.ts",
        "server/orchestration/chain-coordinator.ts",
        "server/orchestration/default-api.ts",
        "server/orchestration/events.ts",
        "server/orchestration/router.ts",
        "server/actions/git-commit.ts",
        "server/providers.ts",
        "server/request-schemas.ts",
        "server/security/**/*.ts",
        "server/summaries/**/*.ts",
        "server/validation/**/*.ts",
        "server/v2/**/*.ts",
        "server/workspaces/**/*.ts",
      ],
      provider: "v8",
      reporter: ["text", "json-summary"],
      thresholds: {
        perFile: true,
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
    testTimeout: 10_000,
  },
});
