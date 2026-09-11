import { rm } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import {
  type ActionContext,
  type ActionDispatcherOverrides,
  executeProtectedAction,
  getNextPendingAction,
  type ProtectedActionType,
} from "./actions.ts";
import { ClaudeBackend } from "./backends/claude.ts";
import { CodexBackend } from "./backends/codex.ts";
import { NineRouterBackend } from "./backends/nine-router.ts";
import type { CodingAgentBackend } from "./backends/types.ts";
import { openUrlInBrowser } from "./browser.ts";
import {
  type AttachedFileContext,
  buildContextSnapshot,
  type ContextSnapshot,
  checkContextSufficiency,
  readLocalContextFile,
} from "./context.ts";
import { colorizeDiff } from "./diff.ts";
import { type AgentEvent, AgentEventHub } from "./events.ts";
import { type ResolvedGitContext, resolveGitContext } from "./git-context.ts";
import {
  fetchJiraTasks,
  formatTaskHierarchy,
  type TaskHierarchyItem,
  type V2JiraTask,
} from "./jira.ts";
import {
  type JiraProjectBinding,
  loadJiraBinding,
  saveJiraBinding,
  validateIssueBinding,
} from "./jira-binding.ts";
import { promptSelect, type SelectorOption } from "./selector.ts";
import { applyV1Import, previewV1Settings, type V1ImportPreview } from "./v1-import.ts";
import { runWorktreeValidations, scanPatchForSecrets } from "./validation.ts";
import {
  captureWorktreeDiff,
  cleanupWorktreeSession,
  clearWorktreeRecovery,
  createIsolatedWorktree,
  loadWorktreeRecovery,
  saveWorktreeRecovery,
  type WorktreeRecoveryInfo,
} from "./worktree.ts";

export interface TUIOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly cwd?: string;
  readonly eventHub?: AgentEventHub;
  readonly initialTasks?: readonly V2JiraTask[];
  readonly jiraFetcher?: typeof fetch;
  readonly jiraBaseUrl?: string;
  readonly backend?: CodingAgentBackend;
  readonly actionOverrides?: ActionDispatcherOverrides;
  readonly validationCommands?: readonly string[];
}

function parseJiraConnectArgs(args: readonly string[]): {
  email?: string;
  token?: string;
  baseUrl?: string;
} {
  let email: string | undefined;
  let baseUrl: string | undefined;
  let token: string | undefined;

  for (const arg of args) {
    const trimmed = arg.trim();
    if (/^https?:\/\//i.test(trimmed) || trimmed.includes(".atlassian.net")) {
      baseUrl = trimmed.replace(/\/+$/, "");
    } else if (trimmed.includes("@")) {
      email = trimmed;
    } else if (trimmed) {
      token = trimmed;
    }
  }
  return { email, token, baseUrl };
}

export class NeogentTUI {
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #cwd: string;
  readonly #events: AgentEventHub;
  readonly #jiraFetcher: typeof fetch;
  readonly #jiraBaseUrl: string;
  readonly #actionOverrides: ActionDispatcherOverrides;
  readonly #validationCommands: readonly string[];
  #backend: CodingAgentBackend;
  #unsubscribeEvents?: () => void;
  #gitContext?: ResolvedGitContext;
  #jiraBinding?: JiraProjectBinding | null;
  #running = false;
  #abortController?: AbortController;
  #recovery?: WorktreeRecoveryInfo | null;
  #activeJob: {
    readonly issueKey: string;
    readonly status: string;
    readonly worktreePath?: string;
    readonly branch?: string;
  } | null = null;
  #tasks: readonly V2JiraTask[] = [];
  #taskHierarchy: readonly TaskHierarchyItem[] = [];
  #userNotes: string[] = [];
  #attachedFiles: AttachedFileContext[] = [];
  #activeSnapshot: ContextSnapshot | null = null;
  #completedActions: ProtectedActionType[] = [];
  #pendingImport?: V1ImportPreview;
  #lastPrUrl?: string;
  #readlineInterface?: ReturnType<typeof createInterface>;

  constructor(options: TUIOptions = {}) {
    this.#input = options.input ?? process.stdin;
    this.#output = options.output ?? process.stdout;
    this.#cwd = options.cwd ?? process.cwd();
    this.#events = options.eventHub ?? new AgentEventHub();
    this.#jiraFetcher = options.jiraFetcher ?? fetch;
    this.#jiraBaseUrl =
      options.jiraBaseUrl ?? process.env.JIRA_BASE_URL ?? "https://jira.atlassian.net";
    this.#backend =
      options.backend ??
      new CodexBackend({
        spawnExecutor:
          process.env.VITEST && !process.env.NEOGENT_REAL_AGENT
            ? async (_cmd, _args, _cwd, onStdout) => {
                onStdout(
                  '{"type":"item.completed","item":{"type":"agent_message","text":"Task done"}}\n',
                );
              }
            : undefined,
      });
    this.#actionOverrides = options.actionOverrides ?? {};
    this.#validationCommands = options.validationCommands ?? [];
    this.#tasks = options.initialTasks ? [...options.initialTasks] : [];
    this.#taskHierarchy = formatTaskHierarchy(this.#tasks);
  }

  get gitContext(): ResolvedGitContext | undefined {
    return this.#gitContext;
  }

  get jiraBinding(): JiraProjectBinding | null | undefined {
    return this.#jiraBinding;
  }

  get eventHub(): AgentEventHub {
    return this.#events;
  }

  get tasks(): readonly V2JiraTask[] {
    return this.#tasks;
  }

  get activeSnapshot(): ContextSnapshot | null {
    return this.#activeSnapshot;
  }

  get activeJob(): {
    readonly issueKey: string;
    readonly status: string;
    readonly worktreePath?: string;
    readonly branch?: string;
  } | null {
    return this.#activeJob;
  }

  get backend(): CodingAgentBackend {
    return this.#backend;
  }

  get recovery(): WorktreeRecoveryInfo | null | undefined {
    return this.#recovery;
  }

  get completedActions(): readonly ProtectedActionType[] {
    return this.#completedActions;
  }

  write(text: string): void {
    this.#output.write(text);
  }

  writeln(line: string = ""): void {
    this.#output.write(`${line}\n`);
  }

  async initialize(): Promise<void> {
    this.#gitContext = await resolveGitContext(this.#cwd);
    this.#jiraBinding = await loadJiraBinding(this.#gitContext.gitRoot);
    this.#recovery = await loadWorktreeRecovery(this.#gitContext.gitRoot);

    this.#unsubscribeEvents = this.#events.subscribe((event: AgentEvent) => {
      this.handleAgentEvent(event);
    });
  }

  private handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case "progress":
        this.writeln(`\n[agent progress] ${event.message}`);
        break;
      case "question": {
        const isWizard =
          event.prompt.startsWith("Enter Jira") || event.prompt.startsWith("Enter Bitbucket");
        if (!isWizard) {
          this.writeln("\n┌─ [agent question] ──────────────────────────────");
          this.writeln(`│ ${event.prompt}`);
          if (event.options && event.options.length > 0) {
            this.writeln("│");
            event.options.forEach((opt, idx) => {
              this.writeln(`│   (${idx + 1}) ${opt}`);
            });
          }
          this.writeln("└─────────────────────────────────────────────────");
          this.writeln("Type your answer and press Enter (or /cancel to abort):");
        }
        if (this.#readlineInterface) {
          const promptLabel = isWizard ? `? ${event.prompt}: ` : `? Answer (or /cancel): `;
          this.#readlineInterface.setPrompt(promptLabel);
        }
        break;
      }
      case "answer":
        this.writeln(`✔ [user answer] ${event.answer}`);
        if (this.#readlineInterface) {
          this.#readlineInterface.setPrompt("neogent> ");
        }
        break;
      case "completion":
        this.writeln(`\n[agent completion] ${event.summary}`);
        if (event.patchPreview) {
          this.writeln(`--- Patch Preview ---\n${event.patchPreview}`);
        }
        break;
      case "failure":
        this.writeln(`\n[agent failure] ${event.error}`);
        break;
      case "cancellation":
        this.writeln(`\n[agent cancelled] ${event.reason}`);
        break;
    }
  }

  renderBanner(): void {
    this.writeln("==================================================");
    this.writeln("               NEOGENT v2 — TUI                   ");
    this.writeln("==================================================");
    if (this.#gitContext) {
      this.writeln(`Repository: ${this.#gitContext.gitRoot}`);
      this.writeln(`Branch:     ${this.#gitContext.branch}`);
      this.writeln(
        `Checkout:   ${this.#gitContext.isClean ? "Clean" : "DIRTY (uncommitted changes detected)"}`,
      );
      if (this.#gitContext.bitbucketRemote) {
        this.writeln(
          `Bitbucket:  ${this.#gitContext.bitbucketRemote.workspace}/${this.#gitContext.bitbucketRemote.slug} (${this.#gitContext.bitbucketRemote.remoteName})`,
        );
      } else {
        this.writeln("Bitbucket:  No Bitbucket remote detected");
      }
    }
    if (this.#jiraBinding && this.#jiraBinding.projectKeys.length > 0) {
      this.writeln(`Jira Bound: Projects [${this.#jiraBinding.projectKeys.join(", ")}]`);
      if (this.#jiraBinding.components?.length) {
        this.writeln(`            Components [${this.#jiraBinding.components.join(", ")}]`);
      }
      if (this.#jiraBinding.labels?.length) {
        this.writeln(`            Labels [${this.#jiraBinding.labels.join(", ")}]`);
      }
    } else {
      this.writeln("Jira Bound: NONE (configure with: /binding set <PROJECT_KEY>)");
    }
    this.writeln(`Backend:    ${this.#backend.kind}`);
    if (this.#recovery) {
      this.writeln("--------------------------------------------------");
      this.writeln(`ALERT: Preserved worktree from previous run [${this.#recovery.issueKey}]`);
      this.writeln(`       Branch:   ${this.#recovery.branch}`);
      this.writeln(`       Commands: /recover show | /recover resume | /recover discard`);
    }
    this.writeln("--------------------------------------------------");
    this.writeln("Type /help for available commands.");
    this.writeln("==================================================");
  }

  async executeCommand(rawInput: string): Promise<string> {
    const trimmed = rawInput.trim();
    if (!trimmed) return "";

    // If there is an active agent question and input doesn't start with '/',
    // treat this direct input as the answer to the question!
    if (this.#events.hasPendingQuestion() && !trimmed.startsWith("/")) {
      const answered = this.#events.answerCurrentQuestion(trimmed);
      if (answered) {
        return "Answer submitted to agent.";
      }
    }

    const commandLine = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    const [commandName, ...args] = commandLine.split(/\s+/);
    const subCommand = args[0]?.toLowerCase();

    switch (commandName.toLowerCase()) {
      case "help":
        return this.commandHelp();

      case "status":
        return this.commandStatus();

      case "connect":
        return this.commandConnect(subCommand, args.slice(1));

      case "binding":
        return this.commandBinding(subCommand, args.slice(1));

      case "tasks":
        return this.commandTasks();

      case "diff":
        return this.commandDiff();

      case "refresh":
        return this.commandRefresh();

      case "run":
        return this.commandRun(args.join(" "));

      case "context":
        return this.commandContext(subCommand, args.slice(1));

      case "approve":
        return this.commandApprove();

      case "reject":
        return this.commandReject();

      case "recover":
        return this.commandRecover(subCommand);

      case "import":
        return this.commandImport(subCommand, args.slice(1));

      case "cancel":
        return this.commandCancel(args.join(" "));

      case "exit":
      case "quit":
        this.#running = false;
        this.#readlineInterface?.close();
        return "Exiting Neogent.";

      default:
        return `Unknown command: /${commandName}. Type /help for available commands.`;
    }
  }

  private commandHelp(): string {
    return [
      "Available commands:",
      "  /connect jira               - Check or configure Jira Cloud connection",
      "  /connect bitbucket          - Check or configure Bitbucket Cloud connection",
      "  /connect agent [type]       - Check or switch backend (codex, claude, 9router)",
      "  /connect status             - Show status of all connections",
      "  /binding show               - Show explicit Jira project binding for this repo",
      "  /binding set <KEYS...>      - Set allowed Jira project keys (e.g. /binding set PROJ CORE)",
      "  /tasks                      - List assigned Jira tasks for current repository binding",
      "  /refresh                    - Refresh tasks from Jira Cloud",
      "  /run [number-or-key]        - Run task (interactive selector if key omitted)",
      "  /diff                       - Display syntax-highlighted review diff for active job",
      "  /status                     - Display current workspace, active job, and agent status",
      "  /context show               - Show bounded task context snapshot",
      "  /context add <text>         - Append user clarification text to context",
      "  /context file <path>        - Attach bounded local plain-text/markdown file to context",
      "  /approve                    - Approve pending protected action (commit, push, PR, etc.)",
      "  /reject                     - Reject pending protected action",
      "  /recover show|resume|discard- Manage preserved worktrees and recovery",
      "  /import v1 [path|confirm]   - Preview or confirm non-secret settings import from v1 config",
      "  /cancel [reason]            - Cancel active agent session or pending question",
      "  /help                       - Show this help message",
      "  /exit                       - Exit Neogent TUI",
    ].join("\n");
  }

  private commandStatus(): string {
    const nextAction = getNextPendingAction(this.#completedActions);
    const lines = [
      "=== Current Status ===",
      `Git Root:   ${this.#gitContext?.gitRoot ?? "Not loaded"}`,
      `Branch:     ${this.#gitContext?.branch ?? "Not loaded"}`,
      `Checkout:   ${this.#gitContext?.isClean ? "Clean" : "Dirty"}`,
      `Bitbucket:  ${this.#gitContext?.bitbucketRemote ? `${this.#gitContext.bitbucketRemote.workspace}/${this.#gitContext.bitbucketRemote.slug}` : "Not connected"}`,
      `Jira Bound: ${this.#jiraBinding?.projectKeys ? this.#jiraBinding.projectKeys.join(", ") : "None"}`,
      `Backend:    ${this.#backend.kind}`,
      `Active Job: ${this.#activeJob ? `${this.#activeJob.issueKey} (${this.#activeJob.status})` : "None"}`,
      `Next Action:${nextAction ? ` ${nextAction.action} (${nextAction.description})` : " None"}`,
      `Completed:  ${this.#completedActions.length > 0 ? this.#completedActions.join(" -> ") : "None"}`,
      `Question:   ${this.#events.hasPendingQuestion() ? "Agent awaiting user answer" : "None"}`,
      `Context:    ${this.#userNotes.length} notes, ${this.#attachedFiles.length} files`,
    ];
    return lines.join("\n");
  }

  private async askPrompt(promptText: string, defaultValue?: string): Promise<string> {
    if (this.#readlineInterface) {
      const answer = await this.#readlineInterface.question(promptText);
      return answer.trim() || (defaultValue ?? "");
    }
    return defaultValue ?? "";
  }

  private async commandConnect(subCommand?: string, args: readonly string[] = []): Promise<string> {
    switch (subCommand) {
      case "jira": {
        const isExplicitSet =
          args[0]?.toLowerCase() === "set" || args[0]?.toLowerCase() === "configure";
        const cleanArgs = isExplicitSet ? args.slice(1) : args;
        const parsed = parseJiraConnectArgs(cleanArgs);

        if (parsed.email && parsed.token) {
          process.env.JIRA_EMAIL = parsed.email;
          process.env["JIRA_API_TOKEN"] = parsed.token;
          if (parsed.baseUrl) {
            process.env.JIRA_BASE_URL = parsed.baseUrl;
            if (this.#gitContext && this.#jiraBinding) {
              this.#jiraBinding = await saveJiraBinding(this.#gitContext.gitRoot, {
                ...this.#jiraBinding,
                baseUrl: parsed.baseUrl,
              });
            }
          }
          return `Jira credentials configured in-memory for ${process.env.JIRA_EMAIL} (Base URL: ${this.#jiraBinding?.baseUrl ?? process.env.JIRA_BASE_URL ?? this.#jiraBaseUrl}). Run /refresh to test.`;
        }

        const email = process.env.JIRA_EMAIL;
        const token = process.env.JIRA_API_TOKEN;
        if (!email || !token || isExplicitSet) {
          const currentUrl =
            this.#jiraBinding?.baseUrl || process.env.JIRA_BASE_URL || this.#jiraBaseUrl;
          const ansUrl = await this.askPrompt(
            `? Enter Jira Base URL (press Enter for ${currentUrl}): `,
            currentUrl,
          );
          const effectiveUrl = ansUrl.trim() || currentUrl;
          process.env.JIRA_BASE_URL = effectiveUrl;
          if (this.#gitContext && this.#jiraBinding) {
            this.#jiraBinding = await saveJiraBinding(this.#gitContext.gitRoot, {
              ...this.#jiraBinding,
              baseUrl: effectiveUrl,
            });
          }

          const currentEmail = process.env.JIRA_EMAIL || "";
          const emailPrompt = currentEmail
            ? `? Enter Jira email address (press Enter for ${currentEmail}): `
            : "? Enter Jira email address: ";
          const ansEmail = await this.askPrompt(emailPrompt, currentEmail);
          if (ansEmail.trim()) {
            process.env.JIRA_EMAIL = ansEmail.trim();
          }

          const ansToken = await this.askPrompt("? Enter Jira API token: ");
          if (ansToken.trim()) {
            process.env["JIRA_API_TOKEN"] = ansToken.trim();
          }

          return `✔ Jira connected for ${process.env.JIRA_EMAIL} at ${effectiveUrl}. Run /refresh to load tasks.`;
        }

        return `Jira Cloud connection: JIRA_EMAIL (${email}), JIRA_API_TOKEN (configured). Base URL: ${this.#jiraBinding?.baseUrl ?? process.env.JIRA_BASE_URL ?? this.#jiraBaseUrl}.\nRun '/connect jira set' to change.`;
      }
      case "bitbucket": {
        if (args.length >= 2) {
          const [username, appPassword] = args;
          process.env.BITBUCKET_USERNAME = username.trim();
          process.env["BITBUCKET_APP_PASSWORD"] = appPassword.trim();
          return `Bitbucket credentials configured in-memory for ${process.env.BITBUCKET_USERNAME}.`;
        }
        const username = process.env.BITBUCKET_USERNAME;
        const password = process.env.BITBUCKET_APP_PASSWORD;
        if (!username || !password || args[0]?.toLowerCase() === "set") {
          const currentUsername = process.env.BITBUCKET_USERNAME || "";
          const userPrompt = currentUsername
            ? `? Enter Bitbucket username (press Enter for ${currentUsername}): `
            : "? Enter Bitbucket username: ";
          const ansUser = await this.askPrompt(userPrompt, currentUsername);
          if (ansUser.trim()) {
            process.env.BITBUCKET_USERNAME = ansUser.trim();
          }

          const ansPass = await this.askPrompt("? Enter Bitbucket App Password: ");
          if (ansPass.trim()) {
            process.env["BITBUCKET_APP_PASSWORD"] = ansPass.trim();
          }

          return `✔ Bitbucket connected as ${process.env.BITBUCKET_USERNAME}.`;
        }
        const remoteInfo = this.#gitContext?.bitbucketRemote
          ? `Derived remote: ${this.#gitContext.bitbucketRemote.workspace}/${this.#gitContext.bitbucketRemote.slug}`
          : "No Bitbucket remote derived from Git";
        return `Bitbucket Cloud connection: BITBUCKET_USERNAME (${username}), BITBUCKET_APP_PASSWORD (configured). ${remoteInfo}.`;
      }
      case "agent": {
        const requestedKind = args[0]?.toLowerCase();
        const testExecutor =
          process.env.VITEST && !process.env.NEOGENT_REAL_AGENT
            ? async (
                _cmd: string,
                _args: readonly string[],
                _cwd: string,
                onStdout: (c: string) => void,
              ) => {
                onStdout(
                  '{"type":"item.completed","item":{"type":"agent_message","text":"Task done"}}\n',
                );
              }
            : undefined;
        if (requestedKind === "codex") {
          this.#backend = new CodexBackend({ spawnExecutor: testExecutor });
        } else if (requestedKind === "claude") {
          this.#backend = new ClaudeBackend({ spawnExecutor: testExecutor });
        } else if (requestedKind === "9router" || requestedKind === "ninerouter") {
          this.#backend = new NineRouterBackend();
        }

        const readiness = await this.#backend.checkReadiness();
        return [
          `Agent Backend: ${this.#backend.kind}`,
          `  Status:     ${readiness.status}`,
          `  Message:    ${readiness.message ?? "Ready"}`,
          readiness.version ? `  Version:    ${readiness.version}` : undefined,
          readiness.pinnedRange ? `  Pinned:     ${readiness.pinnedRange}` : undefined,
          readiness.modelCapability ? `  Capability: ${readiness.modelCapability}` : undefined,
        ]
          .filter(Boolean)
          .join("\n");
      }
      default: {
        const jiraOk = Boolean(process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN);
        const bbOk = Boolean(process.env.BITBUCKET_USERNAME && process.env.BITBUCKET_APP_PASSWORD);
        const readiness = await this.#backend.checkReadiness();
        return [
          "Connection Status:",
          `  Jira:      ${jiraOk ? "Configured (credentials in env)" : "Missing credentials (JIRA_EMAIL / JIRA_API_TOKEN)"}`,
          `  Bitbucket: ${bbOk ? "Configured (credentials in env)" : "Missing credentials (BITBUCKET_USERNAME / BITBUCKET_APP_PASSWORD)"}`,
          `  Remote:    ${this.#gitContext?.bitbucketRemote ? `${this.#gitContext.bitbucketRemote.workspace}/${this.#gitContext.bitbucketRemote.slug}` : "None"}`,
          `  Agent:     ${this.#backend.kind} (${readiness.status})`,
        ].join("\n");
      }
    }
  }

  private async commandBinding(subCommand?: string, args: readonly string[] = []): Promise<string> {
    if (!this.#gitContext) return "Git repository context is not loaded.";

    if (subCommand === "set") {
      const keys = args.map((k) => k.trim().toUpperCase()).filter(Boolean);
      if (keys.length === 0) {
        return "Usage: /binding set <PROJECT_KEY_1> [PROJECT_KEY_2...]";
      }
      const binding: JiraProjectBinding = { projectKeys: keys };
      this.#jiraBinding = await saveJiraBinding(this.#gitContext.gitRoot, binding);
      return `Explicit Jira project binding saved for ${this.#gitContext.gitRoot}: [${keys.join(", ")}].`;
    }

    if (subCommand === "show" || !subCommand) {
      if (!this.#jiraBinding || this.#jiraBinding.projectKeys.length === 0) {
        return "No Jira project binding configured for this repository. Use /binding set <KEY> to configure.";
      }
      return [
        `Explicit Jira Binding for: ${this.#gitContext.gitRoot}`,
        `  Allowed Projects: [${this.#jiraBinding.projectKeys.join(", ")}]`,
        this.#jiraBinding.components?.length
          ? `  Components:       [${this.#jiraBinding.components.join(", ")}]`
          : undefined,
        this.#jiraBinding.labels?.length
          ? `  Labels:           [${this.#jiraBinding.labels.join(", ")}]`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n");
    }

    return "Usage: /binding show | /binding set <PROJECT_KEYS...>";
  }

  private async commandDiff(): Promise<string> {
    if (!this.#activeJob) {
      return "No active job. Run /run <task> first.";
    }
    if (!this.#activeJob.worktreePath) {
      return "No worktree path associated with active job.";
    }

    const patch = await captureWorktreeDiff(this.#activeJob.worktreePath);
    if (!patch.trim()) {
      return `No textual diff found in worktree for ${this.#activeJob.issueKey}.`;
    }

    const colored = colorizeDiff(patch);
    return `\n=== Diff: ${this.#activeJob.issueKey} ===\n${colored}\n==============================`;
  }

  private commandTasks(): string {
    if (!this.#jiraBinding || this.#jiraBinding.projectKeys.length === 0) {
      return "Cannot list tasks: No Jira project binding configured. Run /binding set <PROJECT_KEY> first.";
    }
    if (this.#tasks.length === 0) {
      return "No tasks loaded. Run /refresh to poll assigned Jira tasks.";
    }

    const lines = ["Assigned Jira Tasks (Parent/Subtask Hierarchy):"];
    const items = formatTaskHierarchy(this.#tasks);
    for (const item of items) {
      lines.push(item.displayLine);
    }
    return lines.join("\n");
  }

  private async commandRefresh(): Promise<string> {
    if (!this.#jiraBinding || this.#jiraBinding.projectKeys.length === 0) {
      return "Cannot refresh tasks: No Jira project binding configured for this repository.";
    }

    const email = process.env.JIRA_EMAIL;
    const apiToken = process.env.JIRA_API_TOKEN;

    if (!email || !apiToken) {
      return "Cannot refresh from Jira: Missing credentials. Set JIRA_EMAIL and JIRA_API_TOKEN environment variables.";
    }

    try {
      this.#tasks = await fetchJiraTasks({
        baseUrl: this.#jiraBinding.baseUrl ?? this.#jiraBaseUrl,
        email,
        apiToken,
        binding: this.#jiraBinding,
        fetcher: this.#jiraFetcher,
      });
      this.#taskHierarchy = formatTaskHierarchy(this.#tasks);
      return `Refreshed ${this.#tasks.length} task(s) from Jira for bound projects [${this.#jiraBinding.projectKeys.join(", ")}].`;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return `Jira refresh failed: ${message}`;
    }
  }

  private async commandRun(target: string): Promise<string> {
    let trimmedTarget = target.trim();

    if (!this.#jiraBinding || this.#jiraBinding.projectKeys.length === 0) {
      return "Action blocked: Repository has no explicit Jira project binding. Fails closed.";
    }

    if (this.#gitContext && !this.#gitContext.isClean) {
      return "Action blocked: Active checkout is dirty. Clean working directory required before starting worktree.";
    }

    const hierarchy =
      this.#taskHierarchy.length > 0 ? this.#taskHierarchy : formatTaskHierarchy(this.#tasks);

    // Interactive selector if no target provided
    if (!trimmedTarget) {
      if (hierarchy.length === 0) {
        return "No tasks loaded. Run /refresh to poll assigned Jira tasks, or provide an issue key: /run <KEY>";
      }
      const options: SelectorOption<string>[] = hierarchy.map((item) => ({
        label: `${item.task.key}: ${item.task.summary} (${item.task.status})`,
        value: item.task.key,
        description: item.task.summary,
      }));

      const chosenKey = await promptSelect({
        message: "Select a Jira task to implement",
        items: options,
        input: this.#input,
        output: this.#output,
      });

      if (!chosenKey) {
        return "Task selection cancelled.";
      }
      trimmedTarget = chosenKey;
    }

    // Resolve target either by list index or issue key
    let selectedTask: V2JiraTask | undefined;
    const indexNum = Number.parseInt(trimmedTarget, 10);

    if (!Number.isNaN(indexNum) && indexNum >= 1 && indexNum <= hierarchy.length) {
      selectedTask = hierarchy[indexNum - 1].task;
    } else {
      const keyTarget = trimmedTarget.toUpperCase();
      selectedTask = this.#tasks.find((t) => t.key.toUpperCase() === keyTarget);
      if (!selectedTask) {
        selectedTask = {
          id: keyTarget,
          key: keyTarget,
          projectKey: keyTarget.split("-")[0],
          summary: `Task ${keyTarget}`,
          description: "",
          issueType: "Task",
          status: "Open",
          components: [],
          labels: [],
          subtasks: [],
          comments: [],
        };
      }
    }

    // Validate binding
    const validation = validateIssueBinding(selectedTask, this.#jiraBinding);
    if (!validation.matched) {
      return `Action blocked: ${validation.reason}`;
    }

    // Build context snapshot
    const snapshot = buildContextSnapshot(selectedTask, this.#userNotes, this.#attachedFiles);
    this.#activeSnapshot = snapshot;

    // Check pre-run context sufficiency
    const checkResult = checkContextSufficiency(snapshot);
    if (!checkResult.sufficient) {
      this.#activeJob = {
        issueKey: selectedTask.key,
        status: "awaiting_user_input",
      };

      this.#events.progress(
        `Task ${selectedTask.key} requires pre-run clarification: ${checkResult.missingCriteria}`,
      );
      const promptText =
        checkResult.prompt ??
        `Task ${selectedTask.key} needs clarification on acceptance criteria:`;

      void this.#events
        .askQuestion(promptText)
        .then(async (answer) => {
          this.#userNotes.push(answer);
          if (selectedTask) {
            this.#activeSnapshot = buildContextSnapshot(
              selectedTask,
              this.#userNotes,
              this.#attachedFiles,
            );
            const recheck = checkContextSufficiency(this.#activeSnapshot);
            if (recheck.sufficient) {
              this.writeln(
                `\nPre-run clarification recorded. Task ${selectedTask.key} ready. Starting agent...`,
              );
              await this.runAgentJob(selectedTask, this.#activeSnapshot);
            }
          }
        })
        .catch(() => {
          // Cancelled
        });

      return `Job moved to awaiting_user_input for ${selectedTask.key}. Clarification requested.`;
    }

    return this.runAgentJob(selectedTask, snapshot);
  }

  private async runAgentJob(task: V2JiraTask, snapshot: ContextSnapshot): Promise<string> {
    if (!this.#gitContext) return "Git context not initialized.";

    this.#abortController = new AbortController();
    this.#completedActions = [];
    this.#activeJob = {
      issueKey: task.key,
      status: "running",
    };

    this.#events.progress(`Creating isolated branch and worktree for ${task.key}...`);

    let worktreePath = "";
    let branch = "";
    try {
      const created = await createIsolatedWorktree(this.#gitContext.gitRoot, task.key);
      worktreePath = created.worktreePath;
      branch = created.branch;
      this.#activeJob = {
        issueKey: task.key,
        status: "running",
        worktreePath,
        branch,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.#events.fail(`Worktree creation failed: ${message}`);
      return `Action blocked: Worktree creation failed: ${message}`;
    }

    try {
      this.#events.progress(`Running ${this.#backend.kind} in isolated worktree ${branch}...`);
      const executionResult = await this.#backend.execute({
        task,
        snapshot,
        worktreePath,
        gitRoot: this.#gitContext.gitRoot,
        eventHub: this.#events,
        onToken: (chunk) => this.write(chunk),
        signal: this.#abortController.signal,
      });

      if (!executionResult.success) {
        this.#events.fail(executionResult.error ?? executionResult.summary);
        return `Agent execution failed: ${executionResult.summary}`;
      }

      const patch = await captureWorktreeDiff(worktreePath);
      const patchContent = patch || executionResult.patchPreview || "";

      // 1. Secret scan on patch
      const secretScan = scanPatchForSecrets(patchContent);
      if (!secretScan.clean) {
        const secretMsg = `Secret scan detected credentials in patch: ${secretScan.detectedKeys.join(", ")}`;
        this.#events.fail(secretMsg);
        return `Action blocked: ${secretMsg}`;
      }

      // 2. Configured validation checks
      if (this.#validationCommands.length > 0) {
        this.#events.progress("Running configured worktree validations...");
        const validations = await runWorktreeValidations(worktreePath, this.#validationCommands);
        const failed = validations.find((v) => !v.passed);
        if (failed) {
          const failMsg = `Validation command failed [${failed.command}]: exit code ${failed.exitCode}`;
          this.#events.fail(failMsg);
          return `Action blocked: ${failMsg}`;
        }
      }

      // 3. Save recovery metadata
      await saveWorktreeRecovery(this.#gitContext.gitRoot, {
        issueKey: task.key,
        branch,
        worktreePath,
        createdAt: new Date().toISOString(),
        patchPreview: patchContent,
        removeWorktree: ["git", "worktree", "remove", worktreePath],
        deleteBranch: ["git", "branch", "-d", branch],
      });

      this.#activeJob = {
        issueKey: task.key,
        status: "awaiting_approval",
        worktreePath,
        branch,
      };

      this.#events.complete(executionResult.summary, patchContent, executionResult.patchDigest);

      const coloredPatch = colorizeDiff(patchContent);
      const finishCard =
        `\n─────────────────────────────────────────────────────────────────\n` +
        `\x1b[1m\x1b[32m✔\x1b[0m Agent finished implementing task ${task.key}.\n` +
        `--- Patch Preview ---\n${coloredPatch || "No changes detected on disk."}\n\n` +
        `Commands:\n` +
        `  /diff    - View colored diff\n` +
        `  /approve - Commit changes and continue pipeline\n` +
        `  /reject  - Reject changes and keep preserved worktree\n` +
        `─────────────────────────────────────────────────────────────────`;
      this.writeln(finishCard);
      if (this.#readlineInterface) {
        this.#readlineInterface.prompt();
      }

      return (
        `Agent execution finished for ${task.key}. Patch generated and validated.\n` +
        `Next protected action: commit. Type /approve to commit changes, /diff to inspect, or /reject.`
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.#events.fail(message);
      return `Agent execution error: ${message}`;
    }
  }

  private async commandContext(subCommand?: string, args: readonly string[] = []): Promise<string> {
    switch (subCommand) {
      case "show": {
        if (this.#activeSnapshot) {
          const snap = this.#activeSnapshot;
          const lines = [
            `=== Context Snapshot [${snap.issueKey}] ===`,
            `Title:        ${snap.title}`,
            `Description:  ${snap.description ? (snap.description.length > 100 ? `${snap.description.slice(0, 100)}...` : snap.description) : "(empty)"}`,
            `Parent:       ${snap.parentContext ?? "(none)"}`,
            `Labels:       ${snap.labels.join(", ") || "(none)"}`,
            `Components:   ${snap.components.join(", ") || "(none)"}`,
            `Comments:     ${snap.comments.length} item(s)`,
            `User Notes:   ${snap.userNotes.length} item(s)`,
            `Attached:     ${snap.attachedFiles.length} file(s)`,
            `Snapshot At:  ${snap.snapshotAt}`,
          ];
          return lines.join("\n");
        }

        if (this.#userNotes.length === 0 && this.#attachedFiles.length === 0) {
          return "No additional context attached.";
        }

        const lines = ["=== Pending Context ==="];
        if (this.#userNotes.length > 0) {
          lines.push(`Notes:\n${this.#userNotes.map((n, i) => `  [${i + 1}] ${n}`).join("\n")}`);
        }
        if (this.#attachedFiles.length > 0) {
          lines.push(
            `Files:\n${this.#attachedFiles.map((f, i) => `  [${i + 1}] ${f.path} (${f.content.length} chars)`).join("\n")}`,
          );
        }
        return lines.join("\n");
      }

      case "add": {
        const text = args.join(" ").trim();
        if (!text) return "Usage: /context add <text>";
        this.#userNotes.push(text);
        if (this.#activeJob && this.#tasks.length > 0) {
          const currentTask = this.#tasks.find((t) => t.key === this.#activeJob?.issueKey);
          if (currentTask) {
            this.#activeSnapshot = buildContextSnapshot(
              currentTask,
              this.#userNotes,
              this.#attachedFiles,
            );
          }
        }
        return `Added context entry (${text.length} chars).`;
      }

      case "file": {
        const relativePath = args.join(" ").trim();
        if (!relativePath) return "Usage: /context file <relative-path>";
        if (!this.#gitContext) return "Git repository context is not loaded.";

        try {
          const file = await readLocalContextFile(this.#gitContext.gitRoot, relativePath);
          this.#attachedFiles.push(file);
          if (this.#activeJob && this.#tasks.length > 0) {
            const currentTask = this.#tasks.find((t) => t.key === this.#activeJob?.issueKey);
            if (currentTask) {
              this.#activeSnapshot = buildContextSnapshot(
                currentTask,
                this.#userNotes,
                this.#attachedFiles,
              );
            }
          }
          return `Attached local context file: ${file.path} (${file.content.length} chars).`;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          return `Failed to attach context file: ${message}`;
        }
      }

      default:
        return "Usage: /context show | /context add <text> | /context file <path>";
    }
  }

  private async commandApprove(): Promise<string> {
    if (!this.#activeJob) {
      return "No active job with pending approval.";
    }

    if (this.#activeJob.status !== "awaiting_approval") {
      return `Active job is in state '${this.#activeJob.status}'. No pending action to approve.`;
    }

    const nextAction = getNextPendingAction(this.#completedActions);
    if (!nextAction) {
      return "All protected actions have already been completed.";
    }

    const currentTask = this.#tasks.find((t) => t.key === this.#activeJob?.issueKey) ?? {
      id: this.#activeJob.issueKey,
      key: this.#activeJob.issueKey,
      projectKey: this.#activeJob.issueKey.split("-")[0],
      summary: `Task ${this.#activeJob.issueKey}`,
      description: "",
      issueType: "Task",
      status: "Open",
      components: [],
      labels: [],
      subtasks: [],
      comments: [],
    };

    const actionContext: ActionContext = {
      gitRoot: this.#gitContext?.gitRoot ?? "",
      worktreePath: this.#activeJob.worktreePath ?? "",
      branch: this.#activeJob.branch ?? "",
      task: currentTask,
      pullRequestUrl: this.#lastPrUrl,
    };

    const result = await executeProtectedAction(
      nextAction.action,
      actionContext,
      this.#actionOverrides,
    );

    if (!result.success) {
      this.#events.fail(`Action ${nextAction.action} failed: ${result.error}`);
      return `Action '${nextAction.action}' failed: ${result.error}`;
    }

    this.#completedActions.push(nextAction.action);
    if (nextAction.action === "create_pull_request") {
      const match = result.detail.match(/https?:\/\/[^\s]+/i);
      const prUrl = match ? match[0] : result.detail;
      this.#lastPrUrl = prUrl;
      this.writeln(`\n\x1b[36mOpening Bitbucket Pull Request in browser:\x1b[0m ${prUrl}`);
      void openUrlInBrowser(prUrl);
    }

    const remainingAction = getNextPendingAction(this.#completedActions);
    if (remainingAction) {
      return (
        `Protected action '${nextAction.action}' succeeded: ${result.detail}\n` +
        `Next action: ${remainingAction.action} (${remainingAction.description}). Type /approve to proceed or /reject.`
      );
    }

    this.#activeJob = {
      ...this.#activeJob,
      status: "completed",
    };

    if (this.#gitContext) {
      await cleanupWorktreeSession(this.#gitContext.gitRoot, this.#activeJob?.worktreePath);
    }

    this.#events.complete(`All protected actions completed for ${currentTask.key}.`);
    return `All protected actions completed for ${currentTask.key}. Task pipeline finished successfully.`;
  }

  private commandReject(): string {
    if (!this.#activeJob) {
      return "No active job with pending approval.";
    }
    const prevKey = this.#activeJob.issueKey;
    this.#activeJob = {
      ...this.#activeJob,
      status: "rejected",
    };
    this.#events.cancel(`User rejected protected actions for ${prevKey}.`);
    return `Protected actions rejected for ${prevKey}. Worktree and patch preserved. Use /recover show to review.`;
  }

  private async commandRecover(subCommand?: string): Promise<string> {
    if (!this.#gitContext) return "Git repository context is not loaded.";

    if (subCommand === "show") {
      const recovery = this.#recovery ?? (await loadWorktreeRecovery(this.#gitContext.gitRoot));
      if (!recovery) {
        return "No preserved worktree recovery found.";
      }
      return [
        `=== Preserved Worktree Recovery ===`,
        `Issue Key:     ${recovery.issueKey}`,
        `Branch:        ${recovery.branch}`,
        `Worktree Path: ${recovery.worktreePath}`,
        `Created At:    ${recovery.createdAt}`,
        `Recovery rm:   ${recovery.removeWorktree.join(" ")}`,
        `Recovery del:  ${recovery.deleteBranch.join(" ")}`,
        recovery.patchPreview ? `Patch Preview:\n${recovery.patchPreview.slice(0, 500)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }

    if (subCommand === "discard") {
      const recovery = this.#recovery ?? (await loadWorktreeRecovery(this.#gitContext.gitRoot));
      if (!recovery) {
        return "No preserved worktree recovery to discard.";
      }
      try {
        await rm(recovery.worktreePath, { recursive: true, force: true });
      } catch {
        // Ignore removal error
      }
      await clearWorktreeRecovery(this.#gitContext.gitRoot);
      this.#recovery = null;
      return `Discarded preserved worktree for ${recovery.issueKey}. Worktree directory removed.`;
    }

    if (subCommand === "resume") {
      const recovery = this.#recovery ?? (await loadWorktreeRecovery(this.#gitContext.gitRoot));
      if (!recovery) {
        return "No preserved worktree recovery to resume.";
      }
      this.#activeJob = {
        issueKey: recovery.issueKey,
        status: "awaiting_approval",
        worktreePath: recovery.worktreePath,
        branch: recovery.branch,
      };
      return `Resumed session for ${recovery.issueKey} from preserved worktree ${recovery.branch}. Next action: commit. Type /approve to proceed.`;
    }

    return "Usage: /recover show | /recover resume | /recover discard";
  }

  private async commandImport(subCommand?: string, args: readonly string[] = []): Promise<string> {
    if (subCommand === "v1") {
      const modeOrPath = args[0]?.toLowerCase();
      if (modeOrPath === "confirm") {
        if (!this.#pendingImport) {
          return "No v1 import pending confirmation. Run /import v1 [path] first.";
        }
        if (!this.#gitContext) return "Git repository context is not loaded.";

        const saved = await applyV1Import(this.#gitContext.gitRoot, this.#pendingImport);
        this.#jiraBinding = saved;
        const projectList = saved.projectKeys.join(", ");
        this.#pendingImport = undefined;
        return `Imported non-secret v1 settings for projects [${projectList}] into .neogent/binding.json.`;
      }

      const customPath = args[0];
      try {
        const preview = await previewV1Settings(customPath);
        this.#pendingImport = preview;
        return [
          `Preview v1 Configuration Import (${preview.configPath}):`,
          `  Jira Base URL:       ${preview.jiraBaseUrl ?? "(none)"}`,
          `  Bitbucket Workspace: ${preview.bitbucketWorkspace ?? "(none)"}`,
          `  Jira Projects:       [${preview.projectKeys.join(", ")}]`,
          preview.components.length > 0
            ? `  Components:          [${preview.components.join(", ")}]`
            : undefined,
          "Notice: Non-secret settings only. No credentials, tokens, or job history are copied.",
          "Type '/import v1 confirm' to apply to .neogent/binding.json.",
        ]
          .filter(Boolean)
          .join("\n");
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return `Failed to preview v1 config: ${message}`;
      }
    }

    return "Usage: /import v1 [path] | /import v1 confirm";
  }

  private commandCancel(reason?: string): string {
    const cancelReason = reason?.trim() || "User issued /cancel command.";
    if (this.#events.hasPendingQuestion()) {
      this.#events.cancel(cancelReason);
      return `Cancelled pending question: ${cancelReason}`;
    }
    if (this.#activeJob) {
      this.#abortController?.abort(new Error(cancelReason));
      this.#events.cancel(cancelReason);
      const prev = this.#activeJob.issueKey;
      this.#activeJob = null;
      return `Cancelled active job ${prev}: ${cancelReason}`;
    }
    return "No active job or question to cancel.";
  }

  async start(): Promise<void> {
    await this.initialize();
    this.renderBanner();

    this.#running = true;
    this.#readlineInterface = createInterface({
      input: this.#input,
      output: this.#output,
      prompt: "neogent> ",
    });

    this.#readlineInterface.prompt();

    for await (const line of this.#readlineInterface) {
      if (!this.#running) break;
      const result = await this.executeCommand(line);
      if (result) {
        this.writeln(result);
      }
      if (!this.#running) break;
      if (this.#events.hasPendingQuestion()) {
        const q = this.#events.getPendingQuestion();
        const isWizard =
          q?.prompt.startsWith("Enter Jira") || q?.prompt.startsWith("Enter Bitbucket");
        this.#readlineInterface.setPrompt(
          isWizard ? `? ${q?.prompt}: ` : `? Answer (or /cancel): `,
        );
      } else if (this.#activeJob?.status === "running") {
        continue;
      } else {
        this.#readlineInterface.setPrompt("neogent> ");
      }
      this.#readlineInterface.prompt();
    }

    this.cleanup();
  }

  cleanup(): void {
    this.#running = false;
    this.#abortController?.abort();
    this.#unsubscribeEvents?.();
    this.#unsubscribeEvents = undefined;
  }
}
