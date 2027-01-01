import { Extension, getTextBetween, getTextSerializersFromSchema, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import type { QueryClient } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { anchorRange, selectionAnchor } from "../comments/highlights";
import { toast } from "../components/Toasts";
import { findEditor } from "../lib/editors";
import { linkBack, linkWords, markdownLink } from "../lib/itemFrom";
import { openNewItem } from "../lib/newItem";
import type { PaneId } from "../lib/panes";
import { NOT_AN_EDIT } from "./blockAttrs";
import { othersIn, undoOf, type Awareness } from "./keyLinks";

/** A selection of one line up to this long is offered as the title of the item; anything longer as its description. */
export const TITLE_MAX = 200;

/** HIDDEN_PAGE of the comment format, written here so that the format stays out of what the app is loaded with. */
const HIDDEN = "🔒";

/** The selected text: as it reads, and as the description of an item, with its links to pages. */
function passage(editor: Editor, doc: PMNode, range: { from: number; to: number }, words: (id: string) => string | undefined) {
  const read = (markdown: boolean) =>
    getTextBetween(doc, range, {
      blockSeparator: "\n\n",
      textSerializers: {
        ...getTextSerializersFromSchema(editor.schema),
        pageLink: ({ node }) => {
          const id = node.attrs.pageId as string | null;
          if (!id) return (node.attrs.title as string | null) ?? "";
          const known = words(id);
          return known === undefined ? HIDDEN : markdown ? markdownLink(id, known) : known;
        },
      },
    })
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const plain = read(false);
  return plain.length <= TITLE_MAX && !plain.includes("\n") ? { title: plain } : { text: read(true) };
}

/**
 * Puts a link to the item right after the passage, which stays as it is: at the end of its line where somebody else is in
 * that paragraph, since a link in the middle would have what they type written anew (keyLinks.ts). False: the passage is
 * gone, or the text can't be written.
 */
export function placeItemLink(editor: Editor, anchor: { start: string; end: string }, itemId: string, awareness?: Awareness | null): boolean {
  const range = anchorRange(editor.state, anchor);
  if (!range || editor.isDestroyed || !editor.isEditable) return false;
  const { state } = editor;
  const { doc, schema } = state;
  let $at = doc.resolve(range.to);
  // A selection that ends where a line begins (a triple click) ends with the line before.
  if (!$at.parent.isTextblock || $at.parentOffset === 0) {
    const before = Selection.findFrom($at.parent.isTextblock ? doc.resolve($at.before()) : $at, -1, true);
    if (before) $at = before.$from;
  }
  if (!$at.parent.isTextblock) return false;
  const link = schema.nodes.pageLink!.create({ pageId: itemId });
  const tr = state.tr;
  if (!$at.parent.canReplaceWith($at.index(), $at.index(), link.type)) {
    // A block of code holds no links: the link gets a line of its own below it.
    const line = schema.nodes.paragraph!.create(null, link);
    const container = $at.node(-1);
    if (!container.canReplaceWith($at.indexAfter(-1), $at.indexAfter(-1), line.type)) return false;
    tr.insert($at.after(), line);
  } else {
    const text = $at.parent.textBetween(0, $at.parent.content.size, undefined, "\ufffc");
    let offset = $at.parentOffset;
    if (othersIn(state, awareness, $at.start(), $at.end())) offset = text.length;
    // Not in the middle of a word.
    else while (/[\p{L}\p{N}]/u.test(text[offset - 1] ?? "") && /[\p{L}\p{N}]/u.test(text[offset] ?? "")) offset++;
    const space = (needed: boolean) => (needed ? [schema.text(" ")] : []);
    tr.insert(
      $at.start() + offset,
      Fragment.from([...space(offset > 0 && !/\s/.test(text[offset - 1]!)), link, ...space(/[\p{L}\p{N}]/u.test(text[offset] ?? ""))]),
    );
  }
  // A step of its own: undo takes the link away and leaves what was typed before it.
  const undo = undoOf(editor);
  undo?.stopCapturing();
  editor.view.dispatch(tr.setMeta("preventAutolink", true).setMeta(NOT_AN_EDIT, true));
  undo?.stopCapturing();
  return true;
}

export interface ItemSource {
  pageId: string;
  workspaceId: string;
  pane: PaneId | null;
  qc: QueryClient;
  awareness?: Awareness | null;
}

/** "Create item from this" on the selected text. False: there is no text selected in a page that can be written. */
export function itemFromSelection(editor: Editor, { pageId, workspaceId, pane, qc, awareness }: ItemSource): boolean {
  const { doc, selection } = editor.state;
  const { from, to } = selection;
  const found = selectionAnchor(editor);
  if (!editor.isEditable || !found || !doc.textBetween(from, to, " ").trim()) return false;
  const ids = new Set<string>();
  doc.nodesBetween(from, to, (node) => {
    if (node.type.name === "pageLink" && node.attrs.pageId) ids.add(node.attrs.pageId as string);
  });
  void linkWords(`/pages/${pageId}/links`, [...ids]).then((words) =>
    openNewItem({
      ...passage(editor, doc, { from, to }, words),
      workspaceId,
      onCreated: (item) => {
        void linkBack(qc, item.id, pageId);
        // Asked for again: the editor may have been made anew, and the page locked, while the window was open.
        const now = findEditor(pageId, pane);
        if (!now || !placeItemLink(now, found.anchor, item.id, awareness)) toast({ text: t("newItem.notLinkedText") });
      },
    }),
  );
  return true;
}

/** Ctrl+Shift+Enter with text selected (Cmd on a Mac): the item is made from it. Without, the window opens as it does anywhere. */
export const ItemFromSelection = Extension.create<{ create: () => boolean }>({
  name: "itemFromSelection",
  addOptions() {
    return { create: () => false };
  },
  addKeyboardShortcuts() {
    return { "Mod-Shift-Enter": () => this.options.create() };
  },
});
