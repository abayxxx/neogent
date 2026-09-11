import { describe, expect, it } from "vitest";
import { runWorktreeValidations, scanPatchForSecrets } from "../../../server/v2/validation.ts";

describe("v2 Patch Validation & Secret Scan", () => {
  it("passes clean diff without secrets", () => {
    const patch = [
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "+export function authenticate(user: string): boolean {",
      "+  return user.length > 0;",
      "+}",
    ].join("\n");

    const result = scanPatchForSecrets(patch);
    expect(result.clean).toBe(true);
    expect(result.detectedKeys).toEqual([]);
  });

  it("detects sensitive tokens in added patch lines without echoing values", () => {
    const awsToken = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const patchWithAws = `+const AWS_KEY = '${awsToken}';`;
    const res1 = scanPatchForSecrets(patchWithAws);
    expect(res1.clean).toBe(false);
    expect(res1.detectedKeys).toContain("AWS Access Key");

    const ghToken = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_");
    const patchWithGh = `+const ghToken = '${ghToken}';`;
    const res2 = scanPatchForSecrets(patchWithGh);
    expect(res2.clean).toBe(false);
    expect(res2.detectedKeys).toContain("GitHub Token");

    const slackToken = ["xoxb", "123456789012", "123456789012", "abcdefghijklmnopqrstuvwxyz"].join(
      "-",
    );
    const patchWithSlack = `+const slackToken = '${slackToken}';`;
    const res3 = scanPatchForSecrets(patchWithSlack);
    expect(res3.clean).toBe(false);
    expect(res3.detectedKeys).toContain("Slack Token");

    const jiraToken = ["ATATT3xFfGF0", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
    const patchWithAtlassian = `+const jiraToken = '${jiraToken}';`;
    const res4 = scanPatchForSecrets(patchWithAtlassian);
    expect(res4.clean).toBe(false);
    expect(res4.detectedKeys).toContain("Atlassian API Token");

    const apiKeyToken = ["abcdef0123456789", "abcdef0123456789"].join("");
    const patchWithKeyAssignment = `+const api_key = "${apiKeyToken}";`;
    const res5 = scanPatchForSecrets(patchWithKeyAssignment);
    expect(res5.clean).toBe(false);
    expect(res5.detectedKeys).toContain("Generic API Key assignment");

    const privKey = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const patchWithPrivateKey = `+${privKey}`;
    const res6 = scanPatchForSecrets(patchWithPrivateKey);
    expect(res6.clean).toBe(false);
    expect(res6.detectedKeys).toContain("Private Key");
  });

  it("ignores removed lines (starting with '-') when scanning secrets", () => {
    const awsToken = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const patchRemovedSecret = `-const AWS_KEY = '${awsToken}';`;
    const res = scanPatchForSecrets(patchRemovedSecret);
    expect(res.clean).toBe(true);
  });

  it("runs configured validation commands in worktree", async () => {
    const mockExecutor = async (cmd: string, args: string[], cwd: string) => {
      if (cmd === "fail") {
        return { stdout: "", stderr: "Validation failed", exitCode: 1 };
      }
      return { stdout: `Validated in ${cwd} with ${args.join(" ")}`, stderr: "", exitCode: 0 };
    };

    const results = await runWorktreeValidations(
      "/tmp/worktree",
      ["npm test", "npm run typecheck", "fail check"],
      mockExecutor,
    );

    expect(results).toHaveLength(3);
    expect(results[0].passed).toBe(true);
    expect(results[0].exitCode).toBe(0);
    expect(results[1].passed).toBe(true);
    expect(results[2].passed).toBe(false);
    expect(results[2].exitCode).toBe(1);
    expect(results[2].output).toContain("Validation failed");

    // Empty commands array returns empty list
    expect(await runWorktreeValidations("/tmp", [])).toEqual([]);

    // Default executor with real command and whitespace command
    const defaultResults = await runWorktreeValidations(process.cwd(), [
      "   ",
      "node -v",
      "nonexistent_command_xyz",
    ]);
    expect(defaultResults).toHaveLength(2);
    expect(defaultResults[0].passed).toBe(true);
    expect(defaultResults[1].passed).toBe(false);
  });
});
