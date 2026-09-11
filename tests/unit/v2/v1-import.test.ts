import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadJiraBinding } from "../../../server/v2/jira-binding.ts";
import { applyV1Import, previewV1Settings, V1ImportError } from "../../../server/v2/v1-import.ts";

describe("v2 Non-secret V1 Settings Import", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-v1-import-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("previews non-secret configuration from v1 config file", async () => {
    const configPath = path.join(tempDir, "neogent.config.json");
    const v1Config = {
      version: 1,
      roots: ["/Users/dev/code"],
      jira: {
        baseUrl: "https://mycorp.atlassian.net",
      },
      bitbucket: {
        workspace: "mycorp-ws",
      },
      mappings: [
        {
          jiraProjectKey: "PROJ",
          jiraComponent: "backend",
          localRepository: "/Users/dev/code/proj",
        },
        {
          jiraProjectKey: "CORE",
          localRepository: "/Users/dev/code/core",
        },
      ],
      agentBackend: {
        kind: "codex-cli",
        executable: "codex",
      },
    };
    await writeFile(configPath, JSON.stringify(v1Config, null, 2));

    const preview = await previewV1Settings(configPath);
    expect(preview.configPath).toBe(configPath);
    expect(preview.jiraBaseUrl).toBe("https://mycorp.atlassian.net");
    expect(preview.bitbucketWorkspace).toBe("mycorp-ws");
    expect(preview.projectKeys).toEqual(["PROJ", "CORE"]);
    expect(preview.components).toEqual(["backend"]);
  });

  it("fails closed when config path is invalid or corrupted", async () => {
    await expect(previewV1Settings(path.join(tempDir, "nonexistent.json"))).rejects.toThrow(
      V1ImportError,
    );

    const corruptPath = path.join(tempDir, "corrupt.json");
    await writeFile(corruptPath, "{ invalid json");
    await expect(previewV1Settings(corruptPath)).rejects.toThrow(V1ImportError);
  });

  it("applies previewed non-secret settings into .neogent/binding.json", async () => {
    const preview = {
      configPath: "/tmp/neogent.config.json",
      projectKeys: ["PROJ", "ALPHA"],
      components: ["api"],
    };

    const saved = await applyV1Import(tempDir, preview);
    expect(saved.projectKeys).toEqual(["PROJ", "ALPHA"]);

    const loaded = await loadJiraBinding(tempDir);
    expect(loaded?.projectKeys).toEqual(["PROJ", "ALPHA"]);
    expect(loaded?.components).toEqual(["api"]);
  });

  it("fails closed when preview contains zero project keys", async () => {
    const emptyPreview = {
      configPath: "/tmp/empty.json",
      projectKeys: [],
      components: [],
    };
    await expect(applyV1Import(tempDir, emptyPreview)).rejects.toThrow(V1ImportError);
  });
});
