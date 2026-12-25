import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { env } from "node:process";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { expect, test, vi } from "vitest";
import * as Y from "yjs";
import { findBlockById, findTaskByRank, findText } from "../src/editor/blockAttrs";
import { baseExtensions } from "../src/editor/extensions";
import { headingsOf } from "../src/editor/TableOfContentsView";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const schema = getSchema(baseExtensions({ collaborative: true, plugins: [] }));

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string };
const text = (value: string): Json[] => (value ? [{ type: "text", text: value }] : []);
const p = (value: string, attrs?: Record<string, unknown>): Json => ({ type: "paragraph", attrs, content: text(value) });
const heading = (level: number, value: string, attrs?: Record<string, unknown>): Json => ({ type: "heading", attrs: { level, ...attrs }, content: text(value) });
const block = (type: string, content?: Json[], attrs?: Record<string, unknown>): Json => ({ type, attrs, content });
const toggle = (summary: string, content: Json[], attrs?: Record<string, unknown>) =>
  block("details", [block("detailsSummary", text(summary)), block("detailsContent", content)], attrs);

/** A page with every kind of block a place can be in, headings among them, and a word of its own in each block of text. */
const page = schema.nodeFromJSON({
  type: "doc",
  content: [
    block("tableOfContents"),
    p("opening aspen"),
    heading(2, "Chapter birch", { blockId: "chapter" }),
    p("named cedar", { blockId: "named-paragraph" }),
    block("bulletList", [
      block("listItem", [p("bullet dogwood")]),
      block("listItem", [p("bullet elm"), block("orderedList", [block("listItem", [p("nested fir")])])], { blockId: "named-item" }),
    ]),
    block("taskList", [
      block("taskItem", [p("first task ginkgo"), block("taskList", [block("taskItem", [p("nested task hazel")])])]),
      block("taskItem", [p("last task ivy")], { checked: true }),
    ]),
    block("blockquote", [p("quoted juniper"), p("quoted kauri")]),
    block("callout", [p("callout larch"), heading(3, "In a callout")], { emoji: "💡" }),
    block("codeBlock", text("const maple = 1;"), { language: "typescript" }),
    block("horizontalRule"),
    toggle("Toggle nutmeg", [p("inside oak"), heading(3, "In a toggle")]),
    toggle("Toggle heading pine", [p("inside quince"), toggle("Nested toggle heading", [p("deep rowan")], { level: 3 })], { level: 2, blockId: "toggle-heading" }),
    block("table", [
      block("tableRow", [block("tableHeader", [p("header spruce")]), block("tableHeader", [heading(3, "In a cell")])]),
      block("tableRow", [block("tableCell", [p("cell teak")]), block("tableCell", [p("cell upas")])]),
    ]),
    block("columns", [block("column", [p("left viburnum")]), block("column", [heading(1, "In a column"), p("right willow")])]),
    block("tabsBlock", [
      block("tabsPanel", [p("first tab yew")], { title: "Tab one" }),
      block("tabsPanel", [heading(2, "In a tab"), p("second tab zelkova")], { title: "Tab titled acacia" }),
    ]),
    heading(1, ""),
    toggle("   ", [p("blank toggle heading")], { level: 1 }),
    heading(1, "Café closing"),
  ],
});

/** What the web's editor finds: the kind of block, its text and the text of the block it is directly in. */
function found(pos: number | null) {
  if (pos === null) return null;
  const node = page.nodeAt(pos) as ProseMirrorNode;
  return { type: node.type.name, text: node.textContent };
}

const words = [
  ..."aspen birch cedar dogwood elm fir ginkgo hazel ivy juniper kauri larch maple nutmeg oak pine quince rowan spruce teak upas viburnum willow yew acacia zelkova".split(" "),
  "CAFE",
  "absent",
];

test("the iPad's places fixture matches what the web's editor writes, lists and finds", () => {
  page.check();
  const y = new Y.Doc();
  y.clientID = 71;
  prosemirrorToYXmlFragment(page, y.getXmlFragment("default"));
  const value = {
    update: Buffer.from(Y.encodeStateAsUpdate(y)).toString("base64"),
    headings: headingsOf({ state: { doc: page } }).map(({ level, text: title }) => ({ level, text: title })),
    words: Object.fromEntries(words.map((word) => [word, found(findText(page, word))])),
    blocks: Object.fromEntries(["chapter", "named-paragraph", "named-item", "toggle-heading", "gone"].map((id) => [id, found(findBlockById(page, id))])),
    tasks: [0, 1, 2, 3].map((rank) => found(findTaskByRank(page, rank))),
  };
  const file = new URL("../../mobile/test/document/fixtures/page-places.json", import.meta.url);
  if (env.UPDATE_DOCUMENT_FIXTURES === "1") writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  else expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(value);
});
