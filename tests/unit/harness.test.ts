import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

async function createRepo(): Promise<string> {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "neogent-harness-"));
  await execFileAsync("git", ["init"], { cwd: repoRoot });
  return repoRoot;
}

describe("quality harness", () => {
  it("lints the entire repository", async () => {
    const packageJson = JSON.parse(await readFile(path.resolve("package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.lint).toBe("biome check .");
  });

  it("verifies v2 executable and test:e2e entry", async () => {
    const packageJson = JSON.parse(await readFile(path.resolve("package.json"), "utf8")) as {
      bin?: Record<string, string>;
      scripts?: Record<string, string>;
    };

    expect(packageJson.bin?.neogent).toBe("./bin/neogent.mjs");
    expect(packageJson.scripts?.["test:e2e"]).toContain("tests/integration/tui-process.test.ts");
  });

  it("enforces coverage thresholds per file and measures external contracts", async () => {
    const configSource = await readFile(path.resolve("vitest.config.ts"), "utf8");

    expect(configSource).toContain('"shared/contracts.ts"');
    expect(configSource).toMatch(/thresholds:\s*{\s*perFile:\s*true,/);
  });

  it("flags tracked secret-shaped files without echoing the secret", async () => {
    const repoRoot = await createRepo();
    const secretFile = path.join(repoRoot, ".env.example");
    const generatedSecret = ["sk-or", "v1-sensitive-looking-token-value"].join("-");
    await writeFile(secretFile, `OPENROUTER_API_KEY=${generatedSecret}\n`);
    await execFileAsync("git", ["add", ".env.example"], { cwd: repoRoot });

    await expect(
      execFileAsync(process.execPath, [path.resolve("scripts/scan-secrets.mjs")], {
        cwd: repoRoot,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining(".env.example"),
    });

    await rm(repoRoot, { recursive: true, force: true });
  });

  it.each([
    ["GitHub", ["ghp", "abcdefghijklmnopqrstuvwxyz1234567890"].join("_")],
    ["npm", ["npm", "abcdefghijklmnopqrstuvwxyz1234567890"].join("_")],
    ["Slack", ["xoxb", "123456789012-123456789012-abcdefghijklmnopqrstu"].join("-")],
    ["Google", ["AIza", "abcdefghijklmnopqrstuvwxyz123456789"].join("")],
    ["GitLab", ["glpat", "abcdefghijklmnopqrst"].join("-")],
    ["Atlassian", ["ATATT3xFfGF0", "abcdefghijklmnopqrstuvwxyz123456"].join("")],
    ["generic assignment", ["DATABASE_PASSWORD=", "correct-horse-battery-staple"].join("")],
  ])("detects %s credentials without printing their value", async (_family, credential) => {
    const repoRoot = await createRepo();
    const secretFile = path.join(repoRoot, "credential.txt");

    try {
      await writeFile(secretFile, `${credential}\n`);
      await execFileAsync("git", ["add", "credential.txt"], { cwd: repoRoot });

      const scan = execFileAsync(process.execPath, [path.resolve("scripts/scan-secrets.mjs")], {
        cwd: repoRoot,
      });
      await expect(scan).rejects.toMatchObject({
        stderr: expect.stringContaining("credential.txt"),
      });
      await expect(scan).rejects.toMatchObject({
        stderr: expect.not.stringContaining(credential),
      });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("ignores placeholder files and gitignored working files", async () => {
    const repoRoot = await createRepo();
    await writeFile(path.join(repoRoot, ".gitignore"), ".env\n");
    await writeFile(path.join(repoRoot, ".env.example"), "OPENROUTER_API_KEY=\n");
    await mkdir(path.join(repoRoot, "config"), { recursive: true });
    const ignoredSecret = ["sk-or", "v1-live-but-ignored"].join("-");
    await writeFile(path.join(repoRoot, ".env"), `OPENROUTER_API_KEY=${ignoredSecret}\n`);
    await writeFile(path.join(repoRoot, "config", "README.md"), "safe placeholder");
    await execFileAsync("git", ["add", ".gitignore", ".env.example", "config/README.md"], {
      cwd: repoRoot,
    });

    const result = await execFileAsync(
      process.execPath,
      [path.resolve("scripts/scan-secrets.mjs")],
      {
        cwd: repoRoot,
      },
    );

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    await rm(repoRoot, { recursive: true, force: true });
  });
});
