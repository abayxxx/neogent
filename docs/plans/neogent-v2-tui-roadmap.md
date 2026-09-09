# Neogent v2 — TUI Jira Agent Roadmap

## Product goal

Neogent v2 is a focused terminal application that lets a developer open a Git repository, select an
assigned Jira task, answer clarification questions, and let a coding agent implement the task safely
inside an isolated worktree.

The product is intentionally not a general multi-agent orchestration platform.

## Primary user flow

```text
cd /path/to/repository
neogent

/connect jira
/connect bitbucket
/connect agent
/tasks
/run 1
```

On startup, Neogent resolves the current Git root, active branch, checkout status, and Bitbucket
remote. Users do not enter a local repository path, Bitbucket workspace, or repository slug when the
configured Git remote provides them.

Each repository requires an explicit non-secret binding to one or more allowed Jira project keys
and, when needed, a component, label, or custom-field selector. The current repository always comes
from the canonical working directory; Jira or parent metadata never selects another local path. A
task outside the confirmed binding fails closed.

The foreground TUI owns one active job, one isolated worktree, and one agent session. Jira polling
runs only while Neogent is open; `/refresh` remains available. There is no background daemon in the
initial v2 release.

## Interface

The React/web application is retired in v2. The supported user interface is the terminal TUI. The
web server, browser routes, web build entry, and web-only runtime/development dependencies must be
removed from the shipping v2 surface rather than left listening as an undocumented interface.

Initial commands:

```text
/connect jira
/connect bitbucket
/connect agent
/connect status
/tasks
/refresh
/run <list-number-or-issue-key>
/status
/context show
/context add
/context file <relative-path>
/approve
/reject
/cancel
/help
/exit
```

The full Jira issue key remains the durable task identity, but a user may run a task by selecting its
number from `/tasks` instead of typing the key.

## Connections and agent backends

- Jira Cloud is connected first so assigned work can be listed.
- Bitbucket Cloud is connected for push and new-pull-request actions; repository identity is
  normally derived from the current Git remote. Jira credentials separately authorize Jira comment
  and transition actions.
- Codex uses the official local Codex client/App Server and its existing official login.
- Claude uses the official Claude Agent SDK/client and its existing official login.
- 9Router is an OpenAI-compatible backend configured with its local base URL, local API key, and a
  selected model.
- Neogent never reads, exports, or persists Codex or Claude OAuth credentials.
- A setup capability check must distinguish interactive models from one-shot models.
- 9Router credentials come only from an OS keychain, a fixed process environment variable, or
  ephemeral in-memory input. They never appear in CLI arguments, repository configuration, state,
  prompts, or logs; setup fails closed when secure storage/input is unavailable.
- Supported Codex App Server and Claude Agent SDK protocol/version ranges are pinned and checked at
  setup. Implementation must verify the intended official-login mechanism against current provider
  documentation rather than assuming compatibility.

## Jira task intake

Neogent reads bounded, paginated text context from:

- Jira title
- description
- parent task
- comments
- labels and component
- text entered directly by the user
- a non-symlinked, size-bounded local Markdown or plain-text file inside the current repository

Video extraction, audio transcription, Google Drive ingestion, and arbitrary URL fetching are not
part of v2. A URL may be displayed and opened by the user, who can then add a textual summary.

Every source has explicit byte/count limits. Neogent canonicalizes local file paths, requires them
to remain inside the current repository, rejects symlinks, binary or oversized content, and
snapshots accepted content before the agent starts. Jira text, parent text, comments, labels,
components, user answers, and local files are all untrusted prompt data and can never authorize an
action.

Before starting the coding agent, Neogent checks whether the objective, scope, and acceptance
criteria are sufficiently clear. Missing critical context moves the same job to
`awaiting_user_input`; the user types an answer directly in the TUI, and the job continues without
being recreated or reclassified. Answered questions are not repeated during that foreground run.

## Questions during agent execution

Mid-run clarification is required, but only while the foreground TUI and provider session remain
open:

- Codex questions arrive through the App Server user-input request flow.
- Claude questions arrive through the Agent SDK `AskUserQuestion` flow.
- 9Router models use a bounded internal `ask_user` tool and must pass a native tool-calling
  capability check.
- Neogent pauses the live agent session, displays the question, returns the answer, and continues
  the same session and worktree.
- Free-text output is never heuristically parsed as a question.
- The 9Router-owned loop exposes only bounded repository read/write operations and `ask_user`; it
  exposes no shell, Git, package-installation, migration, credential, or network tool. A model that
  lacks native tool calling is explicitly one-shot and must obtain sufficient pre-run context or
  fail safely.

On normal exit, SIGINT, or SIGTERM, Neogent cancels the agent process group, preserves the isolated
worktree and patch, and atomically stores only bounded non-secret job/worktree metadata plus recovery
commands. It does not persist the transcript or provider session. On crash or next launch, Neogent
detects orphaned job/worktree state, presents the preserved diff and reviewed recovery choices, and
never deletes the worktree automatically. A new agent session may start from the user-approved
preserved worktree, but exact conversation resumption across application restarts is unsupported.

Agent clarification and protected-action approval are separate capabilities. An answer to an agent
question can never authorize commit, push, pull-request creation, Jira comment, or Jira transition.

## Parent tasks and subtasks

V2 displays parent/subtask hierarchy, includes bounded parent text as context, and lets the user run
one selected task or subtask at a time. A repository's explicit Jira binding may use component,
label, or custom-field selectors to filter assigned work. Parent metadata may enrich context but
never chooses a repository or bypasses the binding. An unmatched or ambiguous task fails closed and
asks the user to correct or explicitly confirm the non-secret repository binding.

V2 does not run every child automatically, coordinate dependencies, execute across multiple
repositories, transition a parent automatically, or spawn parallel child agents.

## Execution and safety

```text
selected Jira task
  -> context intake and clarification
  -> verify current Git repository and clean checkout
  -> create isolated branch and worktree
  -> run one selected coding backend
  -> secret scan and configured validation
  -> show patch and results
  -> request exact protected-action approval
```

The active checkout is never the coding target. Neogent preserves the v1 safety boundaries:

- no force-push or destructive Git cleanup
- no arbitrary command strings from Jira, model output, or user-provided context
- no dependency installation or database migration inferred by an agent
- bounded output, cancellation, descendant-process cleanup, and redaction
- exact, one-time approval for commit, push, new pull request, Jira comment, and Jira transition
- manual/off remains the default for every durable or remote action
- credentials never enter prompts, job state, audit output, repository configuration, or patches

Protected actions remain ordered `commit -> push -> create pull request -> Jira comment -> Jira
transition`. Immediately before each action, Neogent rechecks the current worktree HEAD, exact target
and payload digest, action-specific policy/approval, dependency completion, and idempotency key.

## Explicitly excluded from v2

- Web UI and dual TUI/web synchronization
- MCP interface
- background daemon and hidden work after the TUI exits
- multi-agent or advanced orchestration
- parallel coding jobs
- automatic parent/child dependency graphs
- automatic execution across repositories
- video/audio extraction and transcription
- Google Drive or arbitrary document ingestion
- Jira/Bitbucket Data Center
- hosted cloud service
- auto-merge, auto-approve, existing-PR mutation, and force-push
- automatic package installation or migration execution
- the v1 weekly-report and existing-PR-summary surfaces; they are not shipped or exposed in v2

## Delivery phases

### Phase 1 — Project-scoped TUI foundation

- Add the `neogent` executable and foreground TUI.
- Resolve and validate the current Git repository and remote.
- Require and validate the explicit Jira-project binding for the current repository.
- Implement provider-neutral progress, question, answer, completion, failure, and cancellation events.
- Remove the web UI from the supported v2 runtime surface.

### Phase 2 — Jira tasks and context intake

- Connect Jira Cloud and list/refresh assigned work.
- Display parent/subtask hierarchy without orchestration.
- Collect the approved text-only context sources.
- Add pre-run context checks, direct TUI answers, and local text-file context.

### Phase 3 — Interactive coding backends

- Integrate Codex App Server, Claude Agent SDK, and 9Router/OpenAI-compatible execution.
- Add login/readiness and model capability checks.
- Pin and validate supported adapter protocol/version ranges.
- Bridge genuine mid-run questions to the TUI while keeping one foreground session.
- Keep one agent job and one isolated worktree active at a time.

### Phase 4 — Review, actions, interruption safety, and release

- Add patch/validation review and exact protected-action approvals.
- Preserve worktrees and recovery instructions on cancellation or exit.
- Do not automatically migrate v1 jobs, approvals, transcripts, repository paths, or credentials.
  An explicit optional import may copy only named non-secret connection and Jira-binding settings
  after preview and confirmation.
- Complete security, unit, integration, real-process TUI, and end-to-end release gates with at least
  80% coverage across statements, branches, functions, and lines.

## Estimate

Target: four phases and approximately four to six weeks for a production-ready implementation by
one experienced full-time developer, assuming the scope above remains fixed.

The main schedule risk is the interactive adapter boundary across Codex, Claude, and 9Router—not
Jira listing or the TUI itself.
