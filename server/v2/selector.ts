import type { Readable, Writable } from "node:stream";

export interface SelectorOption<T> {
  readonly label: string;
  readonly value: T;
  readonly description?: string;
}

export async function promptSelect<T>(options: {
  readonly message: string;
  readonly items: readonly SelectorOption<T>[];
  readonly input: Readable;
  readonly output: Writable;
}): Promise<T | null> {
  const { message, items, input, output } = options;
  if (items.length === 0) return null;

  // If not a TTY or in test environment, return first item or default
  const isTTY =
    (input as unknown as { isTTY?: boolean }).isTTY &&
    (output as unknown as { isTTY?: boolean }).isTTY;
  if (!isTTY) {
    return items[0].value;
  }

  let selectedIndex = 0;
  let filterText = "";

  const render = () => {
    // Clear lines
    output.write("\x1b[2J\x1b[H");
    output.write(
      `\x1b[1m\x1b[36m${message}\x1b[0m (Use ↑/↓, type to filter, Enter to select, Esc to cancel)\n`,
    );
    if (filterText) {
      output.write(`\x1b[90mFilter:\x1b[0m ${filterText}\n`);
    }
    output.write("──────────────────────────────────────────────────\n");

    const filtered = items.filter((item) =>
      item.label.toLowerCase().includes(filterText.toLowerCase()),
    );

    if (filtered.length === 0) {
      output.write("  \x1b[31mNo matching tasks.\x1b[0m\n");
      return filtered;
    }

    if (selectedIndex >= filtered.length) {
      selectedIndex = Math.max(0, filtered.length - 1);
    }

    const pageSize = 15;
    const start = Math.max(
      0,
      Math.min(selectedIndex - Math.floor(pageSize / 2), filtered.length - pageSize),
    );
    const end = Math.min(start + pageSize, filtered.length);

    for (let i = start; i < end; i++) {
      const item = filtered[i];
      const isSelected = i === selectedIndex;
      const prefix = isSelected ? " \x1b[32m❯\x1b[0m " : "   ";
      const line = isSelected ? `\x1b[1m\x1b[32m${item.label}\x1b[0m` : item.label;
      output.write(`${prefix}${line}\n`);
    }

    output.write("──────────────────────────────────────────────────\n");
    return filtered;
  };

  const rawInput = input as unknown as {
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  };

  if (rawInput.setRawMode) {
    rawInput.setRawMode(true);
  }
  input.resume();

  return new Promise<T | null>((resolve) => {
    let currentFiltered = render();

    const cleanup = () => {
      input.removeListener("data", onData);
      if (rawInput.setRawMode) {
        rawInput.setRawMode(false);
      }
      output.write("\n");
    };

    const onData = (chunk: Buffer | string) => {
      const key = chunk.toString();

      // Escape or Ctrl+C
      if (key === "\u001b" || key === "\u0003") {
        cleanup();
        resolve(null);
        return;
      }

      // Enter
      if (key === "\r" || key === "\n") {
        cleanup();
        const chosen = currentFiltered[selectedIndex];
        resolve(chosen ? chosen.value : null);
        return;
      }

      // Up arrow
      if (key === "\u001b[A") {
        if (selectedIndex > 0) {
          selectedIndex--;
        }
        currentFiltered = render();
        return;
      }

      // Down arrow
      if (key === "\u001b[B") {
        if (selectedIndex < currentFiltered.length - 1) {
          selectedIndex++;
        }
        currentFiltered = render();
        return;
      }

      // Backspace
      if (key === "\u0008" || key === "\x7f") {
        if (filterText.length > 0) {
          filterText = filterText.slice(0, -1);
          selectedIndex = 0;
          currentFiltered = render();
        }
        return;
      }

      // Normal printable chars
      if (key.length === 1 && key >= " " && key <= "~") {
        filterText += key;
        selectedIndex = 0;
        currentFiltered = render();
      }
    };

    input.on("data", onData);
  });
}
