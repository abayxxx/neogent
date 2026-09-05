import type { JSX } from "react";

/**
 * Renders the subset of Markdown the report actually uses (headings, bullets,
 * bold, inline code). A full parser would be another dependency for no gain.
 */
export function Markdown({ text }: { text: string }): JSX.Element {
  const blocks: JSX.Element[] = [];
  let list: string[] = [];

  const flushList = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`}>
        {list.map((item, i) => (
          // The parsed list is static and has no intrinsic identifiers.
          // biome-ignore lint/suspicious/noArrayIndexKey: preserves duplicate list items
          <li key={i}>{inline(item)}</li>
        ))}
      </ul>,
    );
    list = [];
  };

  for (const line of text.split("\n")) {
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const bulletText = bullet?.[1];
    if (bulletText !== undefined) {
      list.push(bulletText);
      continue;
    }
    flushList();

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const headingMarks = heading?.[1];
    const headingText = heading?.[2];
    if (headingMarks !== undefined && headingText !== undefined) {
      const level = headingMarks.length;
      const Tag = (["h2", "h3", "h4", "h5"][level - 1] ?? "h5") as "h2";
      blocks.push(<Tag key={blocks.length}>{inline(headingText)}</Tag>);
    } else if (line.trim()) {
      blocks.push(<p key={blocks.length}>{inline(line)}</p>);
    }
  }
  flushList();

  return <div className="markdown">{blocks}</div>;
}

function inline(text: string): (string | JSX.Element)[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**"))
      // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens have no intrinsic identifiers
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`"))
      // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens have no intrinsic identifiers
      return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
}
