export function colorizeDiff(diffText: string): string {
  if (!diffText.trim()) return "";

  const lines = diffText.split("\n");
  const colored = lines.map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) {
      return `\x1b[1m\x1b[37m${line}\x1b[0m`;
    }
    if (line.startsWith("+")) {
      return `\x1b[32m${line}\x1b[0m`;
    }
    if (line.startsWith("-")) {
      return `\x1b[31m${line}\x1b[0m`;
    }
    if (line.startsWith("@@")) {
      return `\x1b[36m${line}\x1b[0m`;
    }
    if (line.startsWith("diff --git") || line.startsWith("index ")) {
      return `\x1b[1m\x1b[33m${line}\x1b[0m`;
    }
    return line;
  });

  return colored.join("\n");
}
