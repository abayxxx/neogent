import { describe, expect, it } from "vitest";
import { ClaudeBackend, formatClaudeJsonLine } from "../../../server/v2/backends/claude.ts";
import { CodexBackend, formatCodexJsonLine } from "../../../server/v2/backends/codex.ts";
import { NineRouterBackend } from "../../../server/v2/backends/nine-router.ts";
import { isVersionInRange, parseSemVer } from "../../../server/v2/backends/version.ts";
import { buildContextSnapshot } from "../../../server/v2/context.ts";
import { AgentEventHub } from "../../../server/v2/events.ts";
import type { V2JiraTask } from "../../../server/v2/jira.ts";

describe("v2 Coding Agent Backends", () => {
  const dummyTask: V2JiraTask = {
    id: "1",
    key: "PROJ-10",
    projectKey: "PROJ",
    summary: "Add auth tokens",
    description: "Acceptance Criteria: Must use tokens.",
    issueType: "Feature",
    status: "Open",
    components: [],
    labels: [],
    subtasks: [],
    comments: [],
  };

  it("parses SemVer and checks pinned ranges correctly", () => {
    expect(parseSemVer("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemVer("codex version 0.5.2-beta")).toEqual({ major: 0, minor: 5, patch: 2 });
    expect(parseSemVer("invalid")).toBeNull();

    const range = { min: "0.1.0", max: "2.0.0" };
    expect(isVersionInRange("0.1.0", range)).toBe(true);
    expect(isVersionInRange("1.5.0", range)).toBe(true);
    expect(isVersionInRange("2.0.0", range)).toBe(true);
    expect(isVersionInRange("0.0.9", range)).toBe(false);
    expect(isVersionInRange("2.0.1", range)).toBe(false);
  });

  describe("CodexBackend", () => {
    it("reports missing_executable when probe fails", async () => {
      const backend = new CodexBackend({
        probeExecutor: async () => ({ stdout: "", stderr: "command not found: codex" }),
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("missing_executable");
    });

    it("reports incompatible_version when version is outside pinned range", async () => {
      const backend = new CodexBackend({
        probeExecutor: async (_cmd, args) => {
          if (args[0] === "--version") return { stdout: "codex 0.0.5", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("incompatible_version");
    });

    it("reports logged_out when auth status is not logged in", async () => {
      const backend = new CodexBackend({
        probeExecutor: async (_cmd, args) => {
          if (args[0] === "--version") return { stdout: "codex 1.0.0", stderr: "" };
          if (args[0] === "auth") return { stdout: "Not logged in", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("logged_out");
    });

    it("reports ready when version and auth are valid", async () => {
      const backend = new CodexBackend({
        probeExecutor: async (_cmd, args) => {
          if (args[0] === "--version") return { stdout: "codex 1.2.0", stderr: "" };
          if (args[0] === "auth") return { stdout: "Logged in as user@test.com", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("ready");
      expect(status.modelCapability).toBe("interactive");
    });

    it("bridges mid-run clarification question to event hub during execution", async () => {
      const backend = new CodexBackend();
      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(
        { ...dummyTask, description: "NEED_CLARIFICATION for auth strategy." },
        [],
        [],
      );

      // Listen for question and answer it
      eventHub.subscribe((e) => {
        if (e.type === "question") {
          setTimeout(() => {
            eventHub.answerQuestion(e.questionId, "JWT Bearer");
          }, 5);
        }
      });

      const result = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });

      expect(result.success).toBe(true);
      expect(result.patchPreview).toContain("--- a/src/index.ts");
    });

    it("handles aborted signal and custom runner", async () => {
      const backend = new CodexBackend({
        runner: async () => ({ success: true, summary: "Custom runner executed" }),
      });
      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(dummyTask, [], []);

      const customRes = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });
      expect(customRes.summary).toBe("Custom runner executed");

      const defaultBackend = new CodexBackend();
      const controller = new AbortController();
      controller.abort();
      const abortedRes = await defaultBackend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
        signal: controller.signal,
      });
      expect(abortedRes.success).toBe(false);
      expect(abortedRes.summary).toContain("cancelled before starting");
    });

    it("executes via spawnExecutor and formats JSON lines", async () => {
      expect(
        formatCodexJsonLine(
          '{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}',
        ),
      ).toContain("hello");
      expect(
        formatCodexJsonLine(
          '{"type":"item.started","item":{"type":"file_change","changes":[{"path":"a.txt"}]}}',
        ),
      ).toContain("a.txt");
      expect(
        formatCodexJsonLine(
          '{"type":"item.started","item":{"type":"command_execution","command":"ls -la"}}',
        ),
      ).toContain("$ ls -la");
      expect(
        formatCodexJsonLine(
          '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
        ),
      ).toContain("tokens: 10 in, 5 out");
      expect(formatCodexJsonLine("hook: SessionStart")).toBeUndefined();
      expect(formatCodexJsonLine("random output")).toBe("random output\n");

      const tokens: string[] = [];
      const backend = new CodexBackend({
        spawnExecutor: async (_cmd, _args, _cwd, onStdout, onStderr) => {
          onStdout('{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}\n');
          onStderr("warning line\n");
        },
      });

      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(dummyTask, [], []);
      const res = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
        onToken: (t) => tokens.push(t),
      });

      expect(res.success).toBe(true);
      expect(tokens.some((t) => t.includes("Done"))).toBe(true);

      // Failing spawnExecutor
      const failingBackend = new CodexBackend({
        spawnExecutor: async () => {
          throw new Error("Codex crashed");
        },
      });
      const failRes = await failingBackend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });
      expect(failRes.success).toBe(false);
      expect(failRes.error).toContain("Codex crashed");
    });
  });

  describe("ClaudeBackend", () => {
    it("reports missing_executable when probe fails", async () => {
      const backend = new ClaudeBackend({
        probeExecutor: async () => ({ stdout: "", stderr: "claude: not found" }),
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("missing_executable");
    });

    it("reports incompatible_version when version is outside pinned range", async () => {
      const backend = new ClaudeBackend({
        probeExecutor: async (_cmd, args) => {
          if (args[0] === "--version") return { stdout: "claude 9.0.0", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("incompatible_version");
    });

    it("reports ready when version and auth are valid", async () => {
      const backend = new ClaudeBackend({
        probeExecutor: async (_cmd, args) => {
          if (args[0] === "--version") return { stdout: "claude 1.1.0", stderr: "" };
          if (args[0] === "auth") return { stdout: "Authenticated", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("ready");
      expect(status.modelCapability).toBe("interactive");
    });

    it("executes and returns patch preview, handles questions and abort", async () => {
      const backend = new ClaudeBackend();
      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(
        { ...dummyTask, description: "NEED_CLARIFICATION on scope" },
        [],
        [],
      );

      eventHub.subscribe((e) => {
        if (e.type === "question") {
          setTimeout(() => {
            eventHub.answerQuestion(e.questionId, "JWT Bearer");
          }, 5);
        }
      });

      const result = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });

      expect(result.success).toBe(true);
      expect(result.patchDigest).toBeDefined();

      // Custom runner and abort
      const custom = new ClaudeBackend({
        runner: async () => ({ success: true, summary: "Custom Claude" }),
      });
      const customRes = await custom.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });
      expect(customRes.summary).toBe("Custom Claude");

      const controller = new AbortController();
      controller.abort();
      const aborted = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
        signal: controller.signal,
      });
      expect(aborted.success).toBe(false);
    });

    it("executes via spawnExecutor and formats JSON lines", async () => {
      expect(
        formatClaudeJsonLine(
          '{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}',
        ),
      ).toContain("hello");
      expect(
        formatClaudeJsonLine(
          '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"b.ts"}}]}}',
        ),
      ).toContain("b.ts");
      expect(formatClaudeJsonLine('{"type":"result","result":"Success"}')).toContain("Success");
      expect(formatClaudeJsonLine("hook: SessionStart")).toBeUndefined();
      expect(formatClaudeJsonLine("regular log")).toBe("regular log\n");

      const tokens: string[] = [];
      const backend = new ClaudeBackend({
        spawnExecutor: async (_cmd, _args, _cwd, onStdout, onStderr) => {
          onStdout('{"type":"assistant","message":{"content":[{"type":"text","text":"Done"}]}}\n');
          onStderr("claude warning\n");
        },
      });

      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(dummyTask, [], []);
      const res = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
        onToken: (t) => tokens.push(t),
      });

      expect(res.success).toBe(true);
      expect(tokens.some((t) => t.includes("Done"))).toBe(true);

      const failingBackend = new ClaudeBackend({
        spawnExecutor: async () => {
          throw new Error("Claude crashed");
        },
      });
      const failRes = await failingBackend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });
      expect(failRes.success).toBe(false);
      expect(failRes.error).toContain("Claude crashed");
    });
  });

  describe("NineRouterBackend", () => {
    it("fails closed with missing_credentials when API key is not provided", async () => {
      const backend = new NineRouterBackend({ apiKey: "" });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("missing_credentials");
    });

    it("detects model capability (interactive vs one-shot)", async () => {
      const mockFetcher = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: "gpt-4o", capabilities: { tool_calling: true } },
            { id: "llama-base", capabilities: { tool_calling: false } },
          ],
        }),
      })) as unknown as typeof fetch;

      const backendInteractive = new NineRouterBackend({
        apiKey: "test-key",
        model: "gpt-4o",
        fetcher: mockFetcher,
      });
      const status1 = await backendInteractive.checkReadiness();
      expect(status1.status).toBe("ready");
      expect(status1.modelCapability).toBe("interactive");

      const backendOneShot = new NineRouterBackend({
        apiKey: "test-key",
        model: "llama-base",
        fetcher: mockFetcher,
      });
      const status2 = await backendOneShot.checkReadiness();
      expect(status2.status).toBe("ready");
      expect(status2.modelCapability).toBe("one_shot");
    });

    it("reports unreachable when endpoint fails", async () => {
      const failingFetcher = (async () => {
        throw new Error("Connection refused");
      }) as unknown as typeof fetch;

      const backend = new NineRouterBackend({
        apiKey: "test-key",
        fetcher: failingFetcher,
      });
      const status = await backend.checkReadiness();
      expect(status.status).toBe("unreachable");
    });

    it("executes task with internal ask_user tool and completes", async () => {
      const backend = new NineRouterBackend({ apiKey: "test-key" });
      const eventHub = new AgentEventHub();
      const snapshot = buildContextSnapshot(
        { ...dummyTask, description: "NEED_CLARIFICATION for 9router." },
        [],
        [],
      );

      eventHub.subscribe((e) => {
        if (e.type === "question") {
          setTimeout(() => {
            eventHub.answerQuestion(e.questionId, "JWT Bearer");
          }, 5);
        }
      });

      const result = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });

      expect(result.success).toBe(true);
      expect(result.filesChanged).toContain("src/index.ts");

      // Custom runner and abort
      const custom = new NineRouterBackend({
        runner: async () => ({ success: true, summary: "Custom 9router" }),
      });
      const customRes = await custom.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
      });
      expect(customRes.summary).toBe("Custom 9router");

      const controller = new AbortController();
      controller.abort();
      const aborted = await backend.execute({
        task: dummyTask,
        snapshot,
        worktreePath: "/tmp/worktree",
        gitRoot: "/tmp/repo",
        eventHub,
        signal: controller.signal,
      });
      expect(aborted.success).toBe(false);
    });
  });
});
