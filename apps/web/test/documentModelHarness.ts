import {
  CommandManager,
  commands,
  createChainableState,
  extensions as coreExtensions,
  getAttributesFromExtensions,
  getExtensionField,
  getSchema,
  resolveExtensions,
  type CommandProps,
  type Editor,
} from "@tiptap/core";
import { TrailingNode } from "@tiptap/extensions";
import { type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Plugin, type Transaction } from "@tiptap/pm/state";
import { ySyncPlugin, ySyncPluginKey, initProseMirrorDoc } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { baseExtensions } from "../src/editor/extensions";
import { deleteBlock } from "../src/editor/blockActions";
import { bindDocument, type Block, type DocumentBinding, type EditIntent } from "../../../packages/document-model/src/index";

const extensions = baseExtensions({ collaborative: true, plugins: [] });
export const schema = getSchema(extensions);
export function trailingNodePluginsFor(schema: Schema) {
  return getExtensionField(TrailingNode, "addProseMirrorPlugins", {
    name: TrailingNode.name,
    options: TrailingNode.options,
    editor: { schema } as Editor,
  })!();
}
export const trailingNodePlugins = trailingNodePluginsFor(schema);
const resolved = resolveExtensions(extensions);
const splittableMarks = Object.keys(schema.marks);
const editor = { extensionManager: { attributes: getAttributesFromExtensions(resolved), splittableMarks } };

export function enter(state: EditorState, pos: number): Transaction | null {
  const selection = TextSelection.create(state.doc, pos);
  const selected = EditorState.create({ doc: state.doc, selection });
  const tr = selected.tr;
  const props = { state: createChainableState({ state: selected, transaction: tr }), tr, dispatch: () => {}, editor } as CommandProps;
  const item = selection.$from.depth >= 2 ? selection.$from.node(-1) : null;
  if (item && ["listItem", "taskItem"].includes(item.type.name) && commands.splitListItem(item.type)(props)) return tr;
  return commands.createParagraphNear()(props) || commands.liftEmptyBlock()(props) || commands.splitBlock()(props) ? tr : null;
}

export function listBackspace(view: FakeView, start: number) {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start)));
  return shortcut(tiptapEditor(view), "listKeymap", "Backspace");
}

/** The commands of the web's block type menu for quotes, dividers and lists, as their extensions define them. */
const menuCommands = Object.assign(
  {},
  ...["blockquote", "horizontalRule", "bulletList", "orderedList", "taskList"].map((name) => {
    const extension = resolved.find((extension) => extension.name === name)!;
    return getExtensionField<() => object>(extension, "addCommands", { name, options: extension.options })!();
  }),
);

export function tiptapEditor(view: FakeView) {
  const editor = {
    view,
    schema,
    options: { parseOptions: {}, enableContentCheck: false },
    extensionManager: { commands: { ...commands, ...menuCommands }, extensions: resolved, splittableMarks },
    get state() {
      return view.state;
    },
    get commands() {
      return manager.commands;
    },
    chain: () => manager.createChain(),
  } as unknown as Editor;
  const manager = new CommandManager({ editor });
  return editor;
}

function shortcut(editor: Editor, name: string, key: "Backspace" | "Delete") {
  const extension = name === "keymap" ? coreExtensions.Keymap : resolved.find((extension) => extension.name === name)!;
  const shortcuts = getExtensionField(extension, "addKeyboardShortcuts", { name, options: extension.options, editor })!();
  return shortcuts[key]?.({ editor }) ?? false;
}

export function deleteKey(view: FakeView, key: "Backspace" | "Delete", from: number, to = from) {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  const editor = tiptapEditor(view);
  return shortcut(editor, "listKeymap", key) || shortcut(editor, "keymap", key);
}

export function deleteFromHandle(view: FakeView, node: PMNode, pos: number) {
  const editor = tiptapEditor(view);
  editor.commands.setNodeSelection(pos);
  deleteBlock(editor, { node, pos });
}

/** A ProseMirror "view" with no DOM that runs plugin views, so ySyncPlugin binds exactly as on the web. */
export class FakeView {
  state: EditorState;
  views: { update?: (view: FakeView, prev: EditorState) => void; destroy?: () => void }[] = [];
  root = { getSelection: () => null };
  dom = {};
  constructor(state: EditorState) {
    this.state = state;
    for (const plugin of state.plugins) if (plugin.spec.view) this.views.push(plugin.spec.view(this as never) as never);
  }
  hasFocus() {
    return false;
  }
  endOfTextblock(direction: string) {
    const { $head } = this.state.selection;
    return $head.parentOffset === (direction === "backward" ? 0 : $head.parent.content.size);
  }
  dispatch(tr: Transaction) {
    const prev = this.state;
    this.state = this.state.apply(tr);
    for (const view of this.views) view.update?.(this, prev);
  }
  destroy() {
    for (const view of this.views) view.destroy?.();
  }
}

export function webPeer(doc: Y.Doc, plugins: Plugin[] = [], peerSchema = schema) {
  const fragment = doc.getXmlFragment("default");
  const state = EditorState.create({ schema: peerSchema, plugins: [ySyncPlugin(fragment), ...plugins] });
  const view = new FakeView(state);
  // Let the sync plugin observe the shared document before the first command.
  // Otherwise a first edit to an empty paragraph is treated as an initialization placeholder.
  if (fragment.length) view.dispatch(view.state.tr);
  return view;
}

export function serialized(node: PMNode, clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  // Use the real web binding to write the initial content.
  const view = webPeer(doc, [], node.type.schema);
  view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, node.content));
  view.destroy();
  return doc;
}

export function clone(doc: Y.Doc, clientID: number) {
  const copy = new Y.Doc();
  copy.clientID = clientID;
  copy.getXmlFragment("default");
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

export const wire = (root: Y.XmlFragment | Y.XmlElement): unknown =>
  root
    .toArray()
    .map((child) =>
      child instanceof Y.XmlText
        ? { text: child.toDelta() }
        : child instanceof Y.XmlElement
          ? [child.nodeName, child.getAttributes(), wire(child)]
          : String(child),
    );

/** The document a fresh web client would open, read from a clone so the read can't write to the source. */
export function webDoc(doc: Y.Doc): PMNode {
  const copy = clone(doc, 999_999);
  return initProseMirrorDoc(copy.getXmlFragment("default"), schema).doc;
}

export function counting(doc: Y.Doc) {
  const state = { transactions: 0, updates: 0 };
  doc.on("afterTransaction", () => state.transactions++);
  doc.on("update", () => state.updates++);
  return state;
}

export const apply = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);
export const range = (block: string, from: number, to = from) => ({ from: { block, offset: from }, to: { block, offset: to } });
export { bindDocument, ySyncPluginKey };

export function subtreeBytes(type: Y.XmlElement | Y.XmlText) {
  const standalone = new Y.Doc();
  standalone.clientID = 900;
  standalone.getXmlFragment("default").push([type.clone()]);
  return Y.encodeStateAsUpdate(standalone);
}

export function blocksInOrder(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => (block.kind === "block" ? [block, ...blocksInOrder(block.children)] : [block]));
}

/** Recurring tests compare formatting, ignoring only empty text types and redundant identical format boundaries. */
export function normalizedWire(root: Y.XmlFragment): unknown {
  type Run = { insert: string; attributes?: Record<string, unknown> };
  const sorted = (attrs?: Record<string, unknown>) => JSON.stringify(Object.entries(attrs ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return root.toArray().flatMap((child): unknown[] => {
    if (child instanceof Y.XmlElement) return [[child.nodeName, child.getAttributes(), normalizedWire(child)]];
    if (!(child instanceof Y.XmlText)) return [String(child)];
    const out: Run[] = [];
    for (const run of child.toDelta() as Run[]) {
      const last = out.at(-1);
      if (last && sorted(last.attributes) === sorted(run.attributes)) last.insert += run.insert;
      else out.push({ ...run });
    }
    return out.length ? [{ text: out }] : [];
  });
}
