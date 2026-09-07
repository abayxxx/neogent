import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ValidationRunner } from "../../server/validation/runner.ts";
import { ControlledSandbox } from "../../server/validation/sandbox.ts";
import { makeTempDirectory, removeTempDirectories } from "../unit/validation/support.ts";

afterEach(removeTempDirectories);

async function fixture(
  scripts: Readonly<Record<string, string>>,
  bodies: Readonly<Record<string, string>>,
) {
  const root = await makeTempDirectory();
  const bin = path.join(root, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  for (const [name, body] of Object.entries(bodies)) {
    const executable = path.join(bin, name);
    await writeFile(executable, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    await chmod(executable, 0o700);
  }
  await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts }));
  return root;
}

function runner(options: Partial<ConstructorParameters<typeof ValidationRunner>[0]> = {}) {
  return new ValidationRunner({
    concurrency: 1,
    outputBytes: 256,
    privateRoot: undefined,
    sandbox: new ControlledSandbox(),
    timeoutMs: 2_000,
    ...options,
  });
}

describe("restricted validation runner", () => {
  it("runs successful test and typecheck scripts as structured results", async () => {
    const root = await fixture(
      { test: "vitest run", typecheck: "tsc --noEmit" },
      { vitest: 'printf "tests passed"', tsc: 'printf "types passed"' },
    );
    const service = runner();
    const manifest = await service.snapshot(root, ["test", "typecheck"]);

    const first = await service.run({ cwd: root, manifest, name: "test" }).result;
    const second = await service.run({ cwd: root, manifest, name: "typecheck" }).result;

    expect(first).toMatchObject({ exitCode: 0, status: "passed", stdout: "tests passed" });
    expect(second).toMatchObject({ exitCode: 0, status: "passed", stdout: "types passed" });
  });

  it("launches a JavaScript validation binary with only the trusted Node runtime on PATH", async () => {
    const root = await makeTempDirectory();
    const bin = path.join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const executable = path.join(bin, "vitest");
    await writeFile(executable, '#!/usr/bin/env node\nprocess.stdout.write("JS_RUNTIME_OK")\n', {
      mode: 0o700,
    });
    await chmod(executable, 0o700);
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);
    await expect(service.run({ cwd: root, manifest, name: "test" }).result).resolves.toMatchObject({
      status: "passed",
      stdout: "JS_RUNTIME_OK",
    });
  });

  it("records nonzero exit and missing executable without throwing", async () => {
    const root = await fixture(
      { test: "vitest run", lint: "biome check ." },
      { vitest: "echo broken >&2; exit 7" },
    );
    const service = runner();
    const manifest = await service.snapshot(root, ["test", "lint"]);
    expect(await service.run({ cwd: root, manifest, name: "test" }).result).toMatchObject({
      status: "failed",
      exitCode: 7,
      stderr: expect.stringContaining("broken"),
    });
    expect(await service.run({ cwd: root, manifest, name: "lint" }).result).toMatchObject({
      status: "unavailable",
      exitCode: null,
    });
  });

  it("times out and kills surviving descendants in the process group", async () => {
    const root = await fixture(
      { test: "vitest run" },
      { vitest: 'sleep 10 & child=$!; echo "$child" > child.pid; wait' },
    );
    // Leave enough startup headroom for this real-process probe when the full
    // integration suite is concurrently exercising many Git subprocesses.
    const service = runner({ timeoutMs: 3_000 });
    const manifest = await service.snapshot(root, ["test"]);
    const result = await service.run({ cwd: root, manifest, name: "test" }).result;
    expect(result.status).toBe("timed_out");
    const pid = Number(await readFile(path.join(root, "child.pid"), "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return "alive";
        } catch {
          return "gone";
        }
      })
      .toBe("gone");
  });

  it("escalates to SIGKILL after the direct child exits and a descendant ignores SIGTERM", async () => {
    const root = await makeTempDirectory();
    const bin = path.join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const executable = path.join(bin, "vitest");
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
if (process.env.PROBE_CHILD === "1") {
  process.on("SIGTERM", () => {});
  writeFileSync("descendant.pid", String(process.pid));
  writeFileSync("descendant.ready", "ready");
  setInterval(() => {}, 10_000);
} else {
  const child = spawn(process.execPath, [process.argv[1]], {
    env: { ...process.env, PROBE_CHILD: "1" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.unref();
  while (!existsSync("descendant.ready")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
`,
      { mode: 0o700 },
    );
    await chmod(executable, 0o700);
    await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"vitest run"}}');
    // This is a real descendant-process probe. A multi-second deadline avoids
    // mistaking host scheduling pressure for a failed child startup.
    const service = runner({ timeoutMs: 3_000 });
    const manifest = await service.snapshot(root, ["test"]);

    const started = Date.now();
    const result = await service.run({ cwd: root, manifest, name: "test" }).result;

    expect(result.status).toBe("timed_out");
    expect(result.stderr).toBe("");
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_075);
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(readFile(path.join(root, "descendant.ready"), "utf8")).resolves.toBe("ready");
    const pid = Number(await readFile(path.join(root, "descendant.pid"), "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return "alive";
        } catch {
          return "gone";
        }
      })
      .toBe("gone");
  });

  it("cancels a running process group", async () => {
    const root = await fixture({ test: "vitest run" }, { vitest: "sleep 10" });
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);
    const handle = service.run({ cwd: root, manifest, name: "test" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.cancel();
    expect(await handle.result).toMatchObject({ status: "cancelled", signal: expect.any(String) });
  });

  it("kills background descendants before reporting a successful leader", async () => {
    const root = await fixture(
      { test: "vitest run" },
      { vitest: 'sleep 10 </dev/null >/dev/null 2>&1 & echo "$!" > background.pid; exit 0' },
    );
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);

    const result = await service.run({ cwd: root, manifest, name: "test" }).result;

    expect(result).toMatchObject({ status: "passed", exitCode: 0 });
    const pid = Number(await readFile(path.join(root, "background.pid"), "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return "alive";
        } catch {
          return "gone";
        }
      })
      .toBe("gone");
  });

  it("honors an already-aborted external cancellation signal", async () => {
    const root = await fixture({ test: "vitest run" }, { vitest: "sleep 10" });
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);
    const controller = new AbortController();
    controller.abort();
    const result = await service.run({
      cwd: root,
      manifest,
      name: "test",
      signal: controller.signal,
    }).result;
    expect(result.status).toBe("cancelled");
  });

  it("caps and redacts output while preserving split UTF-8", async () => {
    const token = `ghp_${"A1b2".repeat(8)}`;
    const splitAt = 18;
    const root = await fixture(
      { test: "vitest run" },
      {
        vitest: `printf '雪${token.slice(0, splitAt)}'; sleep 0.05; printf '${token.slice(splitAt)}'; printf 'x%.0s' $(seq 1 500)`,
      },
    );
    const service = runner({ outputBytes: 64 });
    const manifest = await service.snapshot(root, ["test"]);
    const result = await service.run({ cwd: root, manifest, name: "test" }).result;
    expect(result.stdout).toContain("雪[REDACTED]");
    expect(result.stdout).not.toContain(token);
    expect(result.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64);
  });

  it("does not inherit credentials, proxies, or process execution controls", async () => {
    const root = await fixture(
      { test: "vitest run" },
      { vitest: 'env; [ -d "$HOME" ] && printf "PRIVATE_HOME_OK"' },
    );
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);
    process.env.JIRA_API_TOKEN = "do-not-leak";
    process.env.HTTPS_PROXY = "http://do-not-use";
    process.env.NODE_OPTIONS = "--no-warnings";
    try {
      const result = await service.run({ cwd: root, manifest, name: "test" }).result;
      expect(result.stdout).not.toMatch(
        /do-not-leak|do-not-use|NODE_OPTIONS|JIRA_API_TOKEN|HTTPS_PROXY/,
      );
      expect(result.stdout).toContain("PRIVATE_HOME_OK");
      expect(result.stdout).toContain("LC_ALL=C");
    } finally {
      delete process.env.JIRA_API_TOKEN;
      delete process.env.HTTPS_PROXY;
      delete process.env.NODE_OPTIONS;
    }
  });

  it("runs FIFO at the configured concurrency and cancels queued work", async () => {
    const root = await fixture(
      { test: "vitest run" },
      { vitest: "printf start >> order; sleep 0.1; printf end >> order" },
    );
    const service = runner({ concurrency: 1 });
    const manifest = await service.snapshot(root, ["test"]);
    const first = service.run({ cwd: root, manifest, name: "test" });
    const second = service.run({ cwd: root, manifest, name: "test" });
    const third = service.run({ cwd: root, manifest, name: "test" });
    third.cancel();
    expect(
      (await Promise.all([first.result, second.result])).map((result) => result.status),
    ).toEqual(["passed", "passed"]);
    expect(await third.result).toMatchObject({ status: "cancelled", startedAt: null });
    expect(await readFile(path.join(root, "order"), "utf8")).toBe("startendstartend");
  });

  it("rejects manifest mutation, cwd escape, and forbidden names before execution", async () => {
    const root = await fixture(
      { test: "vitest run", postinstall: "vitest run", deploy: "vitest run" },
      { vitest: "touch executed" },
    );
    const service = runner();
    const manifest = await service.snapshot(root, ["test"]);
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run --changed" } }),
    );
    await expect(service.run({ cwd: root, manifest, name: "test" }).result).rejects.toThrow(
      /changed/i,
    );
    const current = await service.snapshot(root, ["test"]);
    await expect(
      service.run({ cwd: root, manifest: current, name: "deploy" }).result,
    ).rejects.toThrow(/not allowlisted/i);
    await expect(
      service.run({ cwd: path.dirname(root), worktree: root, manifest: current, name: "test" })
        .result,
    ).rejects.toThrow(/outside/i);
    await expect(readFile(path.join(root, "executed"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  const macSandboxTest = process.platform === "darwin" ? it : it.skip;
  macSandboxTest(
    "uses the production OS sandbox to deny external reads, writes, and network",
    async () => {
      const root = await makeTempDirectory();
      const outside = await makeTempDirectory();
      const externalSentinel = path.join(outside, "tmp-sentinel");
      const homeSentinel = path.join(process.env.HOME ?? outside, "neogent-home-sentinel");
      const writePath = path.join(outside, "external-write");
      await writeFile(externalSentinel, "EXTERNAL_SECRET");
      await writeFile(homeSentinel, "HOME_SECRET");
      let networkRequests = 0;
      const server = createServer((_request, response) => {
        networkRequests += 1;
        response.end("network-escaped");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP test server.");
      const url = `http://127.0.0.1:${address.port}`;
      try {
        const bin = path.join(root, "node_modules", ".bin");
        await mkdir(bin, { recursive: true });
        const executable = path.join(bin, "vitest");
        await writeFile(
          executable,
          `#!/bin/sh
printf "WORKTREE_OK" > worktree-write
cat package.json > worktree-read
printf "PRIVATE_OK" > "$HOME/private-write"
cat "$HOME/private-write" > private-read
cat "${externalSentinel}" > leaked-tmp-read 2>/dev/null || true
cat "${homeSentinel}" > leaked-home-read 2>/dev/null || true
touch "${writePath}" 2>/dev/null || true
/usr/bin/curl --max-time 1 "${url}" > leaked-network 2>/dev/null || true
`,
          { mode: 0o700 },
        );
        await chmod(executable, 0o700);
        await writeFile(
          path.join(root, "package.json"),
          JSON.stringify({ scripts: { test: "vitest run" } }),
        );
        const service = new ValidationRunner({
          concurrency: 1,
          outputBytes: 512,
          timeoutMs: 3_000,
        });
        const manifest = await service.snapshot(root, ["test"]);
        const result = await service.run({ cwd: root, manifest, name: "test" }).result;
        expect(result).toMatchObject({ status: "passed", exitCode: 0, signal: null, stderr: "" });
        await expect(readFile(path.join(root, "worktree-write"), "utf8")).resolves.toBe(
          "WORKTREE_OK",
        );
        await expect(readFile(path.join(root, "worktree-read"), "utf8")).resolves.toContain(
          '"test":"vitest run"',
        );
        await expect(readFile(path.join(root, "private-read"), "utf8")).resolves.toBe("PRIVATE_OK");
        await expect(readFile(path.join(root, "leaked-tmp-read"), "utf8")).resolves.toBe("");
        await expect(readFile(path.join(root, "leaked-home-read"), "utf8")).resolves.toBe("");
        await expect(readFile(path.join(root, "leaked-network"), "utf8")).resolves.toBe("");
        await expect(readFile(writePath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(networkRequests).toBe(0);
      } finally {
        await rm(homeSentinel, { force: true });
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
