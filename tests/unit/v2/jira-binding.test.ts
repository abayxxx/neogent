import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertIssueMatchesBinding,
  extractProjectKeyFromIssueKey,
  JiraBindingError,
  loadJiraBinding,
  saveJiraBinding,
  validateIssueBinding,
} from "../../../server/v2/jira-binding.ts";

describe("v2 Jira Project Binding", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-jira-binding-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("extracts project key from issue key", () => {
    expect(extractProjectKeyFromIssueKey("PROJ-1234")).toBe("PROJ");
    expect(extractProjectKeyFromIssueKey("core-56")).toBe("CORE");
    expect(extractProjectKeyFromIssueKey("SINGLEKEY")).toBe("SINGLEKEY");
  });

  it("returns null when no binding exists", async () => {
    const binding = await loadJiraBinding(tempDir);
    expect(binding).toBeNull();
  });

  it("saves and loads explicit binding with project keys, components, and labels", async () => {
    await saveJiraBinding(tempDir, {
      projectKeys: ["PROJ", "CORE"],
      components: ["auth", "billing"],
      labels: ["backend"],
    });

    const loaded = await loadJiraBinding(tempDir);
    expect(loaded).toEqual({
      projectKeys: ["PROJ", "CORE"],
      components: ["auth", "billing"],
      labels: ["backend"],
    });
  });

  it("fails closed when issue has no binding configured", () => {
    const result = validateIssueBinding({ key: "PROJ-1" }, null);
    expect(result.matched).toBe(false);
    expect(result.reason).toContain("no explicit Jira project binding configured");

    expect(() => assertIssueMatchesBinding({ key: "PROJ-1" }, null)).toThrow(JiraBindingError);
  });

  it("fails closed when issue project key is not in binding", () => {
    const binding = { projectKeys: ["PROJ"] };
    const result = validateIssueBinding({ key: "OTHER-10" }, binding);
    expect(result.matched).toBe(false);
    expect(result.reason).toContain("not in the confirmed allowed project keys");

    expect(() => assertIssueMatchesBinding({ key: "OTHER-10" }, binding)).toThrow(JiraBindingError);
  });

  it("matches issue with allowed project key", () => {
    const binding = { projectKeys: ["PROJ", "CORE"] };
    const result = validateIssueBinding({ key: "proj-42" }, binding);
    expect(result.matched).toBe(true);
    expect(() => assertIssueMatchesBinding({ key: "proj-42" }, binding)).not.toThrow();
  });

  it("validates component filter when specified", () => {
    const binding = { projectKeys: ["PROJ"], components: ["backend", "api"] };

    // Mismatched component
    const mismatch = validateIssueBinding(
      { key: "PROJ-1", components: ["frontend", "docs"] },
      binding,
    );
    expect(mismatch.matched).toBe(false);
    expect(mismatch.reason).toContain("components");

    // Matching component
    const match = validateIssueBinding({ key: "PROJ-1", components: ["Frontend", "API"] }, binding);
    expect(match.matched).toBe(true);
  });

  it("validates labels filter when specified", () => {
    const binding = { projectKeys: ["PROJ"], labels: ["security"] };

    const mismatch = validateIssueBinding({ key: "PROJ-1", labels: ["perf"] }, binding);
    expect(mismatch.matched).toBe(false);

    const match = validateIssueBinding({ key: "PROJ-1", labels: ["perf", "Security"] }, binding);
    expect(match.matched).toBe(true);
  });

  it("validates custom fields when specified", () => {
    const binding = {
      projectKeys: ["PROJ"],
      customFields: { customfield_10010: "Squad-A" },
    };

    const mismatch = validateIssueBinding(
      { key: "PROJ-1", customFields: { customfield_10010: "Squad-B" } },
      binding,
    );
    expect(mismatch.matched).toBe(false);

    const match = validateIssueBinding(
      { key: "PROJ-1", customFields: { customfield_10010: "Squad-A" } },
      binding,
    );
    expect(match.matched).toBe(true);
  });

  it("throws JiraBindingError when binding file contains invalid JSON or schema", async () => {
    const fs = await import("node:fs/promises");
    const dir = path.join(tempDir, ".neogent");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "binding.json"), '{"projectKeys": []}'); // min(1) violation

    await expect(loadJiraBinding(tempDir)).rejects.toThrow(JiraBindingError);
  });

  it("throws JiraBindingError when saving invalid binding schema", async () => {
    // @ts-expect-error Testing invalid runtime input
    await expect(saveJiraBinding(tempDir, { projectKeys: [] })).rejects.toThrow(JiraBindingError);
  });
});
