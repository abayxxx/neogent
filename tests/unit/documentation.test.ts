import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { configFileSchema } from "../../server/request-schemas.ts";

const root = new URL("../../", import.meta.url);

async function text(file: string): Promise<string> {
  return readFile(new URL(file, root), "utf8");
}

describe("release documentation", () => {
  it("documents every protected action and keeps automation manual by default", async () => {
    const readme = await text("README.md");
    for (const action of [
      "Commit changes",
      "Push branch",
      "Create pull request",
      "Comment on Jira",
      "Transition Jira issue",
    ]) {
      expect(readme).toContain(action);
    }
    expect(readme).toMatch(/`false` by default/i);
    expect(readme).toMatch(/read.only summaries.*existing Bitbucket Cloud pull requests/is);
  });

  it("documents credential, privacy, recovery, and Cloud-only boundaries", async () => {
    const [readme, security] = await Promise.all([text("README.md"), text("SECURITY.md")]);
    for (const value of [
      "JIRA_EMAIL",
      "JIRA_API_TOKEN",
      "BITBUCKET_USERNAME",
      "BITBUCKET_APP_PASSWORD",
      "Codex CLI",
      "Claude Code",
      "worktree",
      "prompt injection",
      "Jira Cloud",
      "Bitbucket Cloud",
    ]) {
      expect(`${readme}\n${security}`).toContain(value);
    }
    expect(readme).toMatch(/does not receive or manage.*OAuth token/is);
    expect(security).toMatch(/privately|private/i);
  });

  it("keeps environment and configuration examples parseable and placeholder-only", async () => {
    const [environment, example] = await Promise.all([
      text(".env.example"),
      text("neogent.config.example.json"),
    ]);
    expect(environment).not.toMatch(/^(?!\s*#)[A-Z][A-Z0-9_]+=.+$/m);
    expect(environment).toContain("JIRA_API_TOKEN=");
    expect(environment).toContain("BITBUCKET_APP_PASSWORD=");

    const parsed = configFileSchema.parse(JSON.parse(example));
    expect(Object.values(parsed.automation).every((enabled) => !enabled)).toBe(true);
    expect(parsed.jira.baseUrl).toBe("https://your-site.atlassian.net");
    expect(parsed.bitbucket.workspace).toBe("your-workspace");
  });
});
