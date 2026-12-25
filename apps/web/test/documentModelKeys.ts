import {
  CommandManager,
  commands as coreCommands,
  extensions as coreExtensions,
  getAttributesFromExtensions,
  getExtensionField,
  resolveExtensions,
  type CommandProps,
  type Editor,
} from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Plugin } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect } from "vitest";
import { atPath } from "../../mobile/test/runtime/documentStructureFixtures";
import { body, ref } from "../../mobile/test/runtime/documentFixtures";
import type { EditIntent, TextRange } from "../../../packages/document-model/src/index";
import { baseExtensions } from "../src/editor/extensions";
import { apply, bindDocument, clone, normalizedWire, schema, serialized, trailingNodePlugins, webDoc, webPeer, type FakeView } from "./documentModelHarness";

// The model against the web's own keys: every extension's shortcuts are tried in the order the editor has them. A test
// file that uses this stubs `document` and `requestAnimationFrame`, and for toggles also `Node`.

export type Path = readonly number[];
type Any = Record<string, never>;
const extensions = resolveExtensions([coreExtensions.Keymap, ...baseExtensions({ collaborative: true, plugins: [] })]);
const attributes = getAttributesFromExtensions(extensions);
const field = (extension: (typeof extensions)[number], name: "addCommands" | "addKeyboardShortcuts", editor: Editor) => {
  const type = schema.nodes[extension.name] ?? schema.marks[extension.name];
  const context = { name: extension.name, options: extension.options as Any, storage: {} as Any, editor, type };
  return (
    (getExtensionField<() => Record<string, (props: { editor: Editor }) => boolean>>(extension, name, context as never) as (() => object) | undefined)?.() ?? {}
  );
};

/**
 * Presses a key in the web's editor; false when no extension takes it. `open`: the titles of the open toggles. The web
 * asks the page's elements which are, so the view answers for them.
 */
export function press(view: FakeView, key: string, from: number, to = from, open: readonly string[] = []): boolean {
  const isOpen = (node: PMNode | null) => !!node && open.includes(node.child(0).textContent);
  const inClosed = (pos: number) => {
    const $pos = view.state.doc.resolve(pos);
    return Array.from({ length: $pos.depth }, (_, depth) => $pos.node(depth + 1)).some(
      (node, depth, around) => node.type.name === "detailsContent" && !isOpen(around[depth - 1]),
    );
  };
  Object.assign(view, {
    nodeDOM: (pos: number) => ({ classList: { contains: () => isOpen(view.state.doc.nodeAt(pos)) } }),
    domAtPos: (pos: number) => ({ node: { nodeType: 1, offsetParent: inClosed(pos) ? null : {} } }),
  });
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
  (editor as { extensionManager: unknown }).extensionManager = { commands, extensions, splittableMarks: Object.keys(schema.marks), attributes };
  const manager = new CommandManager({ editor });
  const priority = (extension: (typeof extensions)[number]) => getExtensionField<number>(extension, "priority") || 100;
  const byPriority = [...extensions].reverse().sort((a, b) => priority(b) - priority(a));
  return byPriority.some((extension) => {
    const keys = field(extension, "addKeyboardShortcuts", editor) as Record<string, (props: { editor: Editor }) => boolean>;
    return keys[key]?.({ editor });
  });
}

export function start(doc: PMNode, path: Path) {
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
export function shown(node: PMNode): string {
  if (node.isText) return node.text!.replaceAll("\n", "⏎") + node.marks.map((mark) => `^${mark.type.name}`).join("");
  if (node.type === schema.nodes.hardBreak) return "⏎";
  const attrs = Object.entries(node.attrs).filter(([key, value]) => value !== null && value !== (node.type.spec.attrs?.[key] as { default: unknown }).default);
  const inside = node.content.content.map(shown).join(node.isTextblock ? "" : " | ");
  return `${node.type.name}${attrs.length ? JSON.stringify(Object.fromEntries(attrs)) : ""}(${inside})`;
}
export const page = (doc: Y.Doc) => shown(webDoc(doc));
/** Nothing the model writes leaves a newline character outside code. */
function noNewlines(doc: Y.Doc) {
  webDoc(doc).descendants((node, _, parent) => {
    if (node.isText && !parent!.type.spec.code) expect(node.text).not.toContain("\n");
  });
}

/** TipTap's plugin that keeps the caret out of a closed toggle: it goes to the title. */
function closedToggles(peer: () => FakeView | undefined): Plugin[] {
  const details = extensions.find(({ name }) => name === "details")!;
  const editor = {
    get view() {
      return peer() ?? { domAtPos: () => ({ node: { nodeType: 1, offsetParent: {} } }) };
    },
    schema,
  };
  const context = { name: details.name, options: details.options as Any, type: schema.nodes.details, editor };
  return getExtensionField<() => Plugin[]>(details, "addProseMirrorPlugins", context as never)!();
}

export interface Outcome {
  model: string;
  web: string;
  caret: string | null;
  webCaret: string;
  wires: [unknown, unknown];
}
/** The model's edit and the web's, each on its own copy of a page, with the caret as "the block's text up to it". */
export function both(
  blocks: PMNode[],
  intent: (at: (path: Path) => string) => EditIntent,
  web: (view: FakeView, at: (path: Path) => number) => void,
  { trailingParagraph = false, toggles = false, peer }: { trailingParagraph?: boolean; toggles?: boolean; peer?: (doc: Y.Doc) => void } = {},
): Outcome {
  const source = serialized(schema.node("doc", null, blocks), 19);
  const [native, browser] = [clone(source, 20), clone(source, 21)];
  const model = bindDocument(body(native), undefined, { trailingParagraph });
  let view: FakeView | undefined = undefined;
  view = webPeer(browser, [...(trailingParagraph ? trailingNodePlugins : []), ...(toggles ? closedToggles(() => view) : [])]);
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

export function same({ model, web, caret, webCaret }: Outcome) {
  expect(model).toBe(web);
  expect(caret).toBe(webCaret);
}
