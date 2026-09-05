import type { Config, RepoReport, WorkItem } from "../shared/types.ts";
import { streamCompletion } from "./providers.ts";

function systemPrompt(config: Config): string {
  const language = config.language === "id" ? "Bahasa Indonesia" : "English";
  return [
    "You write a developer's weekly work report from their git history.",
    "",
    `Write the report in ${language}. Output GitHub-flavored Markdown only - no preamble, no closing remarks.`,
    "",
    "Structure:",
    "- Open with a 2-3 sentence summary of the week's overall thrust.",
    "- Then one `##` section per repository, with short bullets of what was accomplished.",
    "- Close with a `## Catatan` / `## Notes` section only if something genuinely warrants it.",
    "",
    "Rules that matter:",
    "- Describe outcomes in terms a tech lead would care about, not commit-by-commit narration.",
    "- Merge related items into one bullet. Never emit one bullet per commit.",
    "- A work item marked `commits: N` where N > 1 is ONE piece of work that was amended or",
    "  re-pushed. Report it once, and never present the commit count as a measure of effort.",
    "- Where an item includes a diff, the commit message is unreliable - read the diff and",
    "  describe what the code actually does. This is the whole reason the diff is provided.",
    "- Do not invent motivation, tickets, or business context that is not in the data.",
    "- If a repository's work is trivial, say so in one line instead of padding it.",
    "- Never mention line counts, file counts, or SHAs in the output.",
    config.reportStyle ? `\nAdditional instructions from the user:\n${config.reportStyle}` : "",
  ].join("\n");
}

function renderItem(item: WorkItem): string {
  const lines = [`- ${item.subject || "(no commit message)"}`];
  if (item.commitCount > 1) lines.push(`  commits: ${item.commitCount} (same work, re-pushed)`);
  const files = item.files.slice(0, 12).map((f) => f.path);
  if (files.length) {
    const more = item.files.length - files.length;
    lines.push(`  files: ${files.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`);
  }
  if (item.diff) {
    lines.push("  diff:", "  ```diff", ...item.diff.split("\n").map((l) => `  ${l}`), "  ```");
  }
  return lines.join("\n");
}

export function buildDigest(repos: RepoReport[], since: string, until: string): string {
  const sections = repos
    .filter((repo) => repo.items.length > 0)
    .map((repo) => {
      const header = `## repo: ${repo.name}`;
      const noise = repo.noise > 0 ? `\n(${repo.noise} lockfile-only commits omitted)` : "";
      return `${header}${noise}\n\n${repo.items.map(renderItem).join("\n")}`;
    });

  return [`Period: ${since} to ${until}`, "", ...sections].join("\n\n");
}

/** Rough enough to warn about an unusually large week before any money is spent. */
export function estimateTokens(digest: string): number {
  return Math.ceil(digest.length / 4) + 400;
}

export async function* streamReport(
  repos: RepoReport[],
  since: string,
  until: string,
  config: Config,
): AsyncGenerator<string> {
  yield* streamCompletion({
    system: systemPrompt(config),
    user: buildDigest(repos, since, until),
    config,
  });
}
