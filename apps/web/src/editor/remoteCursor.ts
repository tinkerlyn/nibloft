import { Extension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";
import { createAbsolutePositionFromRelativePosition, type RelativePosition } from "yjs";
import { besideTyping } from "./besideTyping";

/** How many blocks of text other than this one hold exactly these words. */
function othersWith(doc: Node, text: string, except: Node) {
  let count = 0;
  doc.descendants((node) => {
    if (node.isTextblock && node !== except && node.textContent === text) count++;
    return !node.isTextblock;
  });
  return count;
}

/**
 * Where a cursor of the document before is now. Yjs says it exactly: right after the character it stood behind, or where
 * that was. Null when it can't: the text the cursor was in went, as when its block is moved, or was written over with
 * another block's while its own went elsewhere. y-tiptap then finds the block again.
 */
function placeAfter(before: Node, was: number, after: Node, now: number | null) {
  if (now === null) return null;
  const $was = before.resolve(was);
  const $now = after.resolve(now);
  if (!$was.parent.isTextblock || !$now.parent.isTextblock) return null;
  const text = $was.parent.textContent;
  // In an empty block Yjs has no character to hold on to, and puts the cursor behind what is written there.
  if (!$was.parent.content.size) return $now.start();
  if ($now.parent.textContent !== text && othersWith(after, text, $now.parent) > othersWith(before, text, $was.parent)) return null;
  return now;
}

/**
 * Keeps the cursor and the selected text where they are while someone else edits the same block.
 *
 * After each change of others, y-tiptap doubts what Yjs says when the block's text or attributes changed, and looks for a
 * block with the old text or the same attributes instead, as if it had been moved. Who edited a block last and when are
 * attributes too (blockAttrs.ts): they tell nearly every block that was edited from the others. So it found the same block,
 * and put the cursor back at the old distance from its start: too early by what was typed before it. Among equal lines it
 * could find another one.
 */
export function keepCursor(transactions: readonly Transaction[], before: EditorState, after: EditorState): Transaction | null {
  if (!(before.selection instanceof TextSelection) || transactions.length !== 1) return null;
  const change = transactions[0].getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
  // Undo puts the cursor where it was at that step.
  if (!change?.isChangeOrigin || change.isUndoRedoOperation || !transactions[0].docChanged) return null;
  const sync = ySyncPluginKey.getState(after);
  // Taken before the change, and there until its Yjs transaction ends.
  const selection = sync?.binding?.beforeTransactionSelection;
  if (!sync || !selection || selection.type !== "text") return null;
  const place = (was: number, at: RelativePosition) => {
    const gone = createAbsolutePositionFromRelativePosition(at, sync.doc)?.type._item?.deleted;
    return placeAfter(before.doc, was, after.doc, gone ? null : relativePositionToAbsolutePosition(sync.doc, sync.type, at, sync.binding.mapping));
  };
  const anchor = place(before.selection.anchor, selection.anchor);
  const head = place(before.selection.head, selection.head);
  if (anchor === null || head === null || (anchor === after.selection.anchor && head === after.selection.head)) return null;
  const { doc, tr } = after;
  // It belongs to the change of others: no step of its own in the history, and nothing to send.
  return tr.setSelection(TextSelection.between(doc.resolve(anchor), doc.resolve(head))).setMeta(ySyncPluginKey, { isChangeOrigin: true });
}

export const RemoteCursor = Extension.create({
  name: "remoteCursor",
  // Before anything else adds to the change of others.
  priority: 10000,
  addProseMirrorPlugins: () => [new Plugin({ key: new PluginKey("remoteCursor"), appendTransaction: keepCursor }), besideTyping()],
});
