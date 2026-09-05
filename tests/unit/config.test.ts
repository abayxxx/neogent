import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

async function loadConfigModule(configPath: string) {
  vi.resetModules();
  process.env.NEOGENT_CONFIG_PATH = configPath;
  return import("../../server/config.ts");
}

afterEach(() => {
  delete process.env.NEOGENT_CONFIG_PATH;
});

describe("config persistence", () => {
  it("falls back to defaults when the config file is not JSON", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(configPath, "not-json");

    const { DEFAULT_CONFIG, loadConfig } = await loadConfigModule(configPath);
    await expect(loadConfig()).resolves.toEqual(DEFAULT_CONFIG);

    await rm(stateRoot, { recursive: true, force: true });
  });

  it("falls back to defaults when persisted provider settings are invalid", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        roots: ["/tmp/work"],
        emails: ["dev@example.com"],
        provider: "unknown",
        baseUrl: "http://169.254.169.254/latest",
      }),
    );

    const { DEFAULT_CONFIG, loadConfig } = await loadConfigModule(configPath);
    await expect(loadConfig()).resolves.toEqual(DEFAULT_CONFIG);

    await rm(stateRoot, { recursive: true, force: true });
  });

  it("normalizes and clamps saved configuration", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    await writeFile(configPath, JSON.stringify({ roots: [], emails: [] }));

    const { saveConfig } = await loadConfigModule(configPath);
    const saved = await saveConfig({
      roots: [" /repo-a ", "/repo-a", ""],
      emails: [" Dev@Example.com ", "dev@example.com"],
      excludePaths: [" dist/ ", "dist/", ""],
      scanDepth: 99,
    });

    expect(saved.roots).toEqual(["/repo-a"]);
    expect(saved.emails).toEqual(["dev@example.com"]);
    expect(saved.excludePaths).toContain("dist/");
    expect(saved.excludePaths.filter((value) => value === "dist/")).toHaveLength(1);
    expect(saved.scanDepth).toBe(4);

    await rm(stateRoot, { recursive: true, force: true });
  });

  it("uses deterministic integration defaults and bounded scan settings", async () => {
    const stateRoot = await mkdtemp(path.join(tmpdir(), "neogent-config-"));
    const configPath = path.join(stateRoot, "neogent.config.json");
    const { DEFAULT_CONFIG, DEFAULT_JQL } = await loadConfigModule(configPath);

    expect(DEFAULT_CONFIG.jira.jql).toBe(DEFAULT_JQL);
    expect(DEFAULT_CONFIG.scanDepth).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_CONFIG.scanDepth).toBeLessThanOrEqual(4);
    expect(DEFAULT_CONFIG.mappings).toEqual([]);
    expect(DEFAULT_CONFIG.agentBackend).toEqual({ kind: "codex-cli", executable: "codex" });
    await rm(stateRoot, { recursive: true, force: true });
  });
});
