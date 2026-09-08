import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const requestTokenResponseSchema = z.object({ requestToken: z.string().min(1) });

async function loadConfigModule(configPath: string) {
  vi.resetModules();
  process.env.NEOGENT_CONFIG_PATH = configPath;
  return import("../../server/config.ts");
}

afterEach(() => {
  delete process.env.NEOGENT_CONFIG_PATH;
  delete process.env.NEOGENT_NO_LISTEN;
  delete process.env.NEOGENT_SKIP_ENV_FILE;
  delete process.env.NEOGENT_STATE_DIR;
});

describe("versioned configuration round trip", () => {
  it("migrates legacy config once and writes a complete normalized v2 document", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-roundtrip-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        roots: [" /work/app ", "/work/app"],
        emails: ["Dev@Example.com", "dev@example.com"],
        scanDepth: 4,
        apiKeyEnv: "LEGACY_SELECTOR_MUST_BE_DISCARDED",
      }),
    );

    const { CONFIG_VERSION, DEFAULT_JQL, loadConfig, saveConfig } =
      await loadConfigModule(configPath);
    const migrated = await loadConfig();
    expect(migrated).toMatchObject({
      version: CONFIG_VERSION,
      roots: ["/work/app"],
      emails: ["dev@example.com"],
      jira: { jql: DEFAULT_JQL },
      automation: {
        autoCommit: false,
        autoPush: false,
        autoCreatePullRequest: false,
        autoCommentJira: false,
        autoTransitionJira: false,
      },
    });

    const saved = await saveConfig({
      jira: { baseUrl: "https://example.atlassian.net", jql: "project = APP" },
      bitbucket: { baseUrl: "https://api.bitbucket.org/2.0", workspace: "acme" },
      mappings: [
        {
          jiraProjectKey: "app",
          jiraComponent: " Backend ",
          localRepository: " /work/app ",
          bitbucketWorkspace: "acme",
          bitbucketRepository: "App",
        },
        {
          jiraProjectKey: "APP",
          jiraComponent: "backend",
          localRepository: "/work/app",
          bitbucketWorkspace: "acme",
          bitbucketRepository: "app",
        },
      ],
    });
    const persisted = JSON.parse(await readFile(configPath, "utf8"));

    expect(saved.mappings).toEqual([
      {
        jiraProjectKey: "APP",
        jiraComponent: "backend",
        localRepository: "/work/app",
        bitbucketWorkspace: "acme",
        bitbucketRepository: "app",
      },
    ]);
    expect(persisted).toEqual(saved);
    expect(JSON.stringify(persisted)).not.toContain("LEGACY_SELECTOR_MUST_BE_DISCARDED");
    expect(await loadConfig()).toEqual(saved);
    await rm(stateRoot, { recursive: true, force: true });
  });

  it("rejects conflicting mappings without writing to disk", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-roundtrip-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));
    const original = await readFile(configPath, "utf8");
    const { saveConfig } = await loadConfigModule(configPath);

    await expect(
      saveConfig({
        mappings: [
          {
            jiraProjectKey: "APP",
            localRepository: "/work/app-one",
            bitbucketWorkspace: "acme",
            bitbucketRepository: "app-one",
          },
          {
            jiraProjectKey: "app",
            localRepository: "/work/app-two",
            bitbucketWorkspace: "acme",
            bitbucketRepository: "app-two",
          },
        ],
      }),
    ).rejects.toMatchObject({ name: "ConfigValidationError" });
    await expect(
      saveConfig({
        mappings: [
          {
            jiraProjectKey: "APP",
            localRepository: "/work/app-default",
            bitbucketWorkspace: "acme",
            bitbucketRepository: "app-default",
          },
          {
            jiraProjectKey: "APP",
            jiraComponent: "backend",
            localRepository: "/work/app-backend",
            bitbucketWorkspace: "acme",
            bitbucketRepository: "app-backend",
          },
        ],
      }),
    ).rejects.toMatchObject({ name: "ConfigValidationError" });
    expect(await readFile(configPath, "utf8")).toBe(original);
    await rm(stateRoot, { recursive: true, force: true });
  });

  it("rejects unknown policy and token-like fields without writing to disk", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-roundtrip-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));
    const original = await readFile(configPath, "utf8");
    const { saveConfig } = await loadConfigModule(configPath);

    await expect(
      saveConfig({ automation: { autoCommit: false, autoMerge: true } }),
    ).rejects.toMatchObject({ name: "ConfigValidationError" });
    await expect(saveConfig({ jiraToken: "must-not-persist" })).rejects.toMatchObject({
      name: "ConfigValidationError",
    });
    expect(await readFile(configPath, "utf8")).toBe(original);
    await rm(stateRoot, { recursive: true, force: true });
  });

  it("returns typed 400 errors at the live HTTP boundary without writing", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-roundtrip-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));
    const original = await readFile(configPath, "utf8");
    vi.resetModules();
    process.env.NEOGENT_CONFIG_PATH = configPath;
    process.env.NEOGENT_STATE_DIR = path.join(stateRoot, "jobs");
    process.env.NEOGENT_NO_LISTEN = "1";
    process.env.NEOGENT_SKIP_ENV_FILE = "1";
    const { server } = await import("../../server/index.ts");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const stateResponse = await fetch(`${baseUrl}/api/state`);
      const state = await stateResponse.json();
      const stateResult = requestTokenResponseSchema.safeParse(state);
      if (!stateResult.success) throw new Error("State response did not include a request token");
      const headers = {
        "content-type": "application/json",
        origin: baseUrl,
        "x-neogent-request": "neogent-ui",
        "x-neogent-request-token": stateResult.data.requestToken,
      };
      const invalidBodies: readonly unknown[] = [
        { jiraToken: "must-not-persist" },
        { automation: { autoCommit: false, autoMerge: true } },
        {
          mappings: [
            {
              jiraProjectKey: "APP",
              localRepository: "/work/one",
              bitbucketWorkspace: "acme",
              bitbucketRepository: "one",
            },
            {
              jiraProjectKey: "app",
              localRepository: "/work/two",
              bitbucketWorkspace: "acme",
              bitbucketRepository: "two",
            },
          ],
        },
      ];

      for (const body of invalidBodies) {
        const response = await fetch(`${baseUrl}/api/config`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.any(String) });
      }
      expect(await readFile(configPath, "utf8")).toBe(original);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(stateRoot, { recursive: true, force: true });
    }
  });
});
