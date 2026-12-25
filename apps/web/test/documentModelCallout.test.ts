import { lift } from "@tiptap/pm/commands";
import { type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { atPath } from "../../mobile/test/runtime/documentStructureFixtures";
import { body, ref } from "../../mobile/test/runtime/documentFixtures";
import type { EditIntent } from "../../../packages/document-model/src/index";
import {
  apply,
  bindDocument,
  clone,
  counting,
  normalizedWire,
  schema,
  serialized,
  tiptapEditor,
  trailingNodePlugins,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

// Callouts in the model: a line wrapped in one and taken out again as the web's own commands do it, and every attribute
// of a callout kept by each edit that writes a copy of one. The keys at a callout's edges are compared with the web's in
// `documentModelBlockquote.test.ts` and `documentModelDifferential.test.ts`, with a quote's.

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

type Path = readonly number[];
const text = (value: string) => (value ? schema.text(value) : undefined);
const p = (value: string, attrs?: Record<string, unknown>) => schema.node("paragraph", attrs, text(value));
const h = (value: string) => schema.node("heading", { level: 2, blockId: "heading-id" }, text(value));
const ul = (...items: PMNode[][]) =>
  schema.node(
    "bulletList",
    null,
    items.map((blocks) => schema.node("listItem", null, blocks)),
  );
const quote = (...blocks: PMNode[]) => schema.node("blockquote", null, blocks);
/** Every attribute the web gives a callout, none of them its default. */
const STORED = { emoji: "🧭", color: "blue-bg", blockId: "callout-id" };
const callout = (...blocks: PMNode[]) => schema.node("callout", STORED, blocks);
const table = () => schema.node("table", null, [schema.node("tableRow", null, [schema.node("tableCell", null, [p("cell")])])]);

function start(doc: PMNode, path: Path) {
  let pos = 0;
  let node = doc;
  for (const index of path) {
    for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
    pos++;
    node = node.child(index);
  }
  return pos;
}

/** The model's edit and the web's, each on its own copy of the same page. */
function both(
  blocks: PMNode[],
  path: Path,
  type: "wrapInCallout" | "liftFromCallout",
  web: (view: FakeView, pos: number) => void,
  { trailingParagraph = false, peer }: { trailingParagraph?: boolean; peer?: (doc: Y.Doc) => void } = {},
) {
  const source = serialized(schema.node("doc", null, blocks), 19);
  const [native, browser] = [clone(source, 20), clone(source, 21)];
  const model = bindDocument(body(native), undefined, { trailingParagraph });
  const view = webPeer(browser, trailingParagraph ? trailingNodePlugins : []);
  web(view, start(view.state.doc, path));
  const result = apply(model, { type, block: ref(atPath(body(native), path)) });
  const selection = result.ok && result.selection ? model.resolveSelection(result.selection) : null;
  const landed = selection && model.project().blocks.length ? selection.from : null;
  const line = landed && [...allText(model)].find((block) => block.ref === landed.block);
  if (peer) {
    const other = clone(source, 31);
    peer(other);
    const update = Y.encodeStateAsUpdate(other, Y.encodeStateVector(source));
    for (const doc of [native, browser]) Y.applyUpdate(doc, update);
    other.destroy();
  }
  const outcome = {
    result,
    caret: landed && line ? { offset: landed.offset, line: line.inline.map((part) => (part.kind === "text" ? part.text : "￼")).join("") } : null,
    native: normalizedWire(body(native)),
    browser: normalizedWire(body(browser)),
    shape: webDoc(native).toJSON() as unknown,
    webShape: webDoc(browser).toJSON() as unknown,
  };
  view.destroy();
  model.destroy();
  for (const doc of [source, native, browser]) doc.destroy();
  return outcome;
}
function* allText(model: ReturnType<typeof bindDocument>) {
  const stack = [...model.project().blocks].reverse();
  for (let block = stack.pop(); block; block = stack.pop()) {
    if (block.kind === "text-block") yield block;
    else if (block.kind === "block") stack.push(...[...block.children].reverse());
  }
}
/** What the web's `setCallout` runs. */
const setCallout = (view: FakeView, pos: number) => {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  expect(tiptapEditor(view).commands.wrapIn("callout")).toBe(true);
};
const liftLine = (view: FakeView, pos: number) => {
  let lifted: Transaction | undefined;
  lift(EditorState.create({ doc: view.state.doc, selection: TextSelection.create(view.state.doc, pos) }), (tr) => (lifted = tr));
  expect(lifted).toBeDefined();
  view.dispatch(lifted!);
};

const marked = () =>
  schema.node("paragraph", { blockId: "line-id", color: "red", textAlign: "center" }, [schema.text("bold", [schema.mark("bold")]), schema.text(" and plain")]);
const WRAPPED: Record<string, [PMNode[], Path]> = {
  "a line between two others": [[p("head"), p("line"), p("tail")], [1]],
  "the only line": [[p("line")], [0]],
  "an empty line": [[p("head"), p(""), p("tail")], [1]],
  "a heading": [[p("head"), h("title"), p("tail")], [1]],
  "a line with attributes and marks": [[marked(), p("tail")], [0]],
  "a line in a quote": [
    [quote(p("one"), p("two")), p("tail")],
    [0, 1],
  ],
  "a later line of a list item": [
    [ul([p("item"), p("line")]), p("tail")],
    [0, 0, 1],
  ],
  "a line in a callout": [
    [callout(p("one"), p("two")), p("tail")],
    [0, 0],
  ],
};
describe("a line wrapped in a callout", () => {
  test.each(Object.entries(WRAPPED))("%s: as the web's own command writes it", (_, [blocks, path]) => {
    const { result, caret, native, browser } = both(blocks, path, "wrapInCallout", setCallout);
    expect(result.ok).toBe(true);
    expect(native).toEqual(browser);
    expect(caret?.offset).toBe(0);
  });
  test("the last line of a page: the web ends the page with a paragraph, and so does the model", () => {
    const { native, browser, shape } = both([p("head"), p("line")], [1], "wrapInCallout", setCallout, { trailingParagraph: true });
    expect(native).toEqual(browser);
    expect(shape).toMatchObject({ content: [{ type: "paragraph" }, { type: "callout", attrs: { emoji: "💡", color: null } }, { type: "paragraph" }] });
  });
  test("a block another person adds meanwhile stays on both", () => {
    const peer = (doc: Y.Doc) => {
      const added = new Y.XmlElement("paragraph");
      added.insert(0, [new Y.XmlText("peer")]);
      body(doc).insert(2, [added]);
    };
    const { native, browser } = both([p("head"), p("line"), p("tail")], [1], "wrapInCallout", setCallout, { peer });
    expect(native).toEqual(browser);
    expect(JSON.stringify(native)).toContain("peer");
  });
});

const LIFTED: Record<string, [PMNode[], Path]> = {
  "the only line": [
    [p("head"), callout(p("line")), p("tail")],
    [1, 0],
  ],
  "the first line": [
    [p("head"), callout(p("line"), p("two"), p("three")), p("tail")],
    [1, 0],
  ],
  "the last line": [
    [p("head"), callout(p("one"), p("line")), p("tail")],
    [1, 1],
  ],
  "a heading": [
    [callout(h("title"), p("two")), p("tail")],
    [0, 0],
  ],
  "a line in a callout in a callout": [
    [callout(p("one"), callout(p("line"))), p("tail")],
    [0, 1, 0],
  ],
  "a line in a callout in a list item": [
    [ul([p("item"), callout(p("one"), p("line"))]), p("tail")],
    [0, 0, 1, 1],
  ],
  "a line beside a block the model does not know": [
    [callout(p("line"), table()), p("tail")],
    [0, 0],
  ],
};
describe("a line taken out of its callout", () => {
  test.each(Object.entries(LIFTED))("%s: the same page as ProseMirror's own lift, and the callout keeps its attributes", (name, [blocks, path]) => {
    const { result, shape, webShape } = both(blocks, path, "liftFromCallout", liftLine);
    expect(result.ok, name).toBe(true);
    expect(shape).toEqual(webShape);
  });
  test.each([
    ["the lighter part after it", [p("one"), p("a longer line"), p("line"), p("four")], 2],
    ["the lighter part before it", [p("one"), p("line"), p("a longer line"), p("four")], 1],
    ["a block before it that the model does not know", [table(), p("line"), p("three")], 1],
    ["a block after it that the model does not know", [p("one"), p("line"), table()], 1],
  ] as [string, PMNode[], number][])("from the middle, with %s copied or kept: two callouts, one of them a new one", (_, children, index) => {
    const { result, caret, shape, webShape } = both([p("head"), callout(...children), p("tail")], [1, index], "liftFromCallout", liftLine);
    expect(result.ok).toBe(true);
    expect(caret).toEqual({ offset: 0, line: "line" });
    // ProseMirror gives both callouts the link's target. The model leaves it to the one that stays.
    const ids: unknown[] = [];
    const without = (value: unknown) =>
      JSON.parse(JSON.stringify(value), (key, field: unknown) => {
        if (key === "blockId" && field === STORED.blockId) ids.push(field);
        return key === "blockId" ? undefined : field;
      }) as unknown;
    expect(without(shape)).toEqual(without(webShape));
    expect(ids).toHaveLength(3);
  });
  test("a callout with unknown blocks on both sides of the line is left alone", () => {
    const source = serialized(schema.node("doc", null, [callout(table(), p("line"), table())]), 19);
    refuses(source, { type: "liftFromCallout", block: ref(atPath(body(source), [0, 1])) }, "protected-content");
  });
});

function refuses(doc: Y.Doc, intent: EditIntent, reason: string) {
  const model = bindDocument(body(doc));
  const before = Y.encodeStateAsUpdate(doc);
  const changes = counting(doc);
  expect(apply(model, intent)).toEqual({ ok: false, reason });
  expect(changes).toEqual({ transactions: 0, updates: 0 });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  model.destroy();
  doc.destroy();
}

describe("what is refused, and changes nothing", () => {
  const cases: Record<string, [PMNode[], Path, EditIntent["type"], string]> = {
    "the first line of a list item wrapped": [[ul([p("item")])], [0, 0, 0], "wrapInCallout", "unsupported-structure"],
    "a divider wrapped": [[schema.node("horizontalRule"), p("tail")], [0], "wrapInCallout", "unsupported-structure"],
    "a whole callout wrapped": [[callout(p("line"))], [0], "wrapInCallout", "unsupported-structure"],
    "a line outside a callout taken out": [[p("line")], [0], "liftFromCallout", "unsupported-structure"],
    "a line of a quote taken out": [[quote(p("line"))], [0, 0], "liftFromCallout", "unsupported-structure"],
    "a line of a list in a callout taken out": [[callout(ul([p("item")]))], [0, 0, 0, 0], "liftFromCallout", "unsupported-structure"],
  };
  test.each(Object.entries(cases))("%s", (_, [blocks, path, type, reason]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    refuses(source, { type, block: ref(atPath(body(source), path)) } as EditIntent, reason);
  });
  test.each(["wrapInCallout", "liftFromCallout"] as const)("%s: a line with content the model does not know", (type) => {
    const source = serialized(schema.node("doc", null, [callout(p("line"), p("two"))]), 19);
    const line = atPath(body(source), [0, 0]);
    (line.get(0) as Y.XmlText).format(0, 2, { futureMark: {} });
    refuses(source, { type, block: ref(line) }, "protected-content");
  });
  test("an attribute the model does not know, or one it knows with a value no web version writes, protects the callout and all it holds", () => {
    for (const [key, value] of [
      ["futureAttribute", "preserve"],
      ["color", "ultraviolet"],
      ["emoji", 7],
    ] as const) {
      const source = serialized(schema.node("doc", null, [p("head"), callout(p("line")), p("tail")]), 19);
      const element = atPath(body(source), [1]) as Y.XmlElement<Record<string, string | number>>;
      element.setAttribute(key, value);
      const model = bindDocument(body(source));
      expect(model.project().blocks[1]).toMatchObject({ kind: "opaque-block", name: "callout" });
      model.destroy();
      refuses(source, { type: "backspaceAtBlockStart", block: ref(atPath(body(source), [2])) }, "protected-content");
    }
  });
});

describe("every edit that writes a copy of a callout keeps each of its attributes", () => {
  const holding = () => callout(p("one"), callout(p("deep")));
  const copies: Record<string, [PMNode[], Path, EditIntent["type"], number]> = {
    "an item that holds one, indented": [[ul([p("first")], [p("item"), holding()]), p("tail")], [0, 1], "indentListItem", 2],
    "an item that holds one, outdented": [[ul([p("first"), ul([p("item"), holding()])]), p("tail")], [0, 0, 1, 0], "outdentListItem", 2],
    "an item before one that holds one, taken out of the list": [
      [ul([p("first")], [p("item")], [p("last"), holding()]), p("tail")],
      [0, 1],
      "outdentListItem",
      2,
    ],
    "an item that holds one, joined to the text above by Backspace": [
      [p("head"), ul([p("item"), holding()]), p("tail")],
      [1, 0, 0],
      "backspaceAtBlockStart",
      2,
    ],
    "a quote that holds one, lifted": [[p("head"), quote(p("line"), holding()), p("tail")], [1, 0], "backspaceAtBlockStart", 2],
    "a callout in the middle of one, after its line is taken out": [
      [callout(p("a longer line"), p("line"), holding()), p("tail")],
      [0, 1],
      "liftFromCallout",
      4,
    ],
  };
  test.each(Object.entries(copies))("%s", (_, [blocks, path, type, count]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    const model = bindDocument(body(source));
    expect(apply(model, { type, block: ref(atPath(body(source), path)) } as EditIntent).ok).toBe(true);
    const found = (body(source).querySelectorAll("callout") as Y.XmlElement[]).map((element) => element.getAttributes());
    expect(found).toHaveLength(count);
    // The one copied beside a part that stays leaves the link's target to that part.
    const { blockId, ...looks } = STORED;
    for (const attrs of found) expect(attrs).toMatchObject(looks);
    expect(found.filter((attrs) => attrs.blockId !== blockId)).toHaveLength(count === 4 ? 1 : 0);
    model.destroy();
    source.destroy();
  });
  test("one without an emoji stays without", () => {
    const source = serialized(schema.node("doc", null, [ul([p("first")], [p("item"), schema.node("callout", { emoji: "" }, [p("line")])]), p("tail")]), 19);
    const model = bindDocument(body(source));
    expect(apply(model, { type: "indentListItem", block: ref(atPath(body(source), [0, 1])) }).ok).toBe(true);
    expect((body(source).querySelectorAll("callout") as Y.XmlElement[]).map((element) => element.getAttributes())).toEqual([{ emoji: "" }]);
    model.destroy();
    source.destroy();
  });
});
