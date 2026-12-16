import type { HocuspocusProvider } from "@hocuspocus/provider";
import type { Editor, JSONContent } from "@tiptap/core";
import type { PaneId } from "./panes";

/**
 * The page editors open now, by page and pane, so that another part of the app can write into one (the PDF reader's
 * "Quote to page" into the page open beside it). Each one remembers where its cursor last was, since it has lost the
 * focus by the time something is inserted.
 */
interface OpenEditor {
  editor: Editor;
  provider: Pick<HocuspocusProvider, "isSynced" | "isAuthenticated" | "authorizedScope">;
  pageId: string;
  pane: PaneId | null;
  /** The cursor's last place while the editor had the focus (null: never placed). */
  lastPos: number | null;
}

const open = new Set<OpenEditor>();

export function registerEditor(editor: Editor, pageId: string, pane: PaneId | null, provider: OpenEditor["provider"]): () => void {
  const entry: OpenEditor = { editor, pageId, pane, provider, lastPos: null };
  open.add(entry);
  const remember = () => {
    if (editor.isFocused) entry.lastPos = editor.state.selection.to;
  };
  // Positions move as others type: mapped through each change.
  const follow = ({ transaction }: { transaction: { mapping: { map: (pos: number) => number }; docChanged: boolean } }) => {
    if (entry.lastPos !== null && transaction.docChanged) entry.lastPos = transaction.mapping.map(entry.lastPos);
  };
  editor.on("selectionUpdate", remember);
  editor.on("focus", remember);
  editor.on("transaction", follow);
  return () => {
    open.delete(entry);
    editor.off("selectionUpdate", remember);
    editor.off("focus", remember);
    editor.off("transaction", follow);
  };
}

/** History must edit the live document in this pane, even if a different pane has the same page open. */
export function liveEditor(pageId: string, pane: PaneId | null): Editor | null {
  for (const entry of open) {
    if (entry.pageId !== pageId || entry.pane !== pane) continue;
    const { editor, provider } = entry;
    if (!editor.isDestroyed && editor.isEditable && provider.isSynced && provider.isAuthenticated && provider.authorizedScope === "read-write") return editor;
  }
  return null;
}

/** The editor of a page, in a pane (the one given first, then any). Null when the page isn't open or can't be edited. */
export function findEditor(pageId: string, pane?: PaneId | null): Editor | null {
  const all = [...open].filter((e) => e.pageId === pageId && !e.editor.isDestroyed && e.editor.isEditable);
  return (all.find((e) => e.pane === pane) ?? all[0])?.editor ?? null;
}

/**
 * Puts blocks into an open page: after the block where its cursor last was, or at the end. The selection stays, so
 * that someone typing there isn't disturbed.
 */
export function insertBlocks(editor: Editor, blocks: JSONContent[]): boolean {
  const entry = [...open].find((e) => e.editor === editor);
  const { doc } = editor.state;
  let at = doc.content.size;
  const last = entry?.lastPos;
  if (last !== null && last !== undefined && last <= doc.content.size) {
    const $pos = doc.resolve(last);
    // Between blocks (after a quote just put there): right there.
    if ($pos.depth === 0) at = last;
    // After the innermost block of text the cursor was in (a paragraph inside a toggle stays inside it).
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).isTextblock) {
        at = $pos.after(d);
        break;
      }
    }
  }
  // An empty last line stays last, to type after the quote.
  const lastChild = doc.lastChild;
  if (at === doc.content.size && lastChild?.type.name === "paragraph" && lastChild.content.size === 0) at = doc.content.size - lastChild.nodeSize;
  const size = doc.content.size;
  const ok = editor.chain().insertContentAt(at, blocks, { updateSelection: false }).run();
  // The next quote goes after this one.
  if (ok && entry) entry.lastPos = at + editor.state.doc.content.size - size;
  return ok;
}
