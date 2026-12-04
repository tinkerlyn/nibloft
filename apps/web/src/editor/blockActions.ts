import { Extension, getTextBetween, getTextSerializersFromSchema, type ChainedCommands, type Editor } from "@tiptap/core";
import type { Node, Schema } from "@tiptap/pm/model";
import { NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { hasAttr } from "./blockAttrs";
import { blockDepth } from "./tabsBlock";

/** A block of the page, where it starts. */
export interface Block {
  node: Node;
  pos: number;
}

/**
 * What a block of text can be turned into, from the menu of its handle: the same blocks of text as in the "/" menu
 * (toggles included), in the same order.
 */
export const TURN_INTO = [
  "paragraph",
  "h1",
  "h2",
  "h3",
  "bulletList",
  "orderedList",
  "taskList",
  "blockquote",
  "callout",
  "toggle",
  "toggleH1",
  "toggleH2",
  "toggleH3",
  "codeBlock",
] as const;
export type TurnInto = (typeof TURN_INTO)[number];

/** The kinds of toggle: plain, or with a heading as its title. */
const TOGGLE_LEVEL: Partial<Record<TurnInto, 1 | 2 | 3 | null>> = { toggle: null, toggleH1: 1, toggleH2: 2, toggleH3: 3 };
const isToggle = (kind: TurnInto) => kind in TOGGLE_LEVEL;

/** Still the same block at the same place (the page may have changed under an open menu)? */
export function stillThere(editor: Editor, b: Block): boolean {
  return editor.state.doc.nodeAt(b.pos) === b.node;
}

/** Blocks holding lines of text only (lists, quotes), which can be made of plain lines and back. */
const OF_TEXT = ["bulletList", "orderedList", "taskList", "listItem", "taskItem", "blockquote", "callout"];

/**
 * Blocks made of text (or of lists and quotes of text) can be turned into another kind. So can a toggle, whatever it
 * holds: its title is its text, and the blocks it holds are kept.
 */
export function canTurnInto(b: Block): boolean {
  if (b.node.isTextblock || b.node.type.name === "details") return true;
  if (OF_TEXT.includes(b.node.type.name)) {
    let onlyText = true;
    b.node.descendants((n) => {
      if (n.isBlock && !n.isTextblock && !OF_TEXT.includes(n.type.name)) onlyText = false;
      return onlyText;
    });
    return onlyText;
  }
  return false;
}

/** What the block is now, to tick it in "Turn into". */
export function currentKind(b: Block): TurnInto | null {
  const n = b.node;
  if (n.type.name === "heading") return `h${n.attrs.level}` as TurnInto;
  if (n.type.name === "details") return n.attrs.level ? (`toggleH${n.attrs.level}` as TurnInto) : "toggle";
  if (n.type.name === "listItem" || n.type.name === "taskItem") return null;
  return (TURN_INTO as readonly string[]).includes(n.type.name) ? (n.type.name as TurnInto) : null;
}

const MAKE: Record<Exclude<TurnInto, "toggle" | "toggleH1" | "toggleH2" | "toggleH3">, (c: ChainedCommands) => ChainedCommands> = {
  paragraph: (c) => c,
  h1: (c) => c.setHeading({ level: 1 }),
  h2: (c) => c.setHeading({ level: 2 }),
  h3: (c) => c.setHeading({ level: 3 }),
  bulletList: (c) => c.toggleBulletList(),
  orderedList: (c) => c.toggleOrderedList(),
  taskList: (c) => c.toggleTaskList(),
  blockquote: (c) => c.setBlockquote(),
  callout: (c) => c.setCallout(),
  codeBlock: (c) => c.setCodeBlock(),
};

/**
 * A toggle's title becomes a line of text in its place, and the blocks it held follow that line (nothing is lost; an
 * empty toggle leaves no empty line behind). The line can then be turned into any other kind.
 */
export function unwrapToggle(tr: Transaction, pos: number): boolean {
  const node = tr.doc.nodeAt(pos);
  if (!node || node.type.name !== "details") return false;
  const { schema } = tr.doc.type;
  const [summary, content] = [node.child(0), node.child(1)];
  const held: Node[] = [];
  content.forEach((c) => held.push(c));
  const empty = held.length === 1 && held[0].type.name === "paragraph" && held[0].content.size === 0;
  tr.replaceWith(pos, pos + node.nodeSize, [schema.nodes.paragraph.create(null, summary.content), ...(empty ? [] : held)]);
  return true;
}

/** A line's content as text with its marks, for a toggle's title, which takes nothing else (no mentions, no line breaks). */
function asText(line: Node, schema: Schema): Node[] {
  const textSerializers = getTextSerializersFromSchema(schema);
  const out: Node[] = [];
  line.forEach((c, offset) => {
    if (c.isText) return void out.push(c);
    const text = getTextBetween(line, { from: offset, to: offset + c.nodeSize }, { textSerializers }).replace(/\s*\n\s*/g, " ");
    if (text) out.push(schema.text(text, c.marks));
  });
  return out;
}

/**
 * The blocks between `from` and `to` (lines of text, side by side in the same parent) become a toggle: the first line
 * is its title, the others go inside it. The caret goes to the end of the title. False when it can't be done there
 * (the first block isn't a line of text, or no toggle can stand in that place).
 */
export function wrapInToggle(tr: Transaction, from: number, to: number, level: 1 | 2 | 3 | null): boolean {
  const { schema } = tr.doc.type;
  const range = tr.doc.resolve(from).blockRange(tr.doc.resolve(to));
  if (!range) return false;
  const blocks: Node[] = [];
  for (let i = range.startIndex; i < range.endIndex; i++) blocks.push(range.parent.child(i));
  const [first, ...rest] = blocks;
  if (!first?.isTextblock || !range.parent.canReplaceWith(range.startIndex, range.endIndex, schema.nodes.details)) return false;
  const summary = schema.nodes.detailsSummary.create(null, asText(first, schema));
  const content = schema.nodes.detailsContent.create(null, rest.length ? rest : [schema.nodes.paragraph.create()]);
  tr.replaceWith(range.start, range.end, schema.nodes.details.create({ level }, [summary, content]));
  tr.setSelection(TextSelection.create(tr.doc, range.start + 2 + summary.content.size));
  return true;
}

export function turnInto(editor: Editor, b: Block, kind: TurnInto) {
  const { pos, node } = b;
  const fromToggle = node.type.name === "details";
  // A toggle into another kind of toggle: only its title changes; what it holds stays in it (and it stays open).
  if (fromToggle && isToggle(kind)) {
    return editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, level: TOGGLE_LEVEL[kind] ?? null });
        tr.setSelection(TextSelection.create(tr.doc, pos + 2 + node.child(0).content.size));
        return true;
      })
      .run();
  }
  const plain = editor
    .chain()
    .focus()
    // A toggle: its title as a line of text first, what it held after it.
    .command(({ tr }) => !fromToggle || unwrapToggle(tr, pos))
    // The whole text of the block selected, out of its lists and quotes, then made into the new kind.
    .command(({ tr }) => {
      const now = tr.doc.nodeAt(pos)!;
      tr.setSelection(TextSelection.between(tr.doc.resolve(pos + 1), tr.doc.resolve(pos + now.nodeSize - 1)));
      return true;
    })
    .clearNodes();
  const made = isToggle(kind)
    ? plain.command(({ tr }) => wrapInToggle(tr, tr.selection.from, tr.selection.to, TOGGLE_LEVEL[kind] ?? null))
    : MAKE[kind as keyof typeof MAKE](plain);
  // The caret at the end of the text, not all of it selected: the formatting toolbar would show over it.
  return made
    .command(({ tr }) => {
      tr.setSelection(TextSelection.create(tr.doc, tr.selection.to));
      // The block keeps its color, and links to it keep working.
      const { color, blockId } = node.attrs;
      if (color || blockId) {
        let at = tr.mapping.map(pos, -1);
        let target = tr.doc.nodeAt(at);
        // A list: its first item.
        if (target && ["bulletList", "orderedList", "taskList"].includes(target.type.name) && target.firstChild) {
          at += 1;
          target = target.firstChild;
        }
        if (target && hasAttr(target, "blockId"))
          tr.setNodeMarkup(at, undefined, { ...target.attrs, ...(blockId ? { blockId } : {}), ...(color && hasAttr(target, "color") ? { color } : {}) });
      }
      return true;
    })
    .run();
}

/** A copy of the block that links don't point at, and that nobody has edited yet. */
function withoutIds(node: Node): Node {
  const attrs = { ...node.attrs };
  for (const k of ["blockId", "editedBy", "editedByName", "editedAt"]) if (k in attrs) attrs[k] = null;
  const content: Node[] = [];
  node.content.forEach((c) => content.push(c.isText ? c : withoutIds(c)));
  return node.type.create(attrs, content, node.marks);
}

export function duplicateBlock(editor: Editor, b: Block) {
  const after = b.pos + b.node.nodeSize;
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.insert(after, withoutIds(b.node));
      tr.setSelection(NodeSelection.create(tr.doc, after));
      return true;
    })
    .run();
}

export function deleteBlock(editor: Editor, b: Block) {
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.delete(b.pos, b.pos + b.node.nodeSize);
      return true;
    })
    .run();
}

/** Swaps the block with the one before (-1) or after (1) it, in the same parent. False when there is none. */
export function moveBlock(editor: Editor, b: Block, dir: -1 | 1): boolean {
  const $pos = editor.state.doc.resolve(b.pos);
  const index = $pos.index();
  const parent = $pos.parent;
  const other = dir === -1 ? (index > 0 ? parent.child(index - 1) : null) : index < parent.childCount - 1 ? parent.child(index + 1) : null;
  if (!other) return false;
  return editor
    .chain()
    .focus()
    .command(({ tr }) => {
      if (dir === -1) {
        const start = b.pos - other.nodeSize;
        tr.delete(b.pos, b.pos + b.node.nodeSize).insert(start, b.node);
        tr.setSelection(NodeSelection.create(tr.doc, start));
      } else {
        const end = b.pos + b.node.nodeSize;
        tr.delete(end, end + other.nodeSize).insert(b.pos, other);
        tr.setSelection(NodeSelection.create(tr.doc, b.pos + other.nodeSize));
      }
      return true;
    })
    .run();
}

/**
 * The block the selection is in (or the selected block): the top-level one, the list item in a list, or the block of
 * a tab in a tabs block (it moves among the blocks of its tab).
 */
export function blockAtSelection(editor: Editor): Block | null {
  const sel = editor.state.selection;
  if (sel instanceof NodeSelection) return { node: sel.node, pos: sel.from };
  const $from = sel.$from;
  const top = blockDepth($from);
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name === "listItem" || n.type.name === "taskItem" || d === top) return { node: n, pos: $from.before(d) };
  }
  return null;
}

/** Ctrl+D duplicates the block, Ctrl+Shift+↑/↓ moves it, as in Notion. */
export const BlockShortcuts = Extension.create({
  name: "blockShortcuts",
  addKeyboardShortcuts() {
    const run = (fn: (b: Block) => boolean | void) => () => {
      const b = blockAtSelection(this.editor);
      if (!b) return false;
      return fn(b) !== false;
    };
    return {
      "Mod-d": run((b) => duplicateBlock(this.editor, b)),
      "Mod-Shift-ArrowUp": run((b) => moveBlock(this.editor, b, -1)),
      "Mod-Shift-ArrowDown": run((b) => moveBlock(this.editor, b, 1)),
    };
  },
});
