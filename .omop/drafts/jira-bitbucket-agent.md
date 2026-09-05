---
slug: jira-bitbucket-agent
status: plan-written
intent: clear
pending-action: user chooses execution or high-accuracy review
approach: Cloud-first local work orchestrator with read-only Jira/Bitbucket ingestion, an isolated-worktree coding runner, manual approval by default for every durable or remote action, individually configurable automation toggles, and permanently read-only existing-PR summaries.
---

# Draft: jira-bitbucket-agent

## Components (topology ledger)
<!-- Lock the SHAPE before depth. One row per top-level component that can succeed or fail independently. -->
1 | Secure local API and validated configuration | active | server/index.ts:24-69, server/config.ts:31-49
2 | Jira Cloud issue ingestion and classification | active | server/index.ts:72-96, shared/types.ts:80-209
3 | Bitbucket Cloud repository/PR ingestion | active | server/providers.ts:50-79, server/report.ts:44-72
4 | Isolated repository workspace and restricted validation runner | active | server/git.ts:16-27, server/git.ts:357-369
5 | Durable job state, approval policy, and audit ledger | active | no existing implementation
6 | Coding-agent execution adapter | active | server/providers.ts:81-195 has text generation only
7 | Inbox, job review, approval, and PR-summary UI | active | web/src/App.tsx:54-482, web/src/api.ts:22-89

## Open assumptions (announced defaults)
<!-- Record any default you adopt instead of asking, so the user can veto it at the gate. -->
Hosting | Jira Cloud and Bitbucket Cloud first; Data Center deferred | Their APIs/auth differ materially; Cloud is the approved first-release target | yes
Triggering | manual refresh plus bounded polling while the local app runs; no inbound webhooks | a localhost-only OSS app cannot reliably receive cloud webhooks without a relay | yes
Agent backend | typed runner interface with a Codex CLI adapter first | avoids embedding a new unsafe tool loop into the existing report-only LLM adapter | yes
Repository isolation | one generated worktree and branch per Jira issue; never edit the active checkout | protects user work and makes rollback explicit | no for v1
Testing | TDD with Vitest unit/integration tests and Playwright critical-flow E2E | repository currently has no tests; approved ECC baseline requires all three levels | yes
Persistence | atomic JSON state under a gitignored local data directory; serialized job mutation | smallest durable design for a single-user local server | yes

## Findings (cited - path:lines)

- Current product performs one report LLM call and explicitly has no agent loop: README.md:115-127, server/report.ts:61-72.
- Current API trusts asserted JSON bodies and has no size/origin boundary: server/index.ts:24-28,43-132.
- Current provider draft can combine caller-selected baseUrl/apiKeyEnv and forward an environment secret: server/index.ts:57-65, server/providers.ts:19-29,61-78.
- Git execution already uses shell-safe argument arrays and should remain the command-execution pattern: server/git.ts:16-27.
- Existing config keeps API keys in environment variables, not persisted JSON: shared/types.ts:7-9, server/providers.ts:22-28.
- Existing PR/task types and execution state do not exist: shared/types.ts:80-209.
- Existing UI is a single large setup/report component and needs feature-boundary extraction: web/src/App.tsx:54-482.
- Official Jira Cloud enhanced JQL search supports assigned-issue ingestion: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
- Official Bitbucket Cloud PR endpoints expose PR metadata, commits, comments, diff and diffstat: https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/

## Decisions (with rationale)

- Manual mode is the default.
- Auto-commit, auto-push, auto-create-PR, auto-comment-Jira, and auto-transition-Jira are independent opt-in toggles.
- Existing pull requests are permanently read-only: summarize only; never comment, approve, request changes, decline, merge, or update.
- Auto-merge and auto-approve are unsupported in every mode.
- Remote credentials remain environment-backed and least-privilege; they are never returned by APIs or written to config/state/audit files.
- Jira/PR descriptions, comments, diffs, and repository files are untrusted content and cannot override system policy or authorize actions.
- Every Jira execution uses a generated worktree/branch, refuses a conflicting existing worktree, and records recoverable state.
- A Codex CLI runner is the first coding backend behind an interface; absence of the executable is a surfaced non-destructive job failure.

## Scope IN

- Jira Cloud assigned-issue listing, issue detail ingestion, classification, execution eligibility, optional comment and transition.
- Bitbucket Cloud repository mapping, existing PR listing/details/diff/comments/CI-state ingestion, and summary generation.
- Local job queue, audit history, worktree lifecycle, restricted validation commands, generated patch, and approval UI.
- Manual and per-action automatic policies with manual defaults.
- Tests, security boundaries, documentation, migration of config, and observable browser/API workflows.

## Scope OUT (Must NOT have)

- Jira Data Center and Bitbucket Data Center.
- Public webhook receiver or hosted relay.
- Editing, commenting on, approving, declining, merging, or otherwise mutating existing PRs.
- Auto-merge, auto-approve, force-push, deletion of user branches/worktrees, arbitrary shell strings, dependency installation, database migration, or destructive test commands.
- Modification of the user's active checkout.
- Silent remote actions or hidden transmission of Jira/repository content to an LLM.

## Open questions

None. The user approved manual-by-default behavior with independent automation toggles; remaining technical choices use the announced defaults above.

## Approval gate
status: approved by user; plan generated at `.omop/plans/jira-bitbucket-agent.md`
approved scope: manual default; individual auto-action toggles; existing PRs read-only summaries; no auto-merge/approve
<!-- When exploration is exhausted and unknowns are answered, set status: awaiting-approval. -->
<!-- That durable record is the loop guard: on a later turn read it and resume at the gate instead of re-running exploration. -->
