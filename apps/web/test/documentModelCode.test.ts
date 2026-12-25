import {
  CommandManager,
  commands as coreCommands,
  extensions as coreExtensions,
  getExtensionField,
  resolveExtensions,
  type CommandProps,
  type Editor,
} from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { atPath } from "../../mobile/test/runtime/documentStructureFixtures";
import { body, ref } from "../../mobile/test/runtime/documentFixtures";
import type { EditIntent, TextRange } from "../../../packages/document-model/src/index";
import { baseExtensions } from "../src/editor/extensions";
import { EditTracking } from "../src/editor/blockAttrs";
import {
  apply,
  bindDocument,
  clone,
  counting,
  normalizedWire,
  schema,
  serialized,
  trailingNodePlugins,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

// Code blocks in the model against the web's own keys: every extension's shortcuts are tried in the order the editor has
// them, so that what a key does in code is TipTap's code block, list and quote extensions together.

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

type Path = readonly number[];
type Any = Record<string, never>;
const extensions = resolveExtensions([coreExtensions.Keymap, ...baseExtensions({ collaborative: true, plugins: [] })]);
const field = (extension: (typeof extensions)[number], name: "addCommands" | "addKeyboardShortcuts", editor: Editor) => {
  const type = schema.nodes[extension.name] ?? schema.marks[extension.name];
  const context = { name: extension.name, options: extension.options as Any, storage: {} as Any, editor, type };
  return (
    (getExtensionField<() => Record<string, (props: { editor: Editor }) => boolean>>(extension, name, context as never) as (() => object) | undefined)?.() ?? {}
  );
};

/** Presses a key in the web's editor; false when no extension takes it. */
function press(view: FakeView, key: string, from: number, to = from): boolean {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  const editor = {
    view,
    schema,
    storage: {},
    options: {},
    isEditable: true,
    get state() {
      return view.state;
    },
    get commands() {
      return manager.commands;
    },
    chain: () => manager.createChain(),
    can: () => manager.createCan(),
    isActive: (name: string) => {
      const { $from } = view.state.selection;
      return Array.from({ length: $from.depth }, (_, depth) => $from.node(depth + 1)).some((node) => node.type.name === name);
    },
  } as unknown as Editor;
  // TipTap reads the two spaces of Tab as HTML, which takes a browser: the mixed suite has one.
  const insertContent = (value: string) => (props: CommandProps) => !!props.tr.insertText(value);
  const commands = Object.assign({ ...coreCommands, insertContent }, ...extensions.map((extension) => field(extension, "addCommands", editor)));
  (editor as { extensionManager: unknown }).extensionManager = { commands, extensions, splittableMarks: Object.keys(schema.marks), attributes: [] };
  const manager = new CommandManager({ editor });
  const priority = (extension: (typeof extensions)[number]) => getExtensionField<number>(extension, "priority") || 100;
  const byPriority = [...extensions].reverse().sort((a, b) => priority(b) - priority(a));
  return byPriority.some((extension) => {
    const keys = field(extension, "addKeyboardShortcuts", editor) as Record<string, (props: { editor: Editor }) => boolean>;
    return keys[key]?.({ editor });
  });
}

const text = (value: string) => (value ? schema.text(value) : undefined);
const p = (value = "", attrs?: Record<string, unknown>) => schema.node("paragraph", attrs, text(value));
const h = (value: string) => schema.node("heading", { level: 2 }, text(value));
const br = () => schema.node("hardBreak");
/** Every attribute the web gives a code block, none of them its default. */
const STORED = { language: "typescript", wrap: true, blockId: "code-id" };
const code = (value = "") => schema.node("codeBlock", STORED, text(value));
const item = (...blocks: PMNode[]) => schema.node("listItem", null, blocks);
const ul = (...items: PMNode[]) => schema.node("bulletList", null, items);
const quote = (...blocks: PMNode[]) => schema.node("blockquote", null, blocks);
const callout = (...blocks: PMNode[]) => schema.node("callout", { emoji: "🧭", color: "blue-bg" }, blocks);
const table = () => schema.node("table", null, [schema.node("tableRow", null, [schema.node("tableCell", null, [p("cell")])])]);
/** Marked text, line breaks and nothing else. */
const formatted = () => schema.node("paragraph", { color: "red", blockId: "line-id" }, [schema.text("a", [schema.mark("bold")]), br(), schema.text("b")]);
const mention = () => schema.node("userMention", { id: "m", userId: "ann", name: "Ann" });
const mentioning = () => schema.node("paragraph", null, [schema.text("a", [schema.mark("bold")]), br(), schema.text("b"), mention(), schema.text("c")]);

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

/** A page as text to compare. Newline characters in a line of text are its line breaks: the web leaves some there, the model none. */
function shown(node: PMNode): string {
  if (node.isText) return node.text!.replaceAll("\n", "⏎") + node.marks.map((mark) => `^${mark.type.name}`).join("");
  if (node.type === schema.nodes.hardBreak) return "⏎";
  const attrs = Object.entries(node.attrs).filter(([key, value]) => value !== null && value !== (node.type.spec.attrs?.[key] as { default: unknown }).default);
  const inside = node.content.content.map(shown).join(node.isTextblock ? "" : " | ");
  return `${node.type.name}${attrs.length ? JSON.stringify(Object.fromEntries(attrs)) : ""}(${inside})`;
}
const page = (doc: Y.Doc) => shown(webDoc(doc));
/** Nothing the model writes leaves a newline character outside code. */
function noNewlines(doc: Y.Doc) {
  webDoc(doc).descendants((node, _, parent) => {
    if (node.isText && !parent!.type.spec.code) expect(node.text).not.toContain("\n");
  });
}

interface Outcome {
  model: string;
  web: string;
  caret: string | null;
  webCaret: string;
  wires: [unknown, unknown];
}
/** The model's edit and the web's, each on its own copy of a page, with the caret as "the block's text up to it". */
function both(
  blocks: PMNode[],
  intent: (at: (path: Path) => string) => EditIntent,
  web: (view: FakeView, at: (path: Path) => number) => void,
  { trailingParagraph = false, peer }: { trailingParagraph?: boolean; peer?: (doc: Y.Doc) => void } = {},
): Outcome {
  const source = serialized(schema.node("doc", null, blocks), 19);
  const [native, browser] = [clone(source, 20), clone(source, 21)];
  const model = bindDocument(body(native), undefined, { trailingParagraph });
  const view = webPeer(browser, trailingParagraph ? trailingNodePlugins : []);
  web(view, (path) => start(view.state.doc, path));
  const result = apply(
    model,
    intent((path) => ref(atPath(body(native), path))),
  );
  expect(result).toMatchObject({ ok: true });
  noNewlines(native);
  const selection = result.ok && result.selection ? model.resolveSelection(result.selection) : null;
  const landed = selection && model.project().blocks.length ? selection : null;
  const place = (range: TextRange) => {
    const line = [...lines(model)].find((block) => block.ref === range.from.block)!;
    const content = line.inline.map((part) => (part.kind === "text" ? part.text : part.kind === "hard-break" ? "\n" : "￼")).join("");
    return `${line.name}: ${content.slice(0, range.from.offset)}|${content.slice(range.from.offset, range.to.offset)}`;
  };
  const { $from, $to } = view.state.selection;
  const before = (from: number, to: number) => $from.parent.textBetween(from, to, "\n", (leaf) => (leaf.type === schema.nodes.hardBreak ? "\n" : "￼"));
  if (peer) {
    const other = clone(source, 31);
    peer(other);
    const update = Y.encodeStateAsUpdate(other, Y.encodeStateVector(source));
    for (const doc of [native, browser]) Y.applyUpdate(doc, update);
    other.destroy();
  }
  const outcome = {
    model: page(native),
    web: page(browser),
    caret: landed && place(landed),
    webCaret: `${$from.parent.type.name}: ${before(0, $from.parentOffset)}|${before($from.parentOffset, $to.parentOffset)}`,
    wires: [normalizedWire(body(native)), normalizedWire(body(browser))] as [unknown, unknown],
  };
  view.destroy();
  model.destroy();
  for (const doc of [source, native, browser]) doc.destroy();
  return outcome;
}
function* lines(model: ReturnType<typeof bindDocument>) {
  const stack = [...model.project().blocks].reverse();
  for (let block = stack.pop(); block; block = stack.pop()) {
    if (block.kind === "text-block") yield block;
    else if (block.kind === "block") stack.push(...[...block.children].reverse());
  }
}

/** What holds the blocks a key is pressed in, and the path of the one at an index among them. */
const HOLDERS: Record<string, [(...blocks: PMNode[]) => PMNode[], (index: number) => Path]> = {
  "on the page": [(...blocks) => [p("head"), ...blocks, p("tail")], (index) => [index + 1]],
  "in a quote": [(...blocks) => [p("head"), quote(p("q"), ...blocks, p("r")), p("tail")], (index) => [1, index + 1]],
  "last in a quote": [(...blocks) => [p("head"), quote(p("q"), ...blocks), p("tail")], (index) => [1, index + 1]],
  "alone in a quote": [(...blocks) => [p("head"), quote(...blocks), p("tail")], (index) => [1, index]],
  "in a callout": [(...blocks) => [p("head"), callout(p("q"), ...blocks, p("r")), p("tail")], (index) => [1, index + 1]],
  "alone in a callout": [(...blocks) => [p("head"), callout(...blocks), p("tail")], (index) => [1, index]],
  "in a list item": [(...blocks) => [p("head"), ul(item(p("i"), ...blocks), item(p("j"))), p("tail")], (index) => [1, 0, index + 1]],
  "in the last item": [(...blocks) => [p("head"), ul(item(p("h")), item(p("i"), ...blocks)), p("tail")], (index) => [1, 1, index + 1]],
};

const INTENTS: Record<string, (range: TextRange) => EditIntent> = {
  Enter: ({ from }) => ({ type: "splitBlock", block: from.block, offset: from.offset }),
  "Shift-Enter": ({ from }) => ({ type: "exitCode", block: from.block }),
  Tab: (range) => ({ type: "indentCode", range }),
  "Shift-Tab": (range) => ({ type: "outdentCode", range }),
  Backspace: ({ from }) => ({ type: "backspaceAtBlockStart", block: from.block }),
};
function key(name: string, blocks: PMNode[], path: Path, from: number, to = from, options?: Parameters<typeof both>[3]) {
  return both(
    blocks,
    (at) => INTENTS[name]({ from: { block: at(path), offset: from }, to: { block: at(path), offset: to } }),
    (view, at) => {
      // A newline is what ProseMirror's base keymap puts into code.
      if (!press(view, name, at(path) + from, at(path) + to)) throw new Error("no key");
    },
    options,
  );
}
function same({ model, web, caret, webCaret }: Outcome) {
  expect(model).toBe(web);
  expect(caret).toBe(webCaret);
}

describe.each(Object.entries(HOLDERS))("keys in a code block %s", (_, [wrap, at]) => {
  test.each([
    ["Enter", "ab", 1],
    ["Enter", "ab", 2],
    ["Enter", "", 0],
    ["Enter", "a\n", 2],
    ["Enter", "ab\n\n", 4],
    ["Enter", "\n\n", 2],
    ["Enter", "ab\n\nc", 4],
    ["Shift-Enter", "ab", 1],
    ["Shift-Enter", "", 0],
    ["Tab", "ab", 1],
    ["Tab", "", 0],
    ["Shift-Tab", "a\n   cd", 3],
    ["Shift-Tab", "a\n   cd", 5],
    ["Shift-Tab", "  \n b", 0],
    ["Shift-Tab", " a", 2],
    ["Backspace", "", 0],
  ])("%s in %j at %i", (name, content, offset) => {
    const outcome = key(name, wrap(code(content)), at(0), offset);
    same(outcome);
    if (name !== "Backspace") expect(outcome.wires[0]).toEqual(outcome.wires[1]);
  });
  test.each([
    ["Tab", "ab\ncd\n", 1, 6],
    ["Tab", "ab\ncd\nef", 0, 4],
    ["Tab", "abc", 1, 2],
    ["Shift-Tab", "  ab\n cd\n    ef", 0, 13],
    ["Shift-Tab", "a  b\n  c", 1, 6],
    ["Shift-Tab", "ab", 0, 2],
    ["Shift-Tab", "a\n  b\nc\n d", 0, 9],
  ])("%s in %j from %i to %i", (name, content, from, to) => same(key(name, wrap(code(content)), at(0), from, to)));
});

describe.each(Object.entries(HOLDERS))("Backspace at the start of a block with text %s", (_, [wrap, at]) => {
  test.each<[string, PMNode, PMNode]>([
    ["a line under code", code("a\nb"), p("x")],
    ["a formatted line under code", code("a\nb"), formatted()],
    ["a line under empty code", code(), formatted()],
    ["an empty line under code", code("ab"), p()],
    ["code under code", code("a"), code("b\nc")],
    ["code under a line", formatted(), code("b\nc")],
    ["code under an empty line", p(), code("b\nc")],
    ["code under code that ends with an empty line", code("a\n"), code("\nc")],
  ])("%s", (_, above, below) => {
    // In a quote the web takes any line but the first out of it, also a line of text: the iPad joins them.
    const inQuote = wrap(above).some((block) => block.type === schema.nodes.blockquote);
    const outcome = key("Backspace", wrap(above, below), at(1), 0);
    if (!inQuote) same(outcome);
    else
      expect(outcome.model).toBe(
        both(
          wrap(above, below),
          (path) => ({ type: "joinBlocks", block: path(at(0)), next: path(at(1)) }),
          () => {},
        ).model,
      );
  });
});

describe("Backspace elsewhere", () => {
  test.each<[string, PMNode[], Path]>([
    ["code the page starts with becomes text", [code("a\n\nb"), p("t")], [0]],
    ["empty code the page starts with", [code(), p("t")], [0]],
    ["empty code, the whole page", [code()], [0]],
    ["code after a list", [ul(item(p("i"))), code("a\nb"), p("t")], [1]],
    ["code after a list that ends with code", [ul(item(p("i"), code("x"))), code("a\nb"), p("t")], [1]],
    ["a line after a list that ends with code", [ul(item(p("i"), code("x"))), formatted(), p("t")], [1]],
    ["code, first in a quote after a line", [p("head"), quote(code("a\nb"), p("r")), p("t")], [1, 0]],
    ["empty code in a callout in a quote", [quote(p("q"), callout(p("c"), code(), p("d")), p("r")), p("t")], [0, 1, 1]],
    ["empty code in a list in a callout", [callout(ul(item(p("i"), code(), p("k")), item(p("j")))), p("t")], [0, 0, 0, 1]],
    ["empty code in a nested list", [ul(item(p("i"), ul(item(p("n"), code()), item(p("m")))), item(p("j"))), p("t")], [0, 0, 1, 0, 1]],
  ])("%s", (_, blocks, path) => same(key("Backspace", blocks, path, 0)));
  test("code under a quote goes into it whole, as any line does on the iPad (the web adds its text to the last line)", () => {
    const { model, web } = key("Backspace", [quote(p("q")), code("a\nb"), p("t")], [1], 0);
    expect(model).toBe(shown(schema.node("doc", null, [quote(p("q"), code("a\nb")), p("t")])));
    expect(web).toBe(shown(schema.node("doc", null, [quote(p("qa\nb")), p("t")])));
  });
});

describe("a block made code, or code another block", () => {
  const TYPES: Record<string, [string, (block: string) => EditIntent]> = {
    text: ["Mod-Alt-0", (block) => ({ type: "setBlockType", block, blockType: "paragraph" })],
    heading: ["Mod-Alt-2", (block) => ({ type: "setBlockType", block, blockType: "heading", level: 2 })],
    code: ["Mod-Alt-c", (block) => ({ type: "setBlockType", block, blockType: "codeBlock" })],
    bullets: ["Mod-Shift-8", (block) => ({ type: "convertToList", block, listType: "bulletList" })],
    numbers: ["Mod-Shift-7", (block) => ({ type: "convertToList", block, listType: "orderedList" })],
    tasks: ["Mod-Shift-9", (block) => ({ type: "convertToList", block, listType: "taskList" })],
    quote: ["Mod-Shift-b", (block) => ({ type: "wrapInQuote", block })],
  };
  const change = (blocks: PMNode[], path: Path, to: string) =>
    both(
      blocks,
      (at) => TYPES[to][1](at(path)),
      (view, at) => void press(view, TYPES[to][0], at(path)),
    );
  test.each(["text", "heading", "bullets", "numbers", "tasks", "quote"])("code to %s", (to) => {
    for (const content of ["a\n\nb\n", ""]) {
      const { model, web } = change([p("head"), code(content), p("tail")], [1], to);
      expect(model).toBe(web);
    }
  });
  test.each<[string, PMNode]>([
    ["a line", p("a")],
    ["an empty line", p()],
    ["a heading", h("a")],
    ["a line with formatting and line breaks", formatted()],
  ])("%s to code", (_, block) => {
    for (const blocks of [
      [p("head"), block, p("tail")],
      [p("head"), callout(p("q"), block), p("tail")],
      [p("head"), ul(item(p("i"), block)), p("tail")],
    ]) {
      const path = blocks[1].isTextblock ? [1] : blocks[1].type.name === "callout" ? [1, 1] : [1, 0, 1];
      const { model, web } = change(blocks, path, "code");
      expect(model).toBe(web);
    }
  });
});

describe("a range across blocks that starts or ends in code", () => {
  type Point = [Path, number];
  const across = (blocks: PMNode[], from: Point, to: Point, typed: string) =>
    both(
      blocks,
      (at) => ({ type: "replaceAcrossBlocks", from: { block: at(from[0]), offset: from[1] }, to: { block: at(to[0]), offset: to[1] }, text: typed }),
      (view, at) => {
        const range = [at(from[0]) + from[1], at(to[0]) + to[1]] as const;
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, ...range)));
        view.dispatch(typed ? view.state.tr.insertText(typed) : view.state.tr.deleteRange(...range));
      },
    );
  const plainBreak = () => schema.node("paragraph", null, [schema.text("ab"), br(), schema.text("c")]);
  const bold = () => schema.node("paragraph", null, [schema.text("abc", [schema.mark("bold")])]);
  test.each<[string, PMNode[], Point, Point]>([
    ["a line to code", [p("abc"), code("x\ny\nz"), p("t")], [[0], 1], [[1], 1]],
    ["a line to the end of code", [p("abc"), code("x\ny"), p("t")], [[0], 1], [[1], 3]],
    ["the start of a line to code", [p("abc"), code("x\ny"), p("t")], [[0], 0], [[1], 1]],
    ["the start of a line to the start of code", [p("abc"), code("x\ny"), p("t")], [[0], 0], [[1], 0]],
    ["an empty line to code", [p(), code("x\ny"), p("t")], [[0], 0], [[1], 1]],
    ["code to a line", [code("x\ny"), p("abc"), p("t")], [[0], 1], [[1], 1]],
    ["the end of code to the start of a line", [code("x"), p("abc"), p("t")], [[0], 1], [[1], 0]],
    ["code to right after a mention", [code("x\ny"), mentioning(), p("t")], [[0], 1], [[1], 4]],
    ["the start of code to a line", [code("x\ny"), p("abc"), p("t")], [[0], 0], [[1], 1]],
    ["code to code", [code("x\ny"), code("a\nb"), p("t")], [[0], 1], [[1], 1]],
    ["code to code past a line", [code("x\ny"), mentioning(), code("a\nb"), p("t")], [[0], 1], [[2], 1]],
    ["a line to a line past code", [p("abc"), code("x\ny"), formatted(), p("t")], [[0], 1], [[2], 1]],
    ["code to a line in a quote", [code("x\ny"), quote(p("abc"), p("d")), p("t")], [[0], 1], [[1, 0], 1]],
    ["a line in a quote to code", [quote(p("abc")), code("x\ny"), p("t")], [[0, 0], 1], [[1], 1]],
    ["code in a callout to a line under it", [callout(code("x\ny")), p("abc"), p("t")], [[0, 0], 1], [[1], 1]],
    ["code to a list item", [code("x\ny"), ul(item(p("abc"), p("e")), item(p("d"))), p("t")], [[0], 1], [[1, 0, 0], 1]],
    ["a list item to code", [ul(item(p("abc")), item(p("d"))), code("x\ny"), p("t")], [[0, 1, 0], 1], [[1], 1]],
    ["code to a heading", [code("x\ny"), h("abc"), p("t")], [[0], 1], [[1], 1]],
  ])("%s", (_, blocks, from, to) => {
    for (const typed of ["", "Z"]) same(across(blocks, from, to, typed));
  });
  test.each<[string, PMNode, number]>([
    ["a formatted line", bold(), 1],
    ["a line with a line break after its text", plainBreak(), 1],
    ["a line, right before its line break", plainBreak(), 2],
    ["the start of a line with a mention", mentioning(), 0],
    ["right before a line break and a mention", mentioning(), 1],
    ["right before a mention", mentioning(), 3],
    ["text before a mention", mentioning(), 2],
  ])("code to %s: both stay, as on the web, with the caret in the code", (_, line, offset) => {
    for (const typed of ["", "Z"]) {
      const { model, web, caret } = across([code("x\ny"), line, p("t")], [[0], 1], [[1], offset], typed);
      expect(model).toBe(web);
      expect(caret).toBe(`codeBlock: x${typed}|`);
    }
  });
  test("the whole page, code first: an empty line, as the web's keymap leaves it", () => {
    const [from, to]: Point[] = [
      [[0], 0],
      [[1], 1],
    ];
    expect(across([code("x\ny"), p("t")], from, to, "").model).toBe("doc(paragraph())");
    same(across([code("x\ny"), p("t")], from, to, "Z"));
  });
});

describe("someone else writes meanwhile", () => {
  const keys: Record<string, [string, string, number, number?]> = {
    "a new line": ["Enter", "ab cd", 2],
    "leaving at the end": ["Enter", "ab\n\n", 4],
    "leaving from the middle": ["Shift-Enter", "ab cd", 2],
    "an indent": ["Tab", "ab\ncd", 0, 5],
    "an indent taken away": ["Shift-Tab", "  ab\n  cd", 0, 9],
  };
  const peer = (doc: Y.Doc) => {
    const line = atPath(body(doc), [0]).get(0) as Y.XmlText;
    line.insert((line.toString() as string).indexOf("b"), "PEER");
  };
  test.each(Object.entries(keys))("%s: what they typed stays where they typed it", (_, [name, content, from, to]) => {
    const { model, web } = key(name, [code(content), p("tail")], [0], from, to, { peer });
    expect(model).toContain("aPEERb");
    // The web writes the selected lines again for Tab, so what others typed between them ends up beside them.
    if (!name.endsWith("Tab")) expect(model).toBe(web);
  });
  test("code made text is a new block, and what they typed in the old one goes with it, as on the web", () => {
    const { model, web } = key("Backspace", [code("ab cd"), p("tail")], [0], 0, 0, { peer });
    expect(model).toBe(web);
    expect(model).not.toContain("PEER");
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
  const at = (block: string, from: number, to = from) => ({ from: { block, offset: from }, to: { block, offset: to } });
  const cases: Record<string, [PMNode[], Path, (block: string) => EditIntent, string]> = {
    "bold in code": [[code("abc")], [0], (block) => ({ type: "toggleMark", range: at(block, 0, 2), mark: "bold" }), "unsupported-structure"],
    "a link in code": [
      [code("abc")],
      [0],
      (block) => ({ type: "toggleMark", range: at(block, 0, 2), mark: "link", attrs: { href: "https://example.com" } }),
      "unsupported-structure",
    ],
    "a mention in code": [
      [code("@a")],
      [0],
      (block) => ({ type: "insertInline", range: at(block, 0, 2), name: "userMention", attrs: { id: "m", userId: "ann", name: "Ann" } }),
      "unsupported-structure",
    ],
    "a colour on code": [[code("abc")], [0], (block) => ({ type: "setBlockAttribute", block, key: "color", value: "red" }), "invalid-attribute"],
    "a mention joined to code": [[code("abc"), mentioning()], [1], (block) => ({ type: "backspaceAtBlockStart", block }), "unsupported-structure"],
    "a line with a mention made code": [[mentioning()], [0], (block) => ({ type: "setBlockType", block, blockType: "codeBlock" }), "unsupported-structure"],
    "the first line of a list item made code": [
      [ul(item(p("i")))],
      [0, 0, 0],
      (block) => ({ type: "setBlockType", block, blockType: "codeBlock" }),
      "unsupported-structure",
    ],
    "an indent in a line of text": [[p("abc")], [0], (block) => ({ type: "indentCode", range: at(block, 1) }), "unsupported-structure"],
    "Shift-Enter's way out of a line of text": [[p("abc")], [0], (block) => ({ type: "exitCode", block }), "unsupported-structure"],
    "an indent past the end": [[code("abc")], [0], (block) => ({ type: "indentCode", range: at(block, 1, 9) }), "invalid-range"],
    "empty code in a quote with a block the model does not know after it": [
      [quote(p("a"), code(), table(), p("b"))],
      [0, 1],
      (block) => ({ type: "backspaceAtBlockStart", block }),
      "protected-content",
    ],
  };
  test.each(Object.entries(cases))("%s", (_, [blocks, path, intent, reason]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    refuses(source, intent(ref(atPath(body(source), path))), reason);
  });

  test.each<[string, (element: Y.XmlElement<Record<string, string | number>>) => void]>([
    ["an attribute the model does not know", (element) => element.setAttribute("attributeOfTomorrow", "1")],
    ["a language that is no text", (element) => element.setAttribute("language", 7)],
    ["a wrap that is neither on nor off", (element) => element.setAttribute("wrap", "yes")],
    ["formatted text", (element) => (element.get(0) as Y.XmlText).format(0, 1, { bold: {} })],
    ["a hard break", (element) => element.insert(1, [new Y.XmlElement("hardBreak")])],
    ["an embed", (element) => (element.get(0) as Y.XmlText).insertEmbed(1, { image: "x" })],
  ])("%s: the whole block stays a card", (_, change) => {
    const source = serialized(schema.node("doc", null, [p("head"), code("ab"), p("tail")]), 19);
    const element = atPath(body(source), [1]);
    change(element as Y.XmlElement<Record<string, string | number>>);
    const model = bindDocument(body(source));
    expect(model.project().blocks[1]).toMatchObject({ kind: "opaque-block", name: "codeBlock" });
    model.destroy();
    refuses(source, { type: "backspaceAtBlockStart", block: ref(atPath(body(source), [2])) }, "protected-content");
  });
});

describe("every edit that writes a copy of code keeps its text and each of its attributes", () => {
  const CODE = "a\n  b\n";
  const copies: Record<string, [PMNode[], Path, EditIntent["type"]]> = {
    "an item that holds some, indented": [[ul(item(p("first")), item(p("i"), code(CODE))), p("t")], [0, 1], "indentListItem"],
    "an item that holds some, outdented": [[ul(item(p("first"), ul(item(p("i"), code(CODE))))), p("t")], [0, 0, 1, 0], "outdentListItem"],
    "an item before one that holds some, taken out of the list": [
      [ul(item(p("a")), item(p("b")), item(p("c"), code(CODE))), p("t")],
      [0, 1],
      "outdentListItem",
    ],
    "code in a quote of its own": [[p("h"), code(CODE), p("t")], [1], "wrapInQuote"],
    "code in a callout of its own": [[p("h"), code(CODE), p("t")], [1], "wrapInCallout"],
    "code taken out of a callout": [[callout(p("a longer line"), code(CODE), p("b")), p("t")], [0, 1], "liftFromCallout"],
    "a callout cut in two before code": [[callout(p("a much longer line of text"), p("b"), code(CODE)), p("t")], [0, 1], "liftFromCallout"],
    "code after a quote, moved into it": [[quote(p("q")), code(CODE), p("t")], [1], "backspaceAtBlockStart"],
  };
  test.each(Object.entries(copies))("%s", (_, [blocks, path, type]) => {
    const source = serialized(schema.node("doc", null, blocks), 19);
    const model = bindDocument(body(source));
    expect(apply(model, { type, block: ref(atPath(body(source), path)) } as EditIntent).ok).toBe(true);
    const found = body(source).querySelectorAll("codeBlock") as Y.XmlElement[];
    expect(found.map((element) => [element.getAttributes(), element.toArray().map(String).join("")])).toEqual([[STORED, CODE]]);
    model.destroy();
    source.destroy();
  });
});

describe("who edited a block, and when", () => {
  const NOW = 1_000_000;
  const other = { editedBy: "other", editedByName: "Other", editedAt: NOW - 1000 };
  const stamped = (value: string) => schema.node("codeBlock", { ...STORED, ...other }, text(value));
  test.each<[string, string, string, number, number?]>([
    ["a new line", "Enter", "ab", 1],
    ["leaving at the end", "Enter", "ab\n\n", 4],
    ["leaving from the middle", "Shift-Enter", "ab", 1],
    ["an indent", "Tab", "ab\ncd", 0, 5],
    ["an indent taken away", "Shift-Tab", "  ab\n  cd", 0, 9],
    ["empty code made text", "Backspace", "", 0],
  ])("%s: the same stamps as the web's", (_, name, content, from, to = from) => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.setSystemTime(NOW);
    try {
      const user = { id: "staff", name: "Staff" };
      const tracked = EditTracking.configure({ user });
      for (const holder of [undefined, quote, callout]) {
        const inside = [p("a", other), stamped(content), p("b", other)];
        const source = serialized(schema.node("doc", null, holder ? [holder(...inside), p("t", other)] : inside), 19);
        const [native, browser] = [clone(source, 20), clone(source, 21)];
        const model = bindDocument(body(native), { user, now: Date.now });
        const view = webPeer(browser, getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options } as never)!());
        const path = holder ? [0, 1] : [1];
        const block = ref(atPath(body(native), path));
        expect(apply(model, INTENTS[name]({ from: { block, offset: from }, to: { block, offset: to } })).ok).toBe(true);
        const pos = start(view.state.doc, path);
        expect(press(view, name, pos + from, pos + to)).toBe(true);
        vi.runOnlyPendingTimers();
        expect(page(native)).toBe(page(browser));
        view.destroy();
        model.destroy();
        for (const doc of [source, native, browser]) doc.destroy();
      }
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("window", undefined);
    }
  });
});
