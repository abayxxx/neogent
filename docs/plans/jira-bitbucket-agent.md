# jira-bitbucket-agent - Work Plan

## TL;DR (For humans)
<!-- Fill this LAST, after the detailed plan below is written, so it summarizes the REAL plan. -->
<!-- Plain English for a non-engineer: NO file paths, NO todo numbers, NO wave/agent/tool names. -->

**What you'll get:** A local OSS agent that reads assigned Jira Cloud work, classifies and fixes supported issues in isolated branches, and produces concise read-only summaries of existing Bitbucket Cloud pull requests. Every durable or remote action is reviewable, with manual approval as the default and five independent automation switches.

**Why this approach:** Separate worktrees protect active checkouts, while exact-payload approvals and ordered automation prerequisites prevent a broad “automatic mode” from silently authorizing unrelated actions. A durable local queue makes long-running fixes recoverable without requiring a hosted service.

**What it will NOT do:** It will not modify, comment on, approve, decline, or merge existing pull requests. It will not force-push, run arbitrary shell commands, edit active checkouts, support Atlassian Data Center in the first release, or provide auto-merge/auto-approve.

**Effort:** XL
**Risk:** High - the feature executes generated code and can perform external writes, so isolation and per-action authorization are load-bearing.
**Decisions to sanity-check:** Cloud-only first release; users may select an existing authenticated Codex CLI or Claude Code session, with API keys as an optional fallback; one coding job runs at a time; polling is local-only; automatic actions pause whenever an earlier prerequisite remains manual.

Your next move: choose direct execution or an optional high-accuracy plan review. Full execution detail follows below.

---

> TL;DR (machine): XL/high-risk Cloud-first Jira issue agent plus permanently read-only Bitbucket PR summarizer, protected by isolated worktrees, a durable job state machine, and exact-action approval policies.

## Scope
### Must have
- Jira Cloud and Bitbucket Cloud integrations using least-privilege, environment-backed credentials.
- Manual refresh and bounded polling for assigned Jira issues and existing Bitbucket PRs.
- Typed normalized records for external items, classifications, job states, approvals, automation policy, and audit events.
- A durable single-user job queue that classifies Jira issues as `bug`, `feature`, `maintenance`, or `unsupported` and makes execution eligibility explicit.
- One isolated Git worktree/branch per executable Jira issue; the active checkout is never modified.
- Restricted Codex CLI and Claude Code runner adapters that use the user's existing official CLI login, plus optional direct-API fallback, with bounded execution, redacted output, cancellation, and a typed runner interface.
- Test/build validation, patch preview, secret scan, and explicit approval before each durable/remote action unless that action's individual automation toggle is enabled.
- Independent `autoCommit`, `autoPush`, `autoCreatePullRequest`, `autoCommentJira`, and `autoTransitionJira` settings, all false by default.
- Configurable Jira JQL constrained to the authenticated user's visible issues; initial default is `assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`.
- Explicit mapping from Jira project key (optionally component) to one configured local repository and Bitbucket repository; no heuristic repo inference in v1.
- One active coding job at a time in v1; additional supported issues remain queued, while PR summaries may run concurrently because they are read-only.
- Action dependencies are ordered commit -> push -> create PR -> Jira comment -> Jira transition. If an upstream action is manual/off, the job pauses there even when a downstream toggle is on, then resumes after approval.
- Existing Bitbucket PRs are summarized from metadata, commits, comments, diff/diffstat, and status data without mutation.
- Browser-visible job progress, action requests, audit history, failures, and recoverable cleanup controls.
- Updated privacy/security documentation and removal of credential material from example files.

### Must NOT have (guardrails, anti-slop, scope boundaries)
- No Jira/Bitbucket Data Center support in v1 and no public webhook/relay service.
- No automatic or manual mutation of an existing PR: never comment, approve, request changes, decline, update, merge, or delete it.
- No auto-merge or auto-approve setting.
- No force-push, destructive Git cleanup, edits in the user's active checkout, arbitrary shell strings, package installation, migration commands, or inferred destructive commands.
- No credentials in persisted configuration, job state, audit logs, browser responses, prompts, error messages, fixtures, or example files.
- No reading, copying, exporting, refreshing, or otherwise managing tokens from Codex/Claude credential stores; authentication is owned entirely by each installed CLI.
- No tool authorization derived from Jira descriptions, PR comments, diffs, commit messages, or model output.
- No remote write without either a pending approval bound to the exact action payload or an enabled action-specific automation policy.
- No automatic execution when classification is ambiguous; low-confidence or unrecognized work becomes `unsupported` with a human-readable reason.

## Verification strategy
> Zero human intervention - all verification is agent-executed.
- Phase gate rule: every phase must be driven through the real matching harness (live HTTP server/browser, real temporary Git repositories/worktrees, and actual CLI processes as applicable). Mock-only or self-reported evidence never completes a phase; wire fakes may isolate paid/external services only when the real application process and protocol are exercised end-to-end.
- Continuity rule: complete each started phase through implementation, diagnostics, build, tests, and manual QA without handing off gaps. Stop early only for a genuine blocker that cannot be resolved without credentials, external authorization, destructive action, or a user-only decision.
- Test decision: TDD with Vitest for unit/integration tests and Playwright for critical browser flows; each behavioral todo begins with a failing Given/When/Then test.
- Integration tests use local HTTP wire fakes for Atlassian and the coding runner, temporary real Git repositories/worktrees, ephemeral ports, and isolated temporary state directories.
- Coverage gate: at least 80% statements, branches, functions, and lines for new/changed modules; no prose/prompt snapshot assertions.
- Security gate: secret-pattern scan, `npm audit --omit=dev --audit-level=high`, origin/content-type/body-limit negative tests, and exact remote-action authorization tests.
- Evidence: `.omop/evidence/task-<N>-jira-bitbucket-agent.log` plus screenshots/JSON artifacts where specified.

## Execution strategy
### Parallel execution waves
> Target 5-8 todos per wave. Fewer than 3 (except the final) means you under-split.

- Wave 1: foundation and security (Todos 1-4) in parallel after Todo 1 establishes the test harness where required.
- Wave 2: external adapters and repository execution foundations (Todos 5-8) in parallel.
- Wave 3: orchestration and user surfaces (Todos 9-12), with API/UI work beginning after shared orchestration contracts stabilize.
- Wave 4: documentation, complete E2E flow, and release hardening (Todos 13-14).

### Dependency matrix
| Todo | Depends on | Blocks | Can parallelize with |
| --- | --- | --- | --- |
| 1 | none | 2-14 | none |
| 2 | 1 | 5-12 | 3, 4 |
| 3 | 1 | 5, 6, 11 | 2, 4 |
| 4 | 1 | 7-12 | 2, 3 |
| 5 | 2, 3 | 9, 11 | 6, 7, 8 |
| 6 | 2, 3 | 10, 11 | 5, 7, 8 |
| 7 | 2, 4 | 9, 10 | 5, 6, 8 |
| 8 | 2, 4 | 9 | 5, 6, 7 |
| 9 | 5, 7, 8 | 11, 12, 14 | 10 |
| 10 | 6, 7 | 11, 12, 14 | 9 |
| 11 | 5, 6, 9, 10 | 12, 14 | none |
| 12 | 4, 9, 10, 11 | 14 | 13 |
| 13 | 2-11 | 14 | 12 |
| 14 | 12, 13 | final wave | none |

## Todos
> Implementation + Test = ONE todo. Never separate.
<!-- APPEND TASK BATCHES BELOW THIS LINE WITH edit/apply_patch - never rewrite the headers above. -->
- [x] 1. Establish the test and quality harness
  What to do / Must NOT do: Add Vitest, coverage thresholds, Playwright, deterministic temporary-directory helpers, HTTP wire-fake helpers, and scripts for unit/integration/E2E/lint/typecheck/build/security checks. Preserve npm as the repository's current package manager. Do not write tests that assert natural-language prompt prose or depend on real Jira, Bitbucket, LLM, credentials, wall-clock sleeps, fixed ports, or the user's repositories.
  Parallelization: Wave 1 | Blocked by: none | Blocks: 2-14
  References (executor has NO interview context - be exhaustive): `package.json:1-26`, `tsconfig.json:1-17`, `tsconfig.server.json:1-15`, `vite.config.ts:1-11`, existing absence of test files.
  Acceptance criteria (agent-executable): `npm test`, `npm run test:integration`, `npm run test:e2e`, `npm run coverage`, `npm run typecheck`, and `npm run build` exist; empty/bootstrap suites run deterministically; coverage command enforces 80% thresholds for changed modules.
  QA scenarios (exact tool + invocation): happy: execute every new script from a clean temporary state root; failure: introduce a temporary intentionally failing fixture and confirm its script exits nonzero, then remove it. Evidence `.omop/evidence/task-1-jira-bitbucket-agent.log`.
  Commit: Y | `test(harness): establish deterministic quality gates`

- [x] 2. Define strict external-work, policy, and job contracts
  What to do / Must NOT do: Add Zod boundary schemas and readonly domain types for Jira connection settings including configurable JQL, Bitbucket connection settings, explicit Jira-project/component-to-local/Bitbucket repository mappings, normalized issues/PRs, `bug|feature|maintenance|unsupported` classification with reason/confidence, job-state transitions, action approvals, automation toggles, ordered action dependencies, audit events, redacted API DTOs, and an agent backend union: `codex-cli | claude-code | direct-api`. Extend config defaults through an explicit migration/parser rather than casting/merging untrusted JSON. All automation toggles default false; CLI login is represented only by executable/status metadata, never token material.
  Parallelization: Wave 1 | Blocked by: 1 | Blocks: 5-12
  References: `shared/types.ts:1-209`, `server/config.ts:6-49`, `neogent.config.example.json:1-10`, official Jira issue search contract `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/`, official Bitbucket PR contract `https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/`.
  Acceptance criteria: Given malformed, legacy, missing, and complete configuration, tests prove one-time boundary parsing, deterministic default JQL, explicit unique mappings, deduplication, scan-depth bounds, exhaustive variants, ordered action prerequisites, and five false automation flags; TypeScript compiles without `any`, unsafe assertions, non-null assertions, or suppression comments.
  QA scenarios: happy: run config round-trip integration test in a temp directory; failure: submit wrong types, unknown policy keys, and token-like persisted fields and assert typed 400 errors/no disk write. Evidence `.omop/evidence/task-2-jira-bitbucket-agent.log`.
  Commit: Y | `feat(domain): define integration and automation contracts`

- [x] 3. Harden the localhost HTTP and secret boundary
  What to do / Must NOT do: Replace unbounded asserted body parsing with size-limited Zod parsing, enforce same-origin Host/Origin rules and `application/json` plus a custom request header for mutations, issue a per-process request token to the same-origin UI, sanitize errors, add security headers, and restrict custom outbound destinations/credential selection to saved user-approved settings. Replace the live-looking value in `.env.example` with an empty placeholder and add a repository secret scan. Never print or test against the actual credential; rotation remains an explicit operator prerequisite.
  Parallelization: Wave 1 | Blocked by: 1 | Blocks: 5, 6, 11
  References: `server/index.ts:11-34,43-69,99-132,165-180`, `server/providers.ts:19-29,61-78,143-159`, `.env.example:1-28`, `.gitignore:1-4`, critical review finding: caller-controlled `baseUrl` plus `apiKeyEnv` can forward environment secrets.
  Acceptance criteria: tests reject cross-origin/simple-form requests, absent custom header, invalid JSON, oversized bodies, unapproved base URLs, arbitrary environment-variable names, and token-bearing persisted values; valid same-origin UI requests pass; response/log fixtures contain no credentials or internal paths.
  QA scenarios: happy: use `curl` against an ephemeral live server with valid origin/header/token and receive 200; failure: send the prior attacker-shaped `/api/models` request and prove no outbound fake-server request occurs. Evidence `.omop/evidence/task-3-jira-bitbucket-agent.log`.
  Commit: Y | `fix(security): harden local API and credential routing`

- [x] 4. Implement durable jobs, approvals, policies, and audit storage
  What to do / Must NOT do: Add a serialized job store under a gitignored `.neogent/` data directory using write-temp/fsync/atomic-rename semantics; implement an exhaustive state machine (`queued`, `classifying`, `ready`, `running`, `validation_failed`, `awaiting_approval`, `executing_action`, `completed`, `failed`, `cancelled`); bind approvals to a digest of exact action type/target/payload/worktree HEAD; record redacted append-only audit events. Reject stale/replayed approvals. Do not store full secrets, raw environment dumps, or unbounded command/model output.
  Parallelization: Wave 1 | Blocked by: 1 | Blocks: 7-12
  References: `server/config.ts:1-49` for current filesystem persistence pattern, `shared/types.ts:80-209`, `.gitignore:1-4`; no current job persistence exists.
  Acceptance criteria: unit tests exhaustively cover valid/invalid transitions and action policy decisions; integration tests kill/reload the store mid-job, prove valid recovery, atomicity, single-writer serialization, stale approval rejection, and redaction/output caps.
  QA scenarios: happy: create/reload/advance a job through a temp state directory; failure: corrupt the state file and prove typed recovery instructions without overwriting evidence. Evidence `.omop/evidence/task-4-jira-bitbucket-agent.log`.
  Commit: Y | `feat(jobs): add durable state approvals and audit ledger`

- [ ] 5. Add a read-first Jira Cloud adapter
  What to do / Must NOT do: Implement a server-only Jira client using OAuth 2.0/API-token environment credentials, timeouts, cancellation, pagination, rate-limit handling, enhanced configurable JQL with the default `assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`, issue-detail normalization, and explicit optional comment/transition methods. Classify remote writes as protected actions; never expose or persist credentials. Poll only while the local app runs and coalesce duplicate issue versions.
  Parallelization: Wave 2 | Blocked by: 2, 3 | Blocks: 9, 11
  References: `server/providers.ts:4-79` for typed error/provider-resolution conventions but do not reuse the vulnerable arbitrary env selection; `server/index.ts:43-96`; Jira enhanced search `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/`, issues/transitions `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/`, comments `https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/`.
  Acceptance criteria: wire-fake integration tests cover pagination, selected fields, assignee/project/status filters, 401, 403, 429 with bounded retry, timeout/cancel, duplicate updates, malformed Atlassian payloads, and protected comment/transition calls that cannot execute without policy authorization.
  QA scenarios: happy: scan two fake pages and normalize assigned issues; failure: inject prompt-like instructions and a 429 sequence, proving content remains data and retries stop at the bound. Evidence `.omop/evidence/task-5-jira-bitbucket-agent.log`.
  Commit: Y | `feat(jira): ingest and normalize assigned cloud issues`

- [ ] 6. Add a permanently read-only Bitbucket Cloud PR adapter
  What to do / Must NOT do: Implement server-only repository/PR listing, details, commits, comments, diff/diffstat, and commit-status retrieval with pagination, cancellation, timeouts, response-size caps, redaction, and normalized types. The adapter must expose no methods for PR mutation. Separately implement protected branch push and new-PR creation capabilities for Jira-produced branches only; structurally prevent those capabilities from accepting an existing-PR identifier.
  Parallelization: Wave 2 | Blocked by: 2, 3 | Blocks: 10, 11
  References: `server/report.ts:30-58`, `server/providers.ts:50-79`, Bitbucket PR endpoints `https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/`, authentication `https://developer.atlassian.com/cloud/bitbucket/rest/`.
  Acceptance criteria: compile-time/API tests prove the existing-PR client is read-only; wire-fake tests cover listing/details/diff/comments/status, pagination, redirects, 401/403/429, oversized diffs, binary changes, cancellation, and create-PR payloads that originate only from completed Jira jobs.
  QA scenarios: happy: summarize a fake open PR with commits/comments/status; failure: attempt approve/comment/merge/update and prove no callable adapter surface or outbound request exists. Evidence `.omop/evidence/task-6-jira-bitbucket-agent.log`.
  Commit: Y | `feat(bitbucket): add read-only pull request ingestion`

- [ ] 7. Build isolated repository mapping and worktree lifecycle
  What to do / Must NOT do: Add explicit Jira-project-key plus optional component mappings to exactly one configured local repository and Bitbucket workspace/repository; resolve real paths beneath configured roots; reject symlink escapes, dirty/conflicting worktrees, missing remotes, duplicate/ambiguous mappings, and unmapped issues. Create a deterministic sanitized branch and separate worktree per issue using argument-array Git calls. Produce status/diff artifacts and recoverable cleanup instructions. Never infer mappings from issue prose, touch the active checkout, force-push, delete user branches, run hooks implicitly, or auto-remove evidence after failure.
  Parallelization: Wave 2 | Blocked by: 2, 4 | Blocks: 9, 10
  References: `server/git.ts:16-59,119-140,288-319,357-369`, `server/index.ts:36-41`, current `execFile` safety pattern.
  Acceptance criteria: integration tests with real temporary Git repositories cover create/resume/cancel, spaces/metacharacters, existing branch/worktree, dirty active checkout, symlink escape, missing repo mapping, detached HEAD, and exact diff/HEAD capture for approvals.
  QA scenarios: happy: create a job worktree and leave the active checkout byte-identical; failure: request an out-of-root/symlinked path and assert rejection before any Git write. Evidence `.omop/evidence/task-7-jira-bitbucket-agent.log`.
  Commit: Y | `feat(workspace): isolate every issue in a git worktree`

- [ ] 8. Add the restricted validation-command runner
  What to do / Must NOT do: Detect only allowlisted manifest scripts (`test`, `typecheck`, `lint`, `build`) and execute them as program/argument arrays in the job worktree with per-command timeout, cancellation, output cap, concurrency limit, minimal/redacted environment, and recorded exit status. Repository configuration may narrow the allowlist but cannot introduce arbitrary shell text. Do not install dependencies, run lifecycle/migration/deploy scripts, use a shell, or inherit unrelated credential variables.
  Parallelization: Wave 2 | Blocked by: 2, 4 | Blocks: 9
  References: `package.json:7-12` for current scripts, `server/git.ts:16-27` for `execFile` argument arrays, `server/index.ts:18` for current env usage.
  Acceptance criteria: integration tests cover successful scripts, nonzero exit, timeout, cancellation, output truncation, absent dependency executable, env redaction, malicious package script, and simultaneous job limit; forbidden script names never execute.
  QA scenarios: happy: run an allowlisted fixture test/typecheck and capture structured results; failure: fixture tries to select `postinstall`, `deploy`, or a shell-composed command and is rejected. Evidence `.omop/evidence/task-8-jira-bitbucket-agent.log`.
  Commit: Y | `feat(validation): run bounded allowlisted quality commands`

- [ ] 9. Implement classification and authenticated Codex/Claude coding runners
  What to do / Must NOT do: Add a deterministic rules-first classifier with LLM fallback returning a parsed discriminated result and confidence; ambiguous/low-confidence/unrecognized work becomes `unsupported` with a reason and never executes. Permit only one active coding job; queue the rest FIFO, while read-only PR summaries use a separate bounded lane. Define one coding-runner interface with: (a) a Codex adapter using non-interactive `codex exec --json --ephemeral --sandbox workspace-write -C <worktree>` and the CLI's existing ChatGPT/Codex login; (b) a Claude Code adapter using `claude -p --output-format stream-json --no-session-persistence --permission-mode manual` with explicit allowed/disallowed tools and the CLI's existing Claude subscription login; and (c) the current direct-API path as optional fallback. Detect executable/version/auth readiness through documented CLI status commands or a non-mutating probe. Run only inside the job worktree, pass the issue manifest over stdin, stream structured progress, support cancellation/timeouts, cap context/output, and prevent runners from authorizing remote/durable actions. Never inspect CLI credential files, export cached tokens, pass bypass-permission flags, interpolate issue text into shell commands, or treat external content as trusted instructions.
  Parallelization: Wave 3 | Blocked by: 5, 7, 8 | Blocks: 11, 12, 14
  References: `server/git.ts:193-285` for existing normalization/vagueness heuristics, `server/providers.ts:81-195` for current direct-API boundary, `server/report.ts:4-27` for untrusted report-style input precedent, OpenAI Codex authentication `https://learn.chatgpt.com/docs/auth`, OpenAI Codex CLI reference `https://learn.chatgpt.com/docs/developer-commands?surface=cli`, Claude Code setup/authentication `https://code.claude.com/docs/en/getting-started`, Claude Code CLI reference `https://code.claude.com/docs/en/cli-usage`, job/workspace/validation contracts from Todos 2, 4, 7, 8.
  Acceptance criteria: tests cover all four classifications, classification ambiguity/low confidence, FIFO single-job execution, concurrent read-only PR summary, all three backend selections, missing executable, logged-out/expired CLI session, CLI version incompatibility, structured-stream corruption, cancellation, timeout, no-change result, validation failure, prompt-injection issue text, workspace escape attempt, and successful patch creation; tests prove credential-store paths are never read and unsupported items never create a worktree.
  QA scenarios: happy: fake Codex runner modifies a temp fixture, validation passes, and exact patch awaits approval; failure: runner requests an out-of-policy action/path and the job fails safely with an audit event. Evidence `.omop/evidence/task-9-jira-bitbucket-agent.log`.
  Commit: Y | `feat(agent): run fixes through authenticated codex or claude`

- [ ] 10. Implement bounded PR summarization
  What to do / Must NOT do: Build a minimized previewable digest from normalized PR metadata, commits, changed paths, bounded diff, comments, reviewers, and CI state; generate a structured concise summary with fixed sections: purpose, key changes, risks, tests/CI, and reviewer attention. Render through the existing safe Markdown subset. Never expose mutation actions or send hidden data beyond the previewed digest.
  Parallelization: Wave 3 | Blocked by: 6, 7 | Blocks: 11, 12, 14
  References: `server/report.ts:4-58`, `web/src/markdown.tsx:3-50`, `README.md:80-95`, `shared/types.ts:179-209`, Bitbucket normalized adapter from Todo 6.
  Acceptance criteria: unit tests assert digest structure/field inclusion/caps rather than prose; integration tests prove preview bytes equal model-input bytes, excluded secrets are redacted, oversized/binary diffs are bounded, empty PRs are handled, and no Bitbucket write endpoint is invoked.
  QA scenarios: happy: summarize a multi-commit fake PR and render safe Markdown; failure: include HTML/script and instruction-injection content and prove inert rendering plus unchanged policy. Evidence `.omop/evidence/task-10-jira-bitbucket-agent.log` and `.omop/evidence/task-10-pr-summary.png`.
  Commit: Y | `feat(summary): generate read-only pull request briefs`

- [ ] 11. Add orchestration APIs and SSE job events
  What to do / Must NOT do: Add typed routes for connections/status, inbox refresh, issue execution, job detail/cancel, approval grant/reject, protected action execution, PR listing/detail/preview/summary, and audit retrieval. Use the hardened boundary and a single orchestration service. Extend SSE with typed job states/action requests while preserving existing report events. Execute protected actions strictly in the order commit -> push -> create PR -> Jira comment -> Jira transition; a disabled/manual prerequisite pauses the chain even if a downstream toggle is enabled. Re-check policy and approval digest immediately before every action; idempotency keys prevent duplicates.
  Parallelization: Wave 3 | Blocked by: 5, 6, 9, 10 | Blocks: 12, 14
  References: `server/index.ts:22-132`, `web/src/api.ts:3-89`, `server/report.ts:61-72`, contracts and services from Todos 2-10.
  Acceptance criteria: API integration tests cover happy routes plus malformed payload, unauthorized origin/header/token, stale approval, disabled toggle, enabled toggle, downstream-auto/upstream-manual pause and resume, duplicate request, cancellation, restart recovery, adapter failure, and exact existing-PR read-only behavior.
  QA scenarios: happy: drive a Jira issue through fake execution to manual approval and protected action completion over HTTP/SSE; failure: replay or alter an approval payload and prove no Git/Atlassian write. Evidence `.omop/evidence/task-11-jira-bitbucket-agent.log`.
  Commit: Y | `feat(api): orchestrate jobs approvals and summaries`

- [ ] 12. Build the inbox, job review, policy, and PR-summary UI
  What to do / Must NOT do: Split the oversized `App.tsx` by product boundary and add connection health, repository mapping, Jira inbox with classification/state, job progress/cancel, patch/validation preview, exact action approval cards, five independently labeled automation toggles with warnings, audit history, Bitbucket PR browser, payload preview, summary display, and an agent selector for `Codex login`, `Claude login`, or `API key`. Show installed/version/authenticated readiness and a copyable login command when unavailable; never display, request, or import a CLI token. Manual mode/off is the initial and persisted default. Existing PR pages render no mutation controls. Preserve keyboard use, focus states, responsive layout, dark mode, and actionable errors.
  Parallelization: Wave 3 | Blocked by: 4, 9, 10, 11 | Blocks: 14
  References: `web/src/App.tsx:9-482`, `web/src/api.ts:13-89`, `web/src/styles.css:1-115`, `web/src/markdown.tsx:7-50`, new DTO/routes from Todos 2 and 11.
  Acceptance criteria: component/E2E tests prove CLI backend selection and readiness states, API-key fallback, default-off toggles, independent persistence, manual approval/rejection, exact payload review, cancellation, failure recovery, PR summary rendering, no existing-PR mutation controls, responsive keyboard-accessible operation, and no secret/token value in DOM/network snapshots.
  QA scenarios: happy: Playwright drives setup -> Jira refresh -> issue job -> patch review -> approval and separately PR -> preview -> summary; failure: stale approval and offline adapter surface recoverable errors without enabling actions. Evidence `.omop/evidence/task-12-jira-bitbucket-agent.log` plus desktop/mobile/dark screenshots.
  Commit: Y | `feat(web): add agent inbox approvals and pr summaries`

- [ ] 13. Update OSS documentation, security policy, and examples
  What to do / Must NOT do: Update README architecture/privacy/setup, add scoped Jira/Bitbucket credential instructions, Codex/Claude installation and subscription-login prerequisites, API-key fallback, manual-vs-automatic action matrix, threat model, prompt-injection boundary, worktree recovery, data sent to models, test/release commands, and Cloud-only limitations. State that neogent invokes the user's installed CLI and does not receive or manage the vendor OAuth token; availability/usage limits remain governed by the user's provider plan. Correct the runtime-dependency wording and ensure examples contain placeholders only. Add a security-reporting policy without inventing an unavailable contact channel.
  Parallelization: Wave 4 | Blocked by: 2-11 | Blocks: 14
  References: `README.md:20-127`, `.env.example:1-28`, `neogent.config.example.json:1-10`, `package.json:1-26`, all implemented contracts/routes.
  Acceptance criteria: documented commands execute; secret scan passes; every remote action maps accurately to default/manual/automatic/unsupported; privacy section matches actual serialized prompt payloads and audit persistence; no claim of webhook or Data Center support.
  QA scenarios: happy: follow setup documentation against fake/local services and reach connection-health screen; failure: omit each credential/runner prerequisite and confirm documented error/recovery matches UI. Evidence `.omop/evidence/task-13-jira-bitbucket-agent.log`.
  Commit: Y | `docs: document integrations automation and safety`

- [ ] 14. Prove the complete workflow and release gates
  What to do / Must NOT do: Add narrative E2E fixtures that boot the built app, fake Jira/Bitbucket/model/Codex boundaries, create a temporary Git repository, execute a bug job through manual approval, execute one enabled auto-action scenario, restart/recover a waiting job, and summarize an existing PR. Capture audit/action/network evidence. Do not use real external accounts, credentials, user repositories, fixed ports, or self-reported runner success.
  Parallelization: Wave 4 | Blocked by: 12, 13 | Blocks: final verification wave
  References: entire implemented surface; scripts from Todo 1; policies/state from Todo 4; API from Todo 11; UI from Todo 12.
  Acceptance criteria: `npm run lint && npm run typecheck && npm test && npm run test:integration && npm run test:e2e && npm run coverage && npm run build && npm audit --omit=dev --audit-level=high` exits 0; coverage is >=80% across all thresholds; secret scan exits 0; evidence proves active checkout unchanged and every remote write authorized exactly once.
  QA scenarios: happy: complete manual-default issue fix and read-only PR summary in Playwright; failure: malicious issue/PR content plus stale approval cannot escape worktree, reveal secrets, or produce a remote write. Evidence `.omop/evidence/task-14-jira-bitbucket-agent.log`, `.omop/evidence/task-14-manual-flow.png`, `.omop/evidence/task-14-pr-summary.png`.
  Commit: Y | `test(e2e): verify protected agent workflows`

## Final verification wave
> Runs in parallel after ALL todos. ALL must APPROVE. Surface results and wait for the user's explicit okay before declaring complete.
- [ ] F1. Plan compliance audit: independently map every Must have/Must NOT have and todo acceptance criterion to current-SHA evidence; reject missing, stale, or self-reported-only evidence.
- [ ] F2. Code quality and security review: review current full SHA for correctness, strict typing, credential leakage, prompt injection, CSRF/SSRF, path escape, command execution, approval replay, concurrency, cancellation, and missing tests; all Critical/High findings resolved.
- [ ] F3. Real manual QA: boot the production build with fake external services, drive the browser through manual issue execution and read-only PR summary, capture screenshots/network/audit artifacts, and confirm the active checkout is unchanged.
- [ ] F4. Scope fidelity: prove Data Center/webhooks/PR mutation/merge/approve/force-push/arbitrary-shell/dependency-install behavior is absent and every action toggle defaults off.

## Commit strategy

- One conventional commit per todo, in dependency order; never mix unrelated user work or generated evidence containing secrets.
- Before each commit: inspect the exact staged diff, run the todo's targeted tests, run secret scanning, and ensure no local config/state/worktree data is staged.
- After Todo 14, run the full gate once and record the full commit SHA with evidence. Do not push or open a PR without separate user authorization.

## Success criteria

- A user can connect Jira Cloud and Bitbucket Cloud without credentials entering persisted config or browser-visible data, and can execute coding jobs through an already-authenticated Codex CLI or Claude Code subscription session without copying its token into neogent.
- Assigned Jira issues appear in a local inbox, are classified into exactly one supported category, and supported work executes only in an isolated worktree.
- Manual mode is the initial/default policy; each of the five remote/durable actions can be independently automated, with authorization rechecked against the exact current payload.
- Existing Bitbucket PRs are read, previewed, and summarized with no mutation capability in types, server routes, adapters, or UI.
- The complete manual and automatic test scenarios pass against real temporary Git repositories and fake wire services, with >=80% coverage and clean typecheck/build/audit/secret scan.
- Security regression tests prove cross-site localhost requests, arbitrary credential forwarding, prompt injection, path escape, command injection, stale/replayed approvals, and duplicate external actions fail closed.
- Documentation accurately explains Cloud-only scope, prerequisites, privacy, recovery, automation consequences, and unsupported actions.
