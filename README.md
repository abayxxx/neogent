# neogent

neogent is a local, single-user developer assistant. It generates weekly reports from your own Git
commits, runs supported Jira Cloud issues in isolated Git worktrees, and creates read-only summaries
of existing Bitbucket Cloud pull requests.

The browser and server run on your machine. Jira, Bitbucket, and model providers remain external
services when connected; neogent itself is not deployed or hosted.

## Safety model

Jira descriptions, pull-request content, diffs, comments, commit messages, model output, and runner
output are untrusted data. They can influence a proposed patch or summary, but cannot authorize an
action. This is the prompt injection boundary: authorization comes only from a stored exact-payload
approval or the matching action-specific automation setting.

Coding runs in a dedicated branch and worktree. The active checkout is never the coding target. One
coding job runs at a time; read-only pull-request summaries may run concurrently.

Protected actions always follow this order:

| Action | Default | Automatic when its setting is enabled |
| --- | --- | --- |
| Commit changes | Manual/off | Yes |
| Push branch | Manual/off | Yes, after commit |
| Create pull request | Manual/off | Yes, after push |
| Comment on Jira | Manual/off | Yes, after pull-request creation |
| Transition Jira issue | Manual/off | Yes, after the Jira comment |
| Mutate, approve, decline, or merge an existing pull request | Unsupported | Never |

All five automation settings are `false` by default. Enabling a later action does not bypass an
earlier manual prerequisite. neogent never force-pushes, auto-merges, auto-approves, installs
dependencies, runs migrations, or accepts arbitrary shell commands from external or model content.

## Requirements

- Node.js 20 or newer
- Git on `PATH`
- Jira Cloud and Bitbucket Cloud accounts for the integration features
- One coding backend: an authenticated Codex CLI, authenticated Claude Code, or a configured model
  API key

Only Jira Cloud and Bitbucket Cloud are supported. Atlassian Data Center, webhooks, and a hosted
relay are outside the first release.

## Install and run

```bash
git clone https://github.com/<owner>/neogent.git
cd neogent
npm install
cp .env.example .env
npm run dev
```

Open <http://localhost:5273> during development. To run the built application:

```bash
npm run build
npm start
```

The production server listens on <http://localhost:3737> unless `PORT` is set. It accepts only
loopback Host values and protects browser mutations with same-origin and per-process request checks.

## Jira and Bitbucket credentials

Credentials are read from fixed environment variables; they are never accepted in browser settings
or written to `neogent.config.json`.

```dotenv
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=<jira-token>
BITBUCKET_USERNAME=<bitbucket-username>
BITBUCKET_APP_PASSWORD=<bitbucket-app-password>
```

Use dedicated, revocable credentials with access limited to the mapped projects and repositories.
Jira needs issue read access and, only when those protected actions are used, permission to add
comments and perform the intended transitions. Bitbucket needs repository and pull-request read
access; branch write and new-pull-request permissions are needed only for those protected actions.
Do not grant repository administration or pull-request merge permission.

Set the Jira site URL, Bitbucket workspace, and explicit repository mappings in **Agent workspace**.
Each mapping binds a Jira project (and optionally a component) to one local repository and one
Bitbucket Cloud repository. neogent does not infer a repository from issue text.

## Coding backends

### Codex CLI

Install the current [Codex CLI](https://learn.chatgpt.com/docs/codex/cli), launch it, and follow its
sign-in flow:

```bash
npm install -g @openai/codex
codex
```

Codex can use an eligible ChatGPT plan; availability and usage limits are controlled by that plan.
neogent invokes the installed `codex` executable. It does not receive or manage the Codex OAuth
token, inspect the Codex credential store, or log you in.

### Claude Code

Install Claude Code using an [official method](https://code.claude.com/docs/en/installation), then
authenticate and verify its status:

```bash
claude auth login
claude auth status --text
```

Claude Code supports eligible Claude subscriptions and Console/API billing. Provider eligibility,
billing, and usage limits remain controlled by Anthropic. neogent invokes the installed `claude`
executable and does not receive or manage its OAuth token or inspect its credential store.

### Direct API fallback

Select **API key fallback** and set only the environment variable for the chosen provider. Examples
are listed in `.env.example`; keys never belong in JSON configuration. The direct API runner applies
only bounded, schema-validated file operations inside the isolated worktree. It cannot ask neogent
to execute shell, Git, or network commands.

## Configuration

Copy `neogent.config.example.json` if you prefer to configure the JSON directly. The file is strict,
versioned, and stores non-secret settings: report roots and identities, provider/model selection,
Cloud endpoints, explicit repository mappings, five automation booleans, and backend selection.
`neogent.config.json` and `.neogent/` are gitignored.

The default Jira query is:

```text
assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC
```

Only issues visible to the authenticated Jira user can be returned. The open Agent workspace polls
Jira and the selected Bitbucket PR repository at a fixed 60-second interval, only while the tab is
visible, and coalesces overlapping requests. Manual refresh remains available.

## What leaves the machine

The exact data depends on the feature:

- Weekly reports send selected commit subjects/bodies, touched paths, and bounded diffs for vague
  commits. Excluded paths are removed first; use **Preview what gets sent** before generation.
- Issue classification fallback receives sanitized Jira fields.
- Codex CLI and Claude Code receive a sanitized manifest containing Jira key, summary, description,
  issue type, components, and labels. The vendor CLI may read eligible files inside the isolated
  worktree and send context under its own product settings and data policy.
- Direct API receives that manifest plus at most 200 eligible repository files, capped at 32 KiB per
  file and 256 KiB total. Sensitive filenames, private keys, binary/oversized files, symlinks, build
  output, and credential-like content are excluded; detection fails closed.
- Pull-request summarization sends exactly the bounded digest shown by **Preview model payload**:
  normalized metadata, commits, changed paths/diff, comments, reviewers, and CI status.

Review the selected provider's retention and training controls before processing employer code.
Ollama keeps weekly-report generation local; agent CLI and direct-API behavior depends on the chosen
backend.

## Local data and recovery

neogent persists non-secret configuration in `neogent.config.json` and durable job state in
`.neogent/jobs.v1.json`, both relative to the directory where the server starts. Job state can include
the sanitized Jira issue, state transitions, bounded patch preview and validation output, exact
approval payload/digests, protected-action status, and a redacted hash-chained audit ledger. Files are
permission-restricted, writes are atomic, and corrupt state fails closed instead of being replaced.
Before validation or approval, added patch lines pass a credential-pattern scan. A finding records
only a count, marks the job `validation_failed`, and prevents commit or remote-action approval.

Failed or cancelled worktrees are preserved for inspection. The UI's **Recovery and cleanup** panel
shows and copies recovery commands equivalent to:

```bash
git worktree remove <isolated-worktree>
git branch -d <neogent-branch>
```

Inspect and save the patch first. Run recovery commands yourself from the mapped repository; neogent
does not automatically delete a worktree or user branch. Never use force deletion unless you have
independently confirmed the contents are disposable.

## Weekly reports

The report feature scans repository roots, matches commits by author email, groups repeated commit
subjects, drops empty/lockfile-only work, and uses bounded diffs when a subject is too vague. A commit
log records output rather than effort, so meetings, reviews, and debugging without a commit remain
invisible.

Supported report providers are Anthropic, OpenAI, OpenRouter, Gemini, Groq, DeepSeek, Ollama, and a
saved custom OpenAI-compatible endpoint. Anthropic uses its SDK; the other remote providers use a
minimal `fetch` adapter. Model names are selected from the provider rather than fixed in code.

## Architecture

```text
React/Vite UI
    -> loopback node:http API + SSE
        -> strict Zod request/config contracts
        -> durable job, approval, action, and audit store
        -> Jira Cloud read/protected-write capabilities
        -> isolated Git worktree + restricted runner + validation
        -> Bitbucket Cloud read-only PR client and separate new-branch/new-PR capabilities
        -> bounded report and PR-summary model adapters
```

React, React DOM, Zod, and the Anthropic SDK are runtime dependencies. Node loads `.env` natively.
Vite, TypeScript, Biome, Vitest, and Playwright are development/build/test tooling.

## Test and release checks

```bash
npm run lint
npm run typecheck
npm test
npm run test:integration
npm run test:e2e
npm run coverage
npm run build
npm run security
git diff --check
```

Coverage enforces at least 80% statements, branches, functions, and lines per included file. The
security command scans tracked content for credential patterns and audits production dependencies.
Tests use temporary repositories, ephemeral ports, and fake external services; they do not require
real accounts and never touch existing repositories.

## Security

See [SECURITY.md](SECURITY.md) for supported versions, private reporting guidance, and
credential-rotation steps.

## License

MIT
