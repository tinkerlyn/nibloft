import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import { canEditPageTitle, hasDocumentBody, t, type PageDetail, type ProseMirrorNode as Node } from "@nibloft/shared";
import { liveEditor } from "../lib/editors";
import type { PaneId } from "../lib/panes";

// Adapted from Boris Tronquoy's Nootion block restore (see NOTICE.md).
const lists = ["bulletList", "orderedList", "taskList"];
const marks = ["bold", "italic", "strike", "underline", "code", "textColor", "highlight"];

interface Block {
  node: Node;
  parent: Node;
  index: number;
  listIndex?: number;
}

interface HistoryLine {
  text: string;
  block?: Block;
}

export type DiffLine = HistoryLine & { kind: "same" | "added" | "removed"; replaces?: HistoryLine };

/** Only offer whole, self-contained text blocks. Never revive a reference, reminder, repeating task or hidden subtree. */
function supported({ node, parent }: Block): boolean {
  const item = lists.includes(parent.type);
  if (item) {
    if (node.type !== (parent.type === "taskList" ? "taskItem" : "listItem") || node.attrs?.repeat || node.attrs?.repeatAt) return false;
    if (node.content?.length !== 1 || node.content[0]?.type !== "paragraph") return false;
  } else if (parent.type !== "doc" || !["paragraph", "heading", "codeBlock"].includes(node.type)) return false;
  const line = item ? node.content![0]! : node;
  return (
    !!line.content?.some((c) => c.text?.trim()) &&
    line.content.every((c) => (c.type === "text" || c.type === "hardBreak") && !c.content?.length && !c.marks?.some((m) => !marks.includes(m.type)))
  );
}

/** Retain the existing line diff for complex blocks, but attach the exact snapshot node to eligible lines. */
export function historyLines(doc: Node | undefined, textLines: (n: Node) => string[]): HistoryLine[] {
  const lines: HistoryLine[] = [];
  function add(parent: Node, node: Node, index: number, listIndex?: number) {
    const block = { parent, node, index, listIndex };
    const texts = textLines(node);
    if (texts.length === 1 && supported(block)) lines.push({ text: texts[0]!, block });
    else for (const text of texts) lines.push({ text });
  }
  doc?.content?.forEach((node, i) => {
    if (lists.includes(node.type) && node.content?.length) node.content.forEach((item, k) => add(node, item, k, i));
    else add(doc, node, i);
  });
  return lines;
}

/** Pair only unambiguous one-for-one changes. A stretch of deletions and additions isn't evidence of identity. */
export function pairChanges(lines: DiffLine[]) {
  let start = 0;
  for (let end = 0; end <= lines.length; end++) {
    if (end < lines.length && lines[end]!.kind !== "same") continue;
    if (end - start === 2) {
      const a = lines[start]!;
      const b = lines[start + 1]!;
      const [old, next] = a.kind === "removed" ? [a, b] : [b, a];
      const from = old.block;
      const to = next.block;
      if (
        old.kind === "removed" &&
        next.kind === "added" &&
        from &&
        to &&
        from.node.type === to.node.type &&
        from.parent.type === to.parent.type &&
        (!from.node.attrs?.blockId || from.node.attrs.blockId === to.node.attrs?.blockId) &&
        (!from.parent.attrs?.blockId || from.parent.attrs.blockId === to.parent.attrs?.blockId)
      ) {
        old.replaces = next;
      }
    }
    start = end + 1;
  }
  return lines;
}

/** Match a whole node including marks, attributes, edit metadata and anchors. Offsets alone can't identify live text. */
function uniqueMatch(doc: PMNode, block: Block, replacing = false) {
  const expected = doc.type.schema.nodeFromJSON(block.node);
  // A repeated anchor or two indistinguishable labels make the confirmation ambiguous.
  const candidate = (n: PMNode) =>
    expected.attrs.blockId ? n.attrs.blockId === expected.attrs.blockId : n.type === expected.type && n.textContent === expected.textContent;
  const hits: { node: PMNode; pos: number; samePath: boolean }[] = [];
  doc.forEach((top, pos, i) => {
    if (block.parent.type === "doc") {
      if (candidate(top)) hits.push({ node: top, pos, samePath: i === block.index });
    } else if (top.type.name === block.parent.type && (!block.parent.attrs?.blockId || top.attrs.blockId === block.parent.attrs.blockId)) {
      top.forEach((item, offset, j) => {
        if (candidate(item)) hits.push({ node: item, pos: pos + 1 + offset, samePath: i === block.listIndex && j === block.index });
      });
    }
  });
  // Most blocks have no anchor. Never follow their wording to a different position for a destructive edit.
  const hit = hits.length === 1 ? hits[0] : undefined;
  if (!hit || !hit.node.eq(expected) || (replacing && !expected.attrs.blockId && !hit.samePath)) return;
  return hit;
}

/** New copies get no historical anchors or authors. In-place restores keep the live anchors, including the item's paragraph. */
function restored(node: PMNode, target?: PMNode): PMNode {
  const attrs = { ...node.attrs, blockId: target?.attrs.blockId ?? null, editedBy: null, editedByName: null, editedAt: null };
  return node.type.createChecked(attrs, node.isTextblock ? node.content : restored(node.firstChild!, target?.firstChild ?? undefined));
}

function plan(doc: PMNode, line: DiffLine) {
  const block = line.block;
  if (line.kind !== "removed" || !block || !supported(block)) return;
  const source = doc.type.schema.nodeFromJSON(block.node);
  source.check();
  const text = line.text;
  if (line.replaces) {
    const expected = line.replaces.block;
    if (!expected || !supported(expected) || expected.node.type !== block.node.type || expected.parent.type !== block.parent.type) return;
    const target = uniqueMatch(doc, expected, true);
    if (!target) return;
    return {
      pos: target.pos,
      size: target.node.nodeSize,
      node: restored(source, target.node),
      prompt: t("history.confirmReplaceBlock", { text, current: line.replaces.text }),
    };
  }

  const copy = restored(source);
  // A move or a second click shouldn't accidentally create another copy.
  let present = false;
  doc.descendants((node) => {
    if ((source.attrs.blockId && node.attrs.blockId === source.attrs.blockId) || (node.type === source.type && node.textContent === source.textContent))
      present = true;
  });
  if (present) return;

  // Prefer an unchanged adjacent sibling. An item without a surviving neighbour gets its own one-item list.
  for (const delta of [-1, 1]) {
    const index = block.index + delta;
    const node = block.parent.content?.[index];
    if (!node || !supported({ ...block, node, index })) continue;
    const near = uniqueMatch(doc, { ...block, node, index });
    if (!near) continue;
    const neighbor = near.node.textContent;
    return {
      pos: near.pos + (delta === -1 ? near.node.nodeSize : 0),
      size: 0,
      node: copy,
      prompt: delta === -1 ? t("history.confirmBlockAfter", { text, neighbor }) : t("history.confirmBlockBefore", { text, neighbor }),
    };
  }
  const last = doc.lastChild;
  const pos = doc.content.size - (last?.type.name === "paragraph" && !last.content.size ? last.nodeSize : 0);
  const node = block.parent.type === "doc" ? copy : doc.type.schema.nodes[block.parent.type]!.createChecked(null, copy);
  return { pos, size: 0, node, prompt: t("history.confirmBlockEnd", { text }) };
}

type Page = Pick<PageDetail, "id" | "kind" | "pageType" | "role" | "locked">;

/** One normal collaborative edit, isolated from typing on either side in the Yjs undo stack. */
export function restoreBlock(
  page: Page,
  pane: PaneId | null,
  line: DiffLine,
  approve: (prompt: string) => boolean,
): { editor: Editor; pos: number } | "cancelled" | "unavailable" | "stale" {
  const current = () => (hasDocumentBody(page) && canEditPageTitle(page) ? liveEditor(page.id, pane) : null);
  const editor = current();
  if (!editor) return "unavailable";
  const { state } = editor;
  const sync = ySyncPluginKey.getState(state);
  const undo = yUndoPluginKey.getState(state)?.undoManager;
  if (!undo || !sync || sync.binding.invalidContentError || sync.snapshot || sync.prevSnapshot) return "unavailable";
  let edit;
  try {
    edit = plan(state.doc, line);
  } catch {
    // Older versions can contain nodes or marks the current schema doesn't understand.
    return "stale";
  }
  if (!edit) return "stale";
  if (!approve(edit.prompt)) return "cancelled";
  if (current() !== editor) return "unavailable";
  if (editor.state.doc !== state.doc) return "stale";
  const tr = editor.state.tr.replaceWith(edit.pos, edit.pos + edit.size, edit.node).setMeta("preventAutolink", true);
  tr.setSelection(TextSelection.near(tr.doc.resolve(edit.pos + 1)));
  undo.stopCapturing();
  try {
    editor.view.dispatch(tr);
  } finally {
    undo.stopCapturing();
  }
  if (editor.state.doc === state.doc) return "unavailable";
  return { editor, pos: edit.pos };
}
