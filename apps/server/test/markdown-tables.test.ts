import { describe, expect, it } from "vitest";
import type { ProseMirrorNode } from "../src/collab.js";
import { toMarkdown } from "../src/markdown.js";

const cell = (text: string, attrs?: ProseMirrorNode["attrs"], header = false): ProseMirrorNode => ({
  type: header ? "tableHeader" : "tableCell",
  attrs,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

const markdown = (...rows: ProseMirrorNode[][]) =>
  toMarkdown({ type: "table", content: rows.map((content) => ({ type: "tableRow", content })) }, { file: () => null, page: () => null });

describe("Markdown table export", () => {
  it("leaves blank slots for both spans and lines up the remaining cells", () => {
    expect(
      markdown(
        [cell("Merged | cells", { colspan: 2, rowspan: 2 }, true), cell("Right", undefined, true)],
        [cell("Still on the right")],
        [cell("Left", undefined, true), cell("Middle"), cell("Right")],
      ),
    ).toBe(["| Merged \\| cells |  | Right |", "| --- | --- | --- |", "|  |  | Still on the right |", "| Left | Middle | Right |"].join("\n"));
  });

  it("keeps text from a header column without a header row", () => {
    expect(markdown([cell("First", undefined, true), cell("One")], [cell("Second", undefined, true), cell("Two")])).toBe(
      "| First | One |\n| --- | --- |\n| Second | Two |",
    );
  });

  it("uses single slots for invalid spans", () => {
    expect(markdown([cell("First", { rowspan: -1, colspan: Infinity }), cell("One")], [cell("Second"), cell("Two")])).toBe(
      "| First | One |\n| --- | --- |\n| Second | Two |",
    );
  });
});
