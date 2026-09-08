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

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run build && npm start",
    env: {
      NODE_ENV: "production",
      NEOGENT_STATE_DIR: path.join(tmpdir(), `neogent-e2e-state-${port}`),
      PORT: String(port),
    },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    url: baseURL,
  },
});
