import type { NodeType, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { textblocksIn } from "./textAlign";

/** What the selection's lines can be made into from the formatting toolbar: plain text or a heading. */
export const TEXT_KINDS = ["paragraph", "h1", "h2", "h3"] as const;
export type TextKind = (typeof TEXT_KINDS)[number];

const kindOf = (name: string, level: unknown): TextKind | null =>
  name === "paragraph" ? "paragraph" : name === "heading" && [1, 2, 3].includes(level as number) ? (`h${level}` as TextKind) : null;

/**
 * The kind of the selection's lines: the same for all of them, "mixed" when they differ, null when one of them is
 * neither text nor a heading (a code block, a toggle's title…), which the toolbar doesn't change.
 */
export function selectionTextKind(state: EditorState): TextKind | "mixed" | null {
  const blocks = textblocksIn(state.doc, state.selection);
  if (!blocks.length) return null;
  const kinds = blocks.map((b) => kindOf(b.node.type.name, b.node.attrs.level));
  if (kinds.some((k) => k === null)) return null;
  return kinds.every((k) => k === kinds[0]) ? kinds[0] : "mixed";
}

function target(schema: Schema, kind: TextKind): { type: NodeType; level: number | null } {
  return kind === "paragraph" ? { type: schema.nodes.paragraph, level: null } : { type: schema.nodes.heading, level: Number(kind[1]) };
}

/**
 * Turns each line of the selection into the kind where it stands, keeping its color, alignment and the links to it.
 * Lines that can't change in place (the first line of a list item) are left: false when none could.
 */
export function setKindInPlace(tr: Transaction, kind: TextKind): boolean {
  const { type, level } = target(tr.doc.type.schema, kind);
  let changed = false;
  for (const { node, pos } of textblocksIn(tr.doc, tr.selection)) {
    if (!kindOf(node.type.name, node.attrs.level)) continue;
    const $pos = tr.doc.resolve(pos);
    if (!$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)) continue;
    changed = true;
    if (node.type === type && (level === null || node.attrs.level === level)) continue;
    // Only the attributes the new kind has (a paragraph has no level).
    const attrs: Record<string, unknown> = {};
    for (const name of Object.keys(type.spec.attrs ?? {})) if (name in node.attrs) attrs[name] = node.attrs[name];
    if (level !== null) attrs.level = level;
    tr.setNodeMarkup(pos, type, attrs);
  }
  return changed;
}

/** Turns the selection's lines into plain text or a heading. A line of a list leaves its list to become a heading. */
export function setTextKind(editor: Editor, kind: TextKind): boolean {
  if (
    editor
      .chain()
      .focus()
      .command(({ tr }) => setKindInPlace(tr, kind))
      .run()
  )
    return true;
  const { type, level } = target(editor.schema, kind);
  return editor
    .chain()
    .focus()
    .setNode(type, level === null ? {} : { level })
    .run();
}
