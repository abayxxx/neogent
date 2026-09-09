import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const hostname = "127.0.0.1";

async function allocateEphemeralPort(): Promise<number> {
  const server = createServer();

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, hostname, resolve);
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Could not allocate an ephemeral port for Playwright");
    }

    return address.port;
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  }
}

const inheritedPort = Number(process.env.NEOGENT_E2E_PORT);
const port =
  Number.isInteger(inheritedPort) && inheritedPort > 0
    ? inheritedPort
    : await allocateEphemeralPort();
process.env.NEOGENT_E2E_PORT = String(port);
const baseURL = `http://${hostname}:${port}`;
const isolatedRoot = await mkdtemp(
  path.join(await realpath(tmpdir()), "neogent-playwright-release-"),
);
const isolatedHome = path.join(isolatedRoot, "home");
await mkdir(isolatedHome, { mode: 0o700 });
process.env.NEOGENT_E2E_ISOLATED_ROOT = isolatedRoot;

export default defineConfig({
  testDir: "./tests/e2e",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  timeout: 30_000,
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run build && npm start",
    env: {
      HOME: isolatedHome,
      NODE_ENV: "production",
      NEOGENT_CONFIG_PATH: path.join(isolatedRoot, "neogent.config.json"),
      NEOGENT_SKIP_ENV_FILE: "1",
      NEOGENT_STATE_DIR: path.join(isolatedRoot, "state"),
      PORT: String(port),
    },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    url: baseURL,
  },
});
