import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";

let server: Server;
let stateRoot = "";
let baseUrl = "";

test.beforeAll(async () => {
  stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-browser-"));
  const configPath = path.join(stateRoot, "neogent.config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      roots: [stateRoot],
      emails: ["developer@example.com"],
      provider: "ollama",
      model: "local-test-model",
    }),
  );
  process.env.NEOGENT_CONFIG_PATH = configPath;
  process.env.NEOGENT_STATE_DIR = path.join(stateRoot, "state");
  process.env.NEOGENT_NO_LISTEN = "1";
  process.env.NEOGENT_SKIP_ENV_FILE = "1";
  process.env.NODE_ENV = "production";

  ({ server } = await import("../../server/index.ts"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  await rm(stateRoot, { recursive: true, force: true });
});

test("loads the production UI and authenticates its automatic scan request", async ({ page }) => {
  // Given the production build served by the live application server
  let scanRequests: readonly string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/scan")) {
      scanRequests = [...scanRequests, request.headers()["x-neogent-request-token"] ?? ""];
    }
  });

  // When the report screen loads and performs its initial scan
  await page.goto(baseUrl);
  await expect(page.getByRole("heading", { name: "neogent" })).toBeVisible();
  await expect(page.getByText("Pick a period and generate a report.")).toBeVisible();

  // Then the browser used the process request token without exposing it in the DOM
  await expect.poll(() => scanRequests.length).toBeGreaterThan(0);
  expect(scanRequests[0]).toMatch(/^[a-f0-9]{64}$/);
  await expect(page.locator("body")).not.toContainText(scanRequests[0] ?? "unreachable-token");
});
