# neogent

Generate a weekly work report from **your own** git commits, across every repository on your machine.

You write `fix`, `wip`, and `hotfix:(fix) LP missing` seven times in a row. On Friday someone asks
what you did this week. neogent reads the commits you actually authored, collapses the re-pushes,
and writes the report.

Runs entirely on your machine. Nothing is deployed, nothing is hosted, no account to create.

---

## Why not just `git log`

Three things stand between a raw log and a report worth sending:

**It finds all of you.** Most developers commit under several identities — a work email, a personal
email, and two or three spellings of their name. Filtering on a name silently drops the rest.
neogent matches on **email**, scans every repo to show you which addresses exist, and warns you when
a repo had activity in the period but none of it matched — the failure that quietly costs you a
third of your report.

**It counts work, not commits.** Seven commits named `LP missing` are one piece of work that got
amended and force-pushed. They collapse into a single item. Lockfile-only and empty commits are
dropped entirely.

**It reads the code when the message is useless.** A commit named `fix` tells nobody anything, so
neogent sends its diff instead of its message, and the model describes what the code actually does.
This is what rescues a week of bad commit messages.

## Requirements

- Node.js 20 or newer
- `git` on your PATH
- An API key from any supported provider — or [Ollama](https://ollama.com), which needs none

## Providers

neogent is not tied to one vendor. Pick a provider in Settings; the key is read from an environment
variable and never written to the config file.

| Provider | Environment variable | Notes |
| --- | --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` | Native SDK, adaptive thinking enabled |
| OpenAI | `OPENAI_API_KEY` | |
| OpenRouter | `OPENROUTER_API_KEY` | One key, models from every vendor |
| Google Gemini | `GEMINI_API_KEY` | Via Gemini's OpenAI-compatible endpoint |
| Groq | `GROQ_API_KEY` | |
| DeepSeek | `DEEPSEEK_API_KEY` | |
| Ollama | — | Local. No key, and nothing leaves your machine |
| Custom | `LLM_API_KEY` | Any `/chat/completions` endpoint — LM Studio, vLLM, a gateway |

Everything except Anthropic goes through a single OpenAI-compatible adapter, so a provider that is
not listed usually works: choose **Custom** and paste its base URL.

**Model names are never hardcoded.** Press *Fetch available models* and neogent asks the provider
for its current list, so this README cannot go stale. The outgoing request is deliberately minimal —
`model`, `messages`, `stream` and nothing else — because reasoning models on several providers
reject `temperature` and `max_tokens`.

## Setup

```bash
git clone https://github.com/<you>/neogent.git
cd neogent
npm install
cp .env.example .env      # then set the key for the provider you use
npm run dev
```

Open <http://localhost:5273>. On first run the UI walks you through three steps: point it at the
folder holding your projects, tick which email addresses are yours, and pick the report language.

For a non-reloading run instead of `npm run dev`:

```bash
npm run build && npm start   # serves the built UI on http://localhost:3737
```

## What gets sent to the API

This matters if your repositories belong to an employer, so it is worth being precise. For the
selected repos and date range, neogent sends:

- commit subjects and bodies you authored
- paths of the files each commit touched
- a **truncated diff, for vague commits only** (capped at 3 000 characters each, 40 000 total)

It never sends whole files, whole repositories, git history outside the range, or anything from
commits authored by other people. Paths matching `excludePaths` are stripped from both the file
lists and the diffs — `.env`, lockfiles, `dist/`, `vendor/` and `node_modules/` are excluded by
default; add your own in settings.

**Press "Preview what gets sent" before generating.** It shows the exact payload and an estimated
token count. Nothing leaves your machine until you press Generate.

## Configuration

Settings live in `neogent.config.json` (gitignored — it holds your email addresses):

| Key | Meaning |
| --- | --- |
| `roots` | Folders scanned for repositories |
| `scanDepth` | How many levels deep to look (1–4, default 2) |
| `emails` | Your git author emails — the identity filter |
| `excludeRepos` | Repository folder names to skip entirely |
| `excludePaths` | Path fragments never sent to the API |
| `language` | `en` or `id` |
| `provider` | Preset id: `anthropic`, `openai`, `openrouter`, `gemini`, `groq`, `deepseek`, `ollama`, `custom` |
| `model` | Model name as the provider spells it |
| `baseUrl` | Overrides the preset's base URL (required for `custom`) |
| `reportStyle` | Free-text instructions appended to the prompt (tone, audience, length) |

## How it works

```
findRepos      walk roots, stop at the first .git
scanRepo       count your commits vs everyone's  → identity warning
collectWork    git log --no-merges --author=<each email> --numstat
groupCommits   collapse by normalized subject, drop lockfile-only and empty commits
attachDiffs    git show, for vague subjects only, truncated
streamReport   one model call, streamed to the browser over SSE
```

One API call per report — not an agent loop. The value is in the data preparation, not the prompt,
which is also why a cheap or local model produces a usable report here.

## Limitations

A commit log is a record of **output**, not of effort. Meetings, code review, debugging that never
produced a commit, and work that lives in someone else's branch are all invisible here. Do not use
this to justify hours.

## Stack

TypeScript throughout. React + Vite for the UI, `node:http` for the local server — no web framework.
Zod validates local API boundaries, the Anthropic SDK handles Anthropic, and every other provider is
reached with `fetch`.

## License

MIT
