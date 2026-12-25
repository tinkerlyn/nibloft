import { getExtensionField } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { atPath } from "../../mobile/test/runtime/documentStructureFixtures";
import { body, ref } from "../../mobile/test/runtime/documentFixtures";
import type { EditIntent } from "../../../packages/document-model/src/index";
import { EditTracking } from "../src/editor/blockAttrs";
import { unwrapToggle, wrapInToggle } from "../src/editor/blockActions";
import { apply, bindDocument, clone, counting, schema, serialized, webDoc, webPeer, type FakeView } from "./documentModelHarness";
import { both, page, press, same, shown, start, type Path } from "./documentModelKeys";

// Toggles in the model against the web's own keys and menu commands. Whether one is open is the reader's alone: the web
// asks the page's elements, the model is told. A toggle here is named by its title.

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal(
    "Node",
    class {
      static ELEMENT_NODE = 1;
    },
  );
});

const text = (value: string) => (value ? schema.text(value) : undefined);
const p = (value = "", attrs?: Record<string, unknown>) => schema.node("paragraph", attrs, text(value));
const h = (value = "") => schema.node("heading", { level: 2, blockId: "h-id" }, text(value));
const code = (value = "") => schema.node("codeBlock", { language: "typescript" }, text(value));
const hr = () => schema.node("horizontalRule");
const br = () => schema.node("hardBreak");
/** Every attribute the web gives a toggle, none of them its default. */
const STORED = { level: 2, color: "red", blockId: "toggle-id" };
const toggleOf = (title: string | PMNode[], held: PMNode[], attrs: Record<string, unknown> = STORED) =>
  schema.node("details", attrs, [
    schema.node("detailsSummary", { blockId: "title-id" }, typeof title === "string" ? text(title) : title),
    schema.node("detailsContent", { blockId: "held-id" }, held),
  ]);
const toggle = (title: string, ...held: PMNode[]) => toggleOf(title, held);
const item = (...blocks: PMNode[]) => schema.node("listItem", null, blocks);
const ul = (...items: PMNode[]) => schema.node("bulletList", null, items);
const quote = (...blocks: PMNode[]) => schema.node("blockquote", null, blocks);
const callout = (...blocks: PMNode[]) => schema.node("callout", { emoji: "🧭", color: "blue-bg" }, blocks);
const table = () => schema.node("table", null, [schema.node("tableRow", null, [schema.node("tableCell", null, [p("cell")])])]);
const marked = () => [schema.text("a ", [schema.mark("bold")]), schema.text("b", [schema.mark("link", { href: "https://example.com" })])];
const formatted = () => schema.node("paragraph", { color: "green", blockId: "line-id", textAlign: "center" }, [...marked(), br(), schema.text("c")]);
const mention = () => schema.node("userMention", { id: "m", userId: "ann", name: "Ann" });
const mentioning = () => schema.node("paragraph", null, [schema.text("a"), mention(), schema.text("b")]);

/** What holds the blocks a key is pressed in, and the path of the one at an index among them. */
const HOLDERS: Record<string, [(...blocks: PMNode[]) => PMNode[], (index: number) => Path]> = {
  "on the page": [(...blocks) => [p("head"), ...blocks, p("tail")], (index) => [index + 1]],
  "in a quote": [(...blocks) => [p("head"), quote(p("q"), ...blocks, p("r")), p("tail")], (index) => [1, index + 1]],
  "alone in a quote": [(...blocks) => [p("head"), quote(...blocks), p("tail")], (index) => [1, index]],
  "in a callout": [(...blocks) => [p("head"), callout(p("q"), ...blocks, p("r")), p("tail")], (index) => [1, index + 1]],
  "alone in a callout": [(...blocks) => [p("head"), callout(...blocks), p("tail")], (index) => [1, index]],
  "in a list item": [(...blocks) => [p("head"), ul(item(p("i"), ...blocks), item(p("j"))), p("tail")], (index) => [1, 0, index + 1]],
  "in the last item": [(...blocks) => [p("head"), ul(item(p("h")), item(p("i"), ...blocks)), p("tail")], (index) => [1, 1, index + 1]],
  "in a toggle": [(...blocks) => [p("head"), toggle("outer", p("o"), ...blocks, p("u")), p("tail")], (index) => [1, 1, index + 1]],
  "alone in a toggle": [(...blocks) => [p("head"), toggle("outer", ...blocks), p("tail")], (index) => [1, 1, index]],
};

const elementAt = (doc: Y.Doc, path: Path) => atPath(body(doc), path);
/** The toggles of a page with these titles, as the edit names them. */
function named(doc: Y.Doc, titles: readonly string[]): string[] {
  const all = body(doc).querySelectorAll("details") as Y.XmlElement[];
  return all.filter((element) => titles.includes(shownText(element.get(0) as Y.XmlElement))).map((element) => ref(element));
}
const shownText = (element: Y.XmlElement) =>
  element
    .toArray()
    .map((child) => (child as Y.XmlText).toDelta().map(({ insert }: { insert: string }) => insert))
    .flat()
    .join("");

/** One key in both editors; `null` where the web's does nothing, which the model then refuses. */
function key(name: "Enter" | "Backspace", blocks: PMNode[], path: Path, offset: number, titles: readonly string[] = [], trailingParagraph = false) {
  const source = serialized(schema.node("doc", null, blocks), 19);
  const open = named(source, titles);
  const intent = (block: string): EditIntent =>
    name === "Enter" ? { type: "splitBlock", block, offset, open } : { type: "backspaceAtBlockStart", block, open };
  const view = webPeer(clone(source, 21));
  const before = view.state.doc;
  const pos = start(before, path) + offset;
  const pressed = press(view, name, pos, pos, titles) && (!view.state.doc.eq(before) || !(view.state.selection instanceof NodeSelection));
  view.destroy();
  if (!pressed) {
    refuses(source, intent(ref(elementAt(source, path))), "unsupported-structure");
    return null;
  }
  source.destroy();
  return both(
    blocks,
    (at) => intent(at(path)),
    (peer, at) => void press(peer, name, at(path) + offset, at(path) + offset, titles),
    { trailingParagraph, toggles: true },
  );
}
function refuses(doc: Y.Doc, intent: EditIntent, reason: string, block?: string) {
  const model = bindDocument(body(doc));
  const before = Y.encodeStateAsUpdate(doc);
  const changes = counting(doc);
  expect(apply(model, intent)).toMatchObject({ ok: false, reason, ...(block && { block }) });
  expect(changes).toEqual({ transactions: 0, updates: 0 });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  model.destroy();
  doc.destroy();
}

describe.each(Object.entries(HOLDERS))("Enter in a title, toggle %s", (_, [wrap, at]) => {
  test.each<[string, PMNode[]]>([
    ["with a line in it", [p("one"), p("two")]],
    ["with an empty line in it", [p()]],
    ["with an empty line and more", [p(), p("two")]],
    ["with an empty heading in it", [h()]],
    ["with a divider in it", [hr()]],
    ["with a list in it", [ul(item(p("one")))]],
  ])("%s", (_, held) => {
    for (const offset of [0, 2, 5]) {
      for (const titles of [["outer"], ["outer", "title"]]) same(key("Enter", wrap(toggle("title", ...held)), [...at(0), 0], offset, titles)!);
    }
    for (const titles of [["outer"], ["outer", ""]]) same(key("Enter", wrap(toggle("", ...held)), [...at(0), 0], 0, titles)!);
  });
});

describe.each(Object.entries(HOLDERS))("Backspace at the start of a title, toggle %s", (_, [wrap, at]) => {
  test.each<[string, PMNode]>([
    ["with lines in it", toggle("title", p("one", { color: "blue" }), h("two"))],
    ["with an empty line in it", toggle("title", p())],
    ["without a title", toggle("", p("one"))],
    [
      "with everything a toggle can hold",
      toggle("title", ul(item(p("one"), code("a\nb"))), quote(p("q")), callout(formatted()), toggle("inner", hr()), mentioning()),
    ],
    ["with marks in its title", toggleOf(marked(), [p("one")])],
  ])("%s", (_, block) => {
    for (const titles of [["outer"], ["outer", "title", ""]]) same(key("Backspace", wrap(block), [...at(0), 0], 0, titles)!);
  });
});

describe.each(Object.entries(HOLDERS))("in what a toggle %s holds", (_, [wrap, at]) => {
  const open = ["outer", "title"];
  test.each<[string, PMNode[], Path, boolean]>([
    ["an empty line at the end", [p("one"), p()], [1], true],
    ["an empty line, all there is", [p()], [0], true],
    ["an empty line between two", [p("one"), p(), p("two")], [1], true],
    ["an empty line with a colour at the end", [p("one"), p("", { color: "red" })], [1], true],
    ["an empty line with an alignment at the end", [p("one"), p("", { textAlign: "center" })], [1], true],
    ["an empty heading at the end", [p("one"), h()], [1], true],
    ["a line at the end", [p("one"), p("two")], [1], true],
    ["an empty item at the end", [ul(item(p("one")), item(p()))], [0, 1, 0], true],
    ["an empty line of a quote at the end", [quote(p("one"), p())], [0, 1], true],
  ])("Enter on %s", (_, held, path) => {
    same(key("Enter", wrap(toggle("title", ...held)), [...at(0), 1, ...path], 0, open)!);
  });
  test.each<[string, PMNode[], Path]>([
    ["a line, the first", [p("one"), p("two")], [0]],
    ["a heading, the first", [h("one"), p("two")], [0]],
    ["code, the first", [code("one"), p("two")], [0]],
    ["an empty line, the first of two", [p(), p("two")], [0]],
    ["an empty heading, the first of two", [h(), p("two")], [0]],
    ["an empty line before a list", [p(), ul(item(p("one")))], [0]],
    ["an empty line, all there is", [p()], [0]],
    ["empty code, all there is", [code()], [0]],
    ["empty code, the first of two", [code(), p("two")], [0]],
    ["an item, the first", [ul(item(p("one")), item(p("two")))], [0, 0, 0]],
    ["an empty item, the first", [ul(item(p()), item(p("two")))], [0, 0, 0]],
    ["a line of a quote, the first", [quote(p("one"), p("two"))], [0, 0]],
    ["an empty line of a quote, the first", [quote(p(), p("two"))], [0, 0]],
    ["a line of a callout, the first", [callout(p("one")), p("two")], [0, 0]],
    ["a line under a line", [p("one"), formatted()], [1]],
    ["an empty line under a line", [p("one"), p()], [1]],
  ])("Backspace at the start of %s", (_, held, path) => {
    const outcome = key("Backspace", wrap(toggle("title", ...held)), [...at(0), 1, ...path], 0, open);
    if (outcome) same(outcome);
  });
});

describe.each(Object.entries(HOLDERS).filter(([name]) => !name.startsWith("alone") && name !== "in a quote"))(
  "Backspace below a toggle %s",
  (holder, [wrap, at]) => {
    const inner = toggle("title", p("one"), toggle("inner", p("deep")));
    test.each<[string, PMNode, PMNode]>([
      ["an empty line", inner, p()],
      ["an empty heading", inner, h()],
      ["an empty line under one that holds an empty line", toggle("title", p()), p()],
      ["empty code", inner, code()],
      ["a line", inner, p("x")],
      ["a line with a mention", inner, mentioning()],
      ["code", inner, code("a\nb")],
      ["an item", inner, ul(item(p("x")), item(p("y")))],
      ["a line of a quote", inner, quote(p("x"), p("y"))],
    ])("%s", (what, above, below) => {
      const path = below.isTextblock ? at(1) : below.type.name === "bulletList" ? [...at(1), 0, 0] : [...at(1), 0];
      for (const titles of [["outer"], ["outer", "title"], ["outer", "title", "inner"]]) {
        const outcome = key("Backspace", wrap(above, below), path, 0, titles);
        expect(!!outcome, holder).toBe(!["a line", "a line with a mention", "code"].includes(what));
        if (outcome) same(outcome);
      }
    });
  },
);

test("a line of a quote under a toggle: an empty one goes, and one with text stays (the web takes any line but the first out of its quote)", () => {
  const blocks = (line: PMNode) => [quote(toggle("title", p("one")), line, p("r")), p("tail")];
  const source = serialized(schema.node("doc", null, blocks(p())), 19);
  const model = bindDocument(body(source));
  expect(apply(model, { type: "backspaceAtBlockStart", block: ref(elementAt(source, [0, 1])) }).ok).toBe(true);
  expect(page(source)).toBe(shown(schema.node("doc", null, [quote(toggle("title", p("one")), p("r")), p("tail")])));
  model.destroy();
  for (const line of [p("x"), mentioning(), code("a\nb")]) {
    const doc = serialized(schema.node("doc", null, blocks(line)), 19);
    refuses(doc, { type: "backspaceAtBlockStart", block: ref(elementAt(doc, [0, 1])) }, "unsupported-structure");
  }
});

test("the last line of the page, empty, under a toggle: it stays, as every page ends in one, and the caret goes up", () => {
  const blocks = [p("head"), toggle("title", p("one")), p()];
  for (const titles of [[], ["title"]]) same(key("Backspace", blocks, [2], 0, titles, true)!);
  // Only the caret moves: nothing is written.
  const doc = serialized(schema.node("doc", null, blocks), 19);
  const model = bindDocument(body(doc), undefined, { trailingParagraph: true });
  const changes = counting(doc);
  expect(apply(model, { type: "backspaceAtBlockStart", block: ref(elementAt(doc, [2])) }).ok).toBe(true);
  expect(changes.updates).toBe(0);
  model.destroy();
});

test("a toggle at the end of the page made text: a line is added where it held something else last", () => {
  for (const held of [[p("one"), h("two")], [ul(item(p("one")))]]) {
    same(key("Backspace", [p("head"), toggle("title", ...held)], [1, 0], 0, [], true)!);
  }
});

describe("the block menu", () => {
  const wrapped = (blocks: PMNode[], path: Path, level?: 1 | 2 | 3) =>
    both(
      blocks,
      (at) => ({ type: "wrapInToggle", block: at(path), ...(level && { level }) }),
      (view, at) => {
        const { tr } = view.state;
        const pos = at(path);
        const { color, blockId } = tr.doc.resolve(pos).parent.attrs;
        expect(wrapInToggle(tr, pos, pos, level ?? null)).toBe(true);
        // What its `turnInto` adds: the block keeps its colour, and links to it keep working.
        view.dispatch(tr.setNodeMarkup(pos - 1, undefined, { ...tr.doc.nodeAt(pos - 1)!.attrs, color, blockId }));
      },
    );
  test.each<[string, PMNode]>([
    ["a line", p("one")],
    ["an empty line", p()],
    ["a heading", h("one")],
    ["a line with formatting, a line break, a colour and a link to it", formatted()],
  ])("%s made a toggle", (_, line) => {
    for (const [name, [wrap, at]] of Object.entries(HOLDERS)) {
      if (name === "alone in a toggle") continue;
      same(wrapped(wrap(line), at(0)));
      same(wrapped(wrap(line), at(0), 3));
    }
  });
  test("code made a toggle: its lines become one, with a space for each new line (the web leaves the newlines in)", () => {
    const { model, web } = wrapped([p("head"), code("a\n\nb"), p("tail")], [1]);
    expect(model).toBe(web.replaceAll("⏎", " "));
    expect(model).toContain("detailsSummary(a  b)");
  });
  test("a toggle made text keeps its colour and the links to it, and leaves no empty line behind", () => {
    for (const held of [[p()], [p("one"), code("x")], [h()]]) {
      for (const [wrap, at] of Object.values(HOLDERS)) {
        const { model, web } = both(
          wrap(toggle("title", ...held)),
          (path) => ({ type: "unwrapToggle", block: path([...at(0), 0]) }),
          (view, path) => {
            const { tr } = view.state;
            const pos = path(at(0)) - 1;
            const { color, blockId } = tr.doc.nodeAt(pos)!.attrs;
            expect(unwrapToggle(tr, pos)).toBe(true);
            view.dispatch(tr.setNodeMarkup(pos, undefined, { ...tr.doc.nodeAt(pos)!.attrs, color, blockId }));
          },
        );
        expect(model).toBe(web);
      }
    }
  });
  test("a toggle deleted, or a block in it: one it holds nothing but leaves an empty line", () => {
    const deleted = (blocks: PMNode[], path: Path) =>
      both(
        blocks,
        (at) => ({ type: "deleteBlock", block: at(path) }),
        (view, at) => {
          const pos = at(path) - 1;
          view.dispatch(view.state.tr.delete(pos, pos + view.state.doc.nodeAt(pos)!.nodeSize));
        },
      );
    for (const [wrap, at] of Object.values(HOLDERS)) {
      const outcomes = [
        deleted(wrap(toggle("title", p("one")), p("under")), at(0)),
        deleted(wrap(toggle("title", p("one"), p("two"))), [...at(0), 1, 0]),
        deleted(wrap(toggle("title", p("one"))), [...at(0), 1, 0]),
        deleted(wrap(toggle("title", quote(p("one")))), [...at(0), 1, 0]),
        deleted(wrap(toggle("title", toggle("inner", p("one")))), [...at(0), 1, 0]),
      ];
      for (const { model, web } of outcomes) expect(model).toBe(web);
    }
  });
});

describe("what is refused, and changes nothing", () => {
  const range = (block: string, from: number, to = from) => ({ from: { block, offset: from }, to: { block, offset: to } });
  const whole = () => [p("head"), toggle("title", p("one"), p("two")), p("tail")];
  const cases: Record<string, [PMNode[], Path, (block: string) => EditIntent, string]> = {
    "a line break in a title": [whole(), [1, 0], (block) => ({ type: "insertHardBreak", block, offset: 1 }), "unsupported-structure"],
    "a mention in a title": [
      whole(),
      [1, 0],
      (block) => ({ type: "insertInline", range: range(block, 0, 1), name: "userMention", attrs: { id: "m", userId: "ann", name: "Ann" } }),
      "unsupported-structure",
    ],
    "a formula in a title": [
      whole(),
      [1, 0],
      (block) => ({ type: "insertInline", range: range(block, 1), name: "mathInline", attrs: { latex: "x" } }),
      "unsupported-structure",
    ],
    "a colour on a title": [whole(), [1, 0], (block) => ({ type: "setBlockAttribute", block, key: "color", value: "red" }), "invalid-attribute"],
    "a fourth level": [whole(), [1], (block) => ({ type: "setBlockAttribute", block, key: "level", value: 4 }), "invalid-attribute"],
    ...Object.fromEntries(
      (
        [
          { type: "setBlockType", blockType: "paragraph" },
          { type: "setBlockType", blockType: "heading", level: 1 },
          { type: "setBlockType", blockType: "codeBlock" },
          { type: "convertToList", listType: "bulletList" },
          { type: "wrapInQuote" },
          { type: "wrapInCallout" },
          { type: "wrapInToggle" },
          { type: "deleteBlock" },
        ] as const
      ).map((edit) => [
        `a title: ${Object.values(edit).join(" ")}`,
        [whole(), [1, 0], (block: string) => ({ ...edit, block }) as EditIntent, "unsupported-structure"] as (typeof cases)[string],
      ]),
    ),
    "a line made a title of its own kind": [whole(), [0], (block) => ({ type: "setBlockType", block, blockType: "detailsSummary" }), "unsupported-structure"],
    "a line with a mention made a toggle": [[p("head"), mentioning()], [1], (block) => ({ type: "wrapInToggle", block }), "unsupported-structure"],
    "the first line of an item made a toggle": [[ul(item(p("one")))], [0, 0, 0], (block) => ({ type: "wrapInToggle", block }), "unsupported-structure"],
    "a line that is no title made text": [whole(), [1, 1, 0], (block) => ({ type: "unwrapToggle", block }), "unsupported-structure"],
    "the first line of a toggle joined to its title": [whole(), [1, 1, 0], (block) => ({ type: "backspaceAtBlockStart", block }), "unsupported-structure"],
  };
  test.each(Object.entries(cases))("%s", (_, [blocks, path, intent, reason]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    refuses(source, intent(ref(elementAt(source, path))), reason);
  });
  test("a title and what stands beside it are not joined, from either side", () => {
    const joins: [Path, Path][] = [
      [[0], [1]],
      [
        [1, 0],
        [1, 1],
      ],
      [[1], [2]],
    ];
    for (const [first, next] of joins) {
      const source = serialized(schema.node("doc", null, whole()), 19);
      refuses(source, { type: "joinBlocks", block: ref(elementAt(source, first)), next: ref(elementAt(source, next)) }, "unsupported-structure");
    }
  });
  test("a toggle that holds a block the model does not know is not made text, and that block is named", () => {
    const source = serialized(schema.node("doc", null, [toggle("title", p("one"), table()), p("tail")]), 19);
    const held = ref(elementAt(source, [0, 1, 1]));
    for (const type of ["backspaceAtBlockStart", "unwrapToggle"] as const) {
      refuses(clone(source, 20), { type, block: ref(elementAt(source, [0, 0])) }, "protected-content", held);
    }
  });
  test("one that holds more than an edit may copy is not made text", () => {
    const source = serialized(schema.node("doc", null, [toggle("title", p("x".repeat(24_000))), p("tail")]), 19);
    const model = bindDocument(body(source));
    expect(apply(model, { type: "backspaceAtBlockStart", block: ref(elementAt(source, [0, 0])) })).toMatchObject({ ok: false, tooLarge: true });
    model.destroy();
  });
});

describe("a toggle with a block the model does not know in it can still be written in", () => {
  test.each<[string, Path, (block: string, toggle: string) => EditIntent]>([
    ["Enter in the title, open", [0, 0], (block, open) => ({ type: "splitBlock", block, offset: 1, open: [open] })],
    ["Enter in the title, closed", [0, 0], (block) => ({ type: "splitBlock", block, offset: 1 })],
    ["Enter on the empty last line", [0, 1, 2], (block) => ({ type: "splitBlock", block, offset: 0 })],
    ["Backspace on the empty first line", [0, 1, 0], (block) => ({ type: "backspaceAtBlockStart", block })],
    ["Backspace on an empty line below it", [1], (block) => ({ type: "backspaceAtBlockStart", block })],
  ])("%s", (_, path, intent) => {
    const source = serialized(schema.node("doc", null, [toggle("title", p(), table(), p()), p(), p("tail")]), 19);
    const kept = (body(source).querySelectorAll("table") as Y.XmlElement[])[0]._item!.id;
    const model = bindDocument(body(source));
    expect(apply(model, intent(ref(elementAt(source, path)), ref(elementAt(source, [0]))))).toMatchObject({ ok: true });
    expect((body(source).querySelectorAll("table") as Y.XmlElement[]).map((element) => element._item!.id)).toEqual([kept]);
    webDoc(source).check();
    model.destroy();
  });
});

describe("a toggle the web would not take, or the model does not know, stays a card as a whole", () => {
  type Element = Y.XmlElement<Record<string, string | number>>;
  test.each<[string, (doc: Y.Doc) => void]>([
    ["an attribute the model does not know", (doc) => (elementAt(doc, [1]) as Element).setAttribute("attributeOfTomorrow", "1")],
    ["one on its title", (doc) => (elementAt(doc, [1, 0]) as Element).setAttribute("editedBy", "ann")],
    ["one on the box of what it holds", (doc) => (elementAt(doc, [1, 1]) as Element).setAttribute("open", "1")],
    ["a level that is none", (doc) => (elementAt(doc, [1]) as Element).setAttribute("level", 4)],
    ["a line break in its title", (doc) => elementAt(doc, [1, 0]).insert(1, [new Y.XmlElement("hardBreak")])],
    ["a mention in its title", (doc) => elementAt(doc, [1, 0]).insert(1, [new Y.XmlElement("userMention")])],
    ["no title", (doc) => elementAt(doc, [1]).delete(0, 1)],
    ["two titles", (doc) => elementAt(doc, [1]).insert(0, [new Y.XmlElement("detailsSummary")])],
    ["nothing in it", (doc) => elementAt(doc, [1, 1]).delete(0, 2)],
    ["a line beside its title", (doc) => elementAt(doc, [1]).insert(1, [new Y.XmlElement("paragraph")])],
  ])("%s", (_, change) => {
    const source = serialized(schema.node("doc", null, [p("head"), toggle("title", p("one"), p("two")), p("tail")]), 19);
    change(source);
    const model = bindDocument(body(source));
    expect(model.project().blocks.map(({ kind, name }) => [kind, name])).toEqual([
      ["text-block", "paragraph"],
      ["opaque-block", "details"],
      ["text-block", "paragraph"],
    ]);
    model.destroy();
    refuses(source, { type: "deleteBlock", block: ref(elementAt(source, [1])) }, "protected-content");
  });
  test("every toggle, for a caller that cannot show one", () => {
    const source = serialized(schema.node("doc", null, [p("head"), toggle("title", p("one")), quote(toggle("inner", p("two"))), p("tail")]), 19);
    const model = bindDocument(body(source), undefined, { toggles: false });
    const blocks = model.project().blocks;
    expect(blocks[1]).toEqual({ kind: "opaque-block", name: "details", reason: "unknown-node", ref: ref(elementAt(source, [1])) });
    expect(blocks[2]).toMatchObject({ kind: "block", children: [{ kind: "opaque-block", name: "details", reason: "unknown-node" }] });
    for (const type of ["deleteBlock", "backspaceAtBlockStart"] as const) {
      expect(apply(model, { type, block: blocks[1].ref })).toMatchObject({ ok: false, reason: "protected-content" });
    }
    model.destroy();
  });
});

describe("every edit that writes a copy of a toggle keeps all of it", () => {
  const held = () => [
    p("one", { color: "blue", blockId: "one-id" }),
    ul(item(p("i"), code("a\nb"))),
    toggle("inner", formatted(), mentioning()),
    callout(p("c")),
  ];
  const whole = () => toggleOf(marked(), held());
  const copies: Record<string, [PMNode[], Path, EditIntent["type"]]> = {
    "an item that holds one, indented": [[ul(item(p("first")), item(p("i"), whole())), p("t")], [0, 1], "indentListItem"],
    "an item that holds one, outdented": [[ul(item(p("first"), ul(item(p("i"), whole())))), p("t")], [0, 0, 1, 0], "outdentListItem"],
    "an item before one that holds one, taken out of the list": [[ul(item(p("a")), item(p("b")), item(p("c"), whole())), p("t")], [0, 1], "outdentListItem"],
    "a callout cut in two before one": [[callout(p("a much longer line of text ".repeat(40)), p("b"), whole()), p("t")], [0, 1], "liftFromCallout"],
    "an item that holds one, split": [[ul(item(p("ab"), whole())), p("t")], [0, 0, 0], "splitBlock"],
    "a toggle around one made text": [[toggle("outer", whole()), p("t")], [0, 0], "backspaceAtBlockStart"],
    "one moved": [[whole(), p("t")], [0, 1, 0], "moveBlock"],
    "one that a block is moved past": [[whole(), p("t".repeat(4000)), p("u")], [1], "moveBlock"],
  };
  test.each(Object.entries(copies))("%s", (_, [blocks, path, type]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    const model = bindDocument(body(source));
    const block = ref(elementAt(source, path));
    const direction = path.length > 1 ? "down" : "up";
    expect(apply(model, { type, block, ...(type === "splitBlock" && { offset: 1 }), ...(type === "moveBlock" && { direction }) } as EditIntent)).toMatchObject({
      ok: true,
    });
    const found: string[] = [];
    webDoc(source).descendants((node) => {
      if (node.type.name !== "details" || node.child(0).textContent === "outer") return true;
      found.push(shown(node));
      return false;
    });
    expect(found).toEqual([shown(whole())]);
    model.destroy();
    source.destroy();
  });
});

describe("who edited a block, and when", () => {
  const NOW = 1_000_000;
  const other = { editedBy: "other", editedByName: "Other", editedAt: NOW - 1000 };
  test.each<[string, "Enter" | "Backspace", PMNode[], Path, number, string[]]>([
    ["Enter in the title of a closed toggle", "Enter", [p("one", other)], [0], 2, []],
    ["Enter in the title of an open one", "Enter", [p("one", other)], [0], 2, ["title"]],
    ["Enter on the empty last line", "Enter", [p("one", other), p()], [1, 1], 0, ["title"]],
    ["Backspace on the empty first line", "Backspace", [p(), p("one", other)], [1, 0], 0, ["title"]],
  ])("%s: the same stamps as the web's, and none on a title", (_, name, held, path, offset, titles) => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.setSystemTime(NOW);
    try {
      const user = { id: "staff", name: "Staff" };
      const tracked = EditTracking.configure({ user });
      const source = serialized(schema.node("doc", null, [p("a", other), toggle("title", ...held), p("b", other)]), 19);
      const [native, browser] = [clone(source, 20), clone(source, 21)];
      const model = bindDocument(body(native), { user, now: Date.now });
      const view: FakeView = webPeer(browser, getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options } as never)!());
      const block = ref(elementAt(native, [1, ...path]));
      const open = named(native, titles);
      const intent: EditIntent = name === "Enter" ? { type: "splitBlock", block, offset, open } : { type: "backspaceAtBlockStart", block, open };
      expect(apply(model, intent).ok).toBe(true);
      const pos = start(view.state.doc, [1, ...path]) + offset;
      expect(press(view, name, pos, pos, titles)).toBe(true);
      vi.runOnlyPendingTimers();
      const [mine, its] = [page(native), page(browser)];

      expect(mine).toBe(its);
      expect(JSON.stringify(webDoc(native).toJSON())).not.toMatch(/"detailsSummary","attrs":\{[^}]*edited/);
      view.destroy();
      model.destroy();
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("window", undefined);
    }
  });
  test("Backspace at the start of a title: its line only, as what the toggle held just moves (the web notes all of it)", () => {
    const source = serialized(schema.node("doc", null, [toggle("title", p("one", other), h("two")), p("b", other)]), 19);
    const model = bindDocument(body(source), { user: { id: "staff", name: "Staff" }, now: () => NOW });
    expect(apply(model, { type: "backspaceAtBlockStart", block: ref(elementAt(source, [0, 0])) }).ok).toBe(true);
    const title = p("title", { editedBy: "staff", editedByName: "Staff", editedAt: NOW });
    expect(page(source)).toBe(shown(schema.node("doc", null, [title, p("one", other), h("two"), p("b", other)])));
    model.destroy();
  });
});
