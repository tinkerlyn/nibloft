import { Extension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

export const ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export type Alignment = (typeof ALIGNMENTS)[number];

/** Blocks whose lines can be aligned: paragraphs (in table cells too) and headings. */
const ALIGNED = ["paragraph", "heading"];

const isAlignment = (a: unknown): a is Alignment => typeof a === "string" && (ALIGNMENTS as readonly string[]).includes(a);

/** What a block's attribute holds: nothing for "left", the default. */
const stored = (a: unknown): Exclude<Alignment, "left"> | null => (isAlignment(a) && a !== "left" ? a : null);

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    textAlign: {
      /** Aligns the paragraphs and headings of the selection ("left" puts them back as they were). */
      setTextAlign: (align: Alignment) => ReturnType;
    };
  }
}

/** The blocks of text of the selection (of each cell, when cells are selected), with where they start. */
export function textblocksIn(doc: Node, selection: EditorState["selection"]): { node: Node; pos: number }[] {
  const found: { node: Node; pos: number }[] = [];
  const seen = new Set<number>();
  for (const { $from, $to } of selection.ranges) {
    doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (!node.isTextblock) return true;
      if (!seen.has(pos)) {
        seen.add(pos);
        found.push({ node, pos });
      }
      return false;
    });
  }
  return found;
}

/** The blocks of text of the selection that can be aligned. */
export const alignedBlocks = (doc: Node, selection: EditorState["selection"]) => textblocksIn(doc, selection).filter((b) => ALIGNED.includes(b.node.type.name));

/** Aligns the blocks of the selection; false when it holds none that can be. */
export function setAlignment(tr: Transaction, align: Alignment): boolean {
  const blocks = alignedBlocks(tr.doc, tr.selection);
  const value = stored(align);
  for (const { node, pos } of blocks) if (node.attrs.textAlign !== value) tr.setNodeMarkup(pos, undefined, { ...node.attrs, textAlign: value });
  return blocks.length > 0;
}

/** How the selection's blocks are aligned: null when they differ, or when none of them can be. */
export function selectionAlignment(state: EditorState): Alignment | null {
  const blocks = alignedBlocks(state.doc, state.selection);
  if (!blocks.length) return null;
  const first = stored(blocks[0].node.attrs.textAlign) ?? "left";
  return blocks.every((b) => (stored(b.node.attrs.textAlign) ?? "left") === first) ? first : null;
}

/**
 * The alignment of paragraphs and headings: left (the default, not stored), centered, right or justified. Shown as
 * `style="text-align: …"`, which is also what's read from pasted text. A new line made by Enter keeps it.
 */
export const TextAlign = Extension.create({
  name: "textAlign",
  addGlobalAttributes() {
    return [
      {
        types: ALIGNED,
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (el) => stored(el.style.textAlign),
            renderHTML: (attrs) => {
              const a = stored(attrs.textAlign);
              return a ? { style: `text-align: ${a}` } : {};
            },
          },
        },
      },
    ];
  },
  addCommands() {
    return {
      setTextAlign:
        (align) =>
        ({ tr, dispatch }) =>
          dispatch ? setAlignment(tr, align) : alignedBlocks(tr.doc, tr.selection).length > 0,
    };
  },
  addKeyboardShortcuts() {
    return {
      "Mod-Shift-l": () => this.editor.commands.setTextAlign("left"),
      "Mod-Shift-e": () => this.editor.commands.setTextAlign("center"),
      "Mod-Shift-r": () => this.editor.commands.setTextAlign("right"),
      "Mod-Shift-j": () => this.editor.commands.setTextAlign("justify"),
    };
  },
});
