import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { DOCUMENT_EDIT_ORIGIN, type Block, type DocumentBinding, type EditIntent } from "../../../packages/document-model/src/index";
import { deletedItemClocks } from "./documentModelAtomParity/gen";
import { apply, bindDocument, blocksInOrder, clone, normalizedWire, schema, serialized, tiptapEditor, webPeer, type FakeView } from "./documentModelHarness";

// The block type menu's quote, divider and list kinds: what the model writes against the web editor's own commands, for
// every line of each document. A line where the web's command does nothing is one the model refuses.

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const node = (type: string, attrs: Record<string, unknown> | null, ...content: PMNode[]) => schema.node(type, attrs, content);
const p = (text = "", attrs: Record<string, unknown> | null = null) => schema.node("paragraph", attrs, text ? schema.text(text) : undefined);
const quote = (...content: PMNode[]) => node("blockquote", null, ...content);
const li = (...content: PMNode[]) => node("listItem", null, ...content);
const ul = (...content: PMNode[]) => node("bulletList", null, ...content);
const ol = (attrs: Record<string, unknown> | null, ...content: PMNode[]) => node("orderedList", attrs, ...content);
const callout = (...content: PMNode[]) => node("callout", { emoji: "🧭", color: "blue-bg" }, ...content);
const doc = (...content: PMNode[]) => node("doc", null, ...content);
const rich = () =>
  schema.node("paragraph", { textAlign: "center", color: "red", blockId: "rich" }, [
    schema.text("bold", [schema.mark("bold")]),
    schema.text(" and "),
    schema.text("linked", [schema.mark("link", { href: "https://example.com" })]),
    schema.node("userMention", { id: "m", userId: "ada", name: "Ada" }),
  ]);
const title = () => schema.node("heading", { level: 2, blockId: "title" }, schema.text("title"));

const body = (d: Y.Doc) => d.getXmlFragment("default");
const lines = (model: DocumentBinding) => blocksInOrder(model.project().blocks).filter((block) => block.kind === "text-block");

/** The blocks around the line, the innermost first. */
function around(blocks: readonly Block[], ref: string, path: Block[] = []): Block[] | undefined {
  for (const block of blocks) {
    if (block.ref === ref) return path;
    const found = block.kind === "block" ? around(block.children, ref, [block, ...path]) : undefined;
    if (found) return found;
  }
}

/** Runs the web's command with the caret `offset` units into the text block `index`. */
function onWeb(view: FakeView, index: number, command: string, offset = 0) {
  const starts: number[] = [];
  view.state.doc.descendants((block, pos) => {
    if (block.isTextblock) starts.push(pos + 1);
  });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, starts[index] + offset)));
  return (tiptapEditor(view).commands as unknown as Record<string, () => boolean>)[command]();
}

type Case = {
  name: string;
  document: PMNode;
  command: string;
  intents: (line: Block, around: Block[], model: DocumentBinding) => EditIntent[];
  only?: (line: Block, around: Block[]) => boolean;
  sameItems?: boolean;
};

/** Makes the edit on every line in both editors, and takes the model's back in one step. Returns how many lines changed. */
function compareEveryLine({ name, document, command, intents, only = () => true, sameItems = true }: Case) {
  const base = serialized(document, 10);
  const count = lines(bindDocument(body(clone(base, 11)))).length;
  let changed = 0;
  for (let index = 0; index < count; index++) {
    const native = clone(base, 20);
    const web = clone(base, 20);
    const model = bindDocument(body(native));
    const undo = new Y.UndoManager(body(native), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
    const view = webPeer(web);
    const label = `${name}, line ${index}`;
    const before = normalizedWire(body(native));
    const line = lines(model)[index];
    if (!only(line, around(model.project().blocks, line.ref)!)) {
      view.destroy();
      model.destroy();
      continue;
    }
    const done = onWeb(view, index, command);
    const results = intents(line, around(model.project().blocks, line.ref)!, model).map((intent) => apply(model, intent));
    expect(
      results.every((result) => result.ok),
      label,
    ).toBe(done);
    expect(normalizedWire(body(native)), label).toEqual(normalizedWire(body(web)));
    if (sameItems) expect(deletedItemClocks(base, native), label).toEqual(deletedItemClocks(base, web));
    if (done) {
      changed++;
      undo.undo();
      expect(normalizedWire(body(native)), `${label}, undone`).toEqual(before);
    }
    view.destroy();
    model.destroy();
    for (const doc of [native, web]) doc.destroy();
  }
  return { count, changed };
}

const toggleQuote = (line: Block, around: Block[]): EditIntent[] => [
  { type: around.some((block) => block.kind === "block" && block.name === "blockquote") ? "liftFromQuote" : "wrapInQuote", block: line.ref },
];

test.each([
  // Not changed by either: a list item's first line outside a quote, and a later one with a list after it.
  ["lines, a heading, marks and a mention", doc(p("one"), title(), rich(), p(), p("end")), 5],
  ["beside other quotes", doc(quote(p("a")), p("between"), quote(p("b")), p("end")), 4],
  ["a quote of three lines", doc(p("before"), quote(p("one"), rich(), p("three")), p("after")), 5],
  ["a quote alone, and one at the start", doc(quote(p("one"), title()), p("end")), 3],
  ["a quote in a quote", doc(quote(p("outer"), quote(p("one"), p("two")), p("more")), p("end")), 5],
  ["a list and a quote in its items", doc(ul(li(p("one"), p("more"), quote(p("a"), p("b"))), li(p("two"))), p("end")), 4],
  ["a list in a quote", doc(quote(p("above"), ul(li(p("one")), li(p("two"), p("more"), ul(li(p("deep")))), li(p("three"))), p("below")), p("end")), 7],
  [
    "callouts: with a list and a quote in one, and one in a quote",
    doc(callout(p("one"), ul(li(p("item"), p("more"))), quote(p("a"), p("b"))), quote(callout(p("in"), p("it"))), p("end")),
    7,
  ],
])("Quote on every line writes what the web's toggle writes: %s", (name, document, changed) => {
  expect(compareEveryLine({ name, document, command: "toggleBlockquote", intents: toggleQuote }).changed).toBe(changed);
});

/** As the app's editor does it for an empty line of the page: the divider, a paragraph if none follows, then the line goes. */
const divide = (line: Block, _: Block[], model: DocumentBinding): EditIntent[] => {
  const { blocks } = model.project();
  const below = blocks[blocks.findIndex((block) => block.ref === line.ref) + 1];
  return [
    { type: "insertBlock", blockType: "horizontalRule", before: below?.ref },
    ...(below ? [] : [{ type: "insertBlock", blockType: "paragraph" } as const]),
    { type: "deleteBlock", block: line.ref },
  ];
};

test.each([
  ["lines, headings and lists around it", doc(p(), p("one"), p(), title(), p(), rich(), ul(li(p("item"))), p(), p("end")), 4, true],
  ["an empty heading", doc(p("one"), node("heading", { level: 2 }), p("end")), 1, true],
  // The web's binding keeps the empty paragraph as the one below the divider; the model makes a new one.
  ["the last line, with a colour and an alignment", doc(p("one"), p("", { color: "red", textAlign: "center" })), 1, false],
])("Divider on every empty line writes what the web's command writes: %s", (name, document, changed, sameItems) => {
  const only = (line: Block, around: Block[]) => line.kind === "text-block" && !line.length && !around.length;
  expect(compareEveryLine({ name, document, command: "setHorizontalRule", intents: divide, only, sameItems }).changed).toBe(changed);
});
