import { getSchema } from "@tiptap/core";
import { expect, it, vi } from "vitest";
import { checkContent } from "../../server/src/markdown-in";
import { baseExtensions } from "../src/editor/extensions";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));

it("accepts every kind of block and mark the editor can write", () => {
  const schema = getSchema(baseExtensions({ collaborative: true, plugins: [] }));
  // Besides the root and the text, "widgetCommands" only holds commands: no page has one.
  const kept = Object.keys(schema.nodes).filter((type) => !["doc", "text", "widgetCommands"].includes(type));
  // A quote of a file has to name one.
  const content = kept.map((type) => ({ type, attrs: type === "fileQuote" ? { attachmentId: "file" } : {} }));
  expect(checkContent({ type: "doc", content }, "someone").content!.map((node) => node.type)).toEqual(kept);
  const marks = Object.keys(schema.marks).map((type) => ({ type, attrs: { href: "https://example.org", color: "red" } }));
  expect(checkContent({ type: "doc", content: [{ type: "text", text: "a", marks }] }, "someone").content![0]!.marks!.map((mark) => mark.type)).toEqual(
    Object.keys(schema.marks),
  );
});
