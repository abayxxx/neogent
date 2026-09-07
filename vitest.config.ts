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
          hookTimeout: 20_000,
          testTimeout: 20_000,
        },
      },
    ],
    coverage: {
      exclude: ["tests/**"],
      include: [
        "shared/contracts.ts",
        "server/jobs/**/*.ts",
        "server/config.ts",
        "server/http-security.ts",
        "server/integrations/**/*.ts",
        "server/providers.ts",
        "server/request-schemas.ts",
        "server/validation/**/*.ts",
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
