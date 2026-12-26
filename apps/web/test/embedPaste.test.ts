import { Editor } from "@tiptap/core";
import { Details, DetailsContent, DetailsSummary } from "@tiptap/extension-details";
import StarterKit from "@tiptap/starter-kit";
import { expect, it, vi } from "vitest";
import { replaceLinkWithBlock } from "../src/editor/links";

vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/branding", () => ({ brandingNow: () => ({}) }));

/** The page after the pasted link "url" in it became a block (a rule stands for the embed). */
function embed(content: object[]) {
  const editor = new Editor({
    element: null,
    extensions: [StarterKit.configure({ trailingNode: false }), Details, DetailsSummary, DetailsContent],
    content: { type: "doc", content },
  });
  let from = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.marks.some((mark) => mark.type.name === "link")) from = pos;
  });
  const view = { state: editor.state, dispatch: (tr: typeof editor.state.tr) => (tr.doc.check(), (result = tr.doc.toString())) };
  let result = "";
  replaceLinkWithBlock(view as never, { from, to: from + 3 }, editor.schema.nodes.horizontalRule!.create());
  editor.destroy();
  return result;
}
const link = { type: "text", text: "url", marks: [{ type: "link", attrs: { href: "https://example.org" } }] };
const line = (...content: object[]) => ({ type: "paragraph", content });

it("takes the place of a line that held only the link", () => {
  expect(embed([line(link), line({ type: "text", text: "after" })])).toBe('doc(horizontalRule, paragraph, paragraph("after"))');
});

it("goes under a line that holds more", () => {
  expect(embed([line({ type: "text", text: "see " }, link)])).toBe('doc(paragraph("see "), horizontalRule)');
});

it("stays in the list item it was pasted in", () => {
  const result = embed([{ type: "bulletList", content: [{ type: "listItem", content: [line(link)] }] }]);
  expect(result).toContain("horizontalRule");
  expect(result).not.toContain("url");
});

it("goes under the toggle whose title it was pasted in, which stays whole", () => {
  const toggle = (...title: object[]) => ({
    type: "details",
    content: [
      { type: "detailsSummary", content: title },
      { type: "detailsContent", content: [line({ type: "text", text: "body" })] },
    ],
  });
  expect(embed([toggle(link)])).toBe('doc(details(detailsSummary, detailsContent(paragraph("body"))), horizontalRule)');
  expect(embed([toggle({ type: "text", text: "see " }, link)])).toBe('doc(details(detailsSummary("see "), detailsContent(paragraph("body"))), horizontalRule)');
});
