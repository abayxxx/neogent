import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { promptSelect } from "../../../server/v2/selector.ts";

describe("v2 Interactive Selector", () => {
  it("returns null when options list is empty", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const res = await promptSelect({
      message: "Select item",
      items: [],
      input,
      output,
    });
    expect(res).toBeNull();
  });

  it("returns first item when stream is non-TTY", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const res = await promptSelect({
      message: "Pick item",
      items: [
        { label: "Item 1", value: "one" },
        { label: "Item 2", value: "two" },
      ],
      input,
      output,
    });
    expect(res).toBe("one");
  });
});
