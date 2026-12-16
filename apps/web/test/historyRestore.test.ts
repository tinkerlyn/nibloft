import { afterEach, expect, it, vi } from "vitest";
import type { ProseMirrorNode as Node } from "@nibloft/shared";
import { undo, yUndoPlugin } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { historyDiff } from "../src/components/HistoryDialog";
import { restoreBlock } from "../src/editor/historyRestore";
import { registerEditor } from "../src/lib/editors";
import { clone, schema, serialized, tiptapEditor, webDoc, webPeer } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const page = { id: "p", role: "editor", kind: "page", pageType: null, locked: false } as const;
const doc = (...content: Node[]): Node => ({ type: "doc", content });
const p = (text: string, attrs?: Node["attrs"]): Node => ({ type: "paragraph", attrs, content: text ? [{ type: "text", text }] : [] });
const list = (...content: Node[]): Node => ({ type: "bulletList", content });
const item = (...content: Node[]): Node => ({ type: "listItem", content });
const removed = (before: Node, after: Node) => historyDiff(before, after).find((l) => l.kind === "removed")!;
const approve = () => true;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function open(content: Node) {
  const ydoc = serialized(schema.nodeFromJSON(content), 101);
  const view = webPeer(ydoc, [yUndoPlugin()]);
  const editor = Object.assign(tiptapEditor(view), { isEditable: true, isDestroyed: false, on: vi.fn(), off: vi.fn() });
  const provider: Parameters<typeof registerEditor>[3] = { isAuthenticated: true, isSynced: true, authorizedScope: "read-write" };
  cleanup.push(
    registerEditor(editor, page.id, "main", provider),
    () => view.destroy(),
    () => ydoc.destroy(),
  );
  return { ydoc, view, editor, provider };
}

it("restores a deleted formatted paragraph beside its surviving neighbour as one isolated Yjs undo step", () => {
  const old = p("lost", { blockId: "old", editedBy: "past" });
  old.content![0]!.marks = [{ type: "bold" }];
  const line = removed(doc(p("first"), old, p("last")), doc(p("first"), p("last")));
  const { ydoc, view } = open(doc(p("first"), p("last")));
  view.dispatch(view.state.tr.insertText("!", 12));
  const live = webDoc(ydoc);
  const confirm = vi.fn(approve);
  expect(restoreBlock(page, "main", line, confirm)).toMatchObject({ pos: 7 });
  expect(confirm).toHaveBeenCalledWith("Insert “lost” after “first” on the current page?");
  const copy = webDoc(ydoc).child(1);
  expect(copy.attrs).toMatchObject({ blockId: null, editedBy: null });
  expect(copy.firstChild!.marks[0]!.type.name).toBe("bold");
  expect(restoreBlock(page, "main", line, approve)).toBe("stale");
  const restored = webDoc(ydoc);
  view.dispatch(view.state.tr.insertText("?", 1));
  undo(view.state);
  expect(webDoc(ydoc).eq(restored)).toBe(true);
  undo(view.state);
  expect(webDoc(ydoc).eq(live)).toBe(true);
});

it("reverts the identified block after a peer inserts above it, preserves its anchor and can undo without losing the peer edit", () => {
  const a = p("old", { blockId: "id" });
  const b = p("new", { blockId: "id" });
  const change = removed(doc(a), doc(b));
  const { ydoc, view } = open(doc(b));
  const other = clone(ydoc, 102);
  const peer = webPeer(other);
  peer.dispatch(peer.state.tr.insert(0, schema.nodeFromJSON(p("theirs"))));
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
  peer.destroy();
  other.destroy();
  const confirm = vi.fn(approve);
  expect(restoreBlock(page, "main", change, confirm)).toMatchObject({ pos: 8 });
  expect(confirm).toHaveBeenCalledWith("Replace the block “new” on the current page with “old” from history?");
  expect(webDoc(ydoc).eq(schema.nodeFromJSON(doc(p("theirs"), a)))).toBe(true);
  undo(view.state);
  expect(webDoc(ydoc).eq(schema.nodeFromJSON(doc(p("theirs"), b)))).toBe(true);
});

it("refuses conflicting anchors, including when one duplicate has changed", () => {
  const b = p("new", { blockId: "same" });
  const { view } = open(doc(b, p("another", { blockId: "same" })));
  const change = removed(doc(p("old", { blockId: "same" })), doc(b));
  expect(restoreBlock(page, "main", change, approve)).toBe("stale");
  expect(view.state.doc.textContent).toBe("newanother");
});

it("reverts a single task without reviving an old child anchor or affecting the next task", () => {
  const tasks = (text: string, id: string, checked: boolean) =>
    doc(
      {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { blockId: "item", checked }, content: [p(text, { blockId: id })] },
          { type: "taskItem", content: [p("keep")] },
        ],
      },
      p(""),
    );
  const after = tasks("now", "live", true);
  const { ydoc } = open(after);
  const change = removed(tasks("then", "past", false), after);
  expect(restoreBlock(page, "main", change, approve)).toMatchObject({ pos: 1 });
  expect(webDoc(ydoc).eq(schema.nodeFromJSON(tasks("then", "live", false)))).toBe(true);
});

it("restores only a single flat list item and drops old paragraph anchors", () => {
  const other = item(p("kept"));
  const after = doc(list(other), p(""));
  const { ydoc, view } = open(after);
  const line = removed(doc(list(item(p("lost", { blockId: "past" })), other)), after);
  const prompt = vi.fn(approve);
  expect(restoreBlock(page, "main", line, prompt)).toMatchObject({ pos: 1 });
  expect(prompt).toHaveBeenCalledWith("Insert “• lost” before “kept” on the current page?");
  expect(webDoc(ydoc).eq(schema.nodeFromJSON(doc(list(item(p("lost")), other), p(""))))).toBe(true);
  undo(view.state);
  expect(webDoc(ydoc).eq(schema.nodeFromJSON(after))).toBe(true);
});

it("offers the end of the page before its empty last line when no neighbour survives, and respects cancellation", () => {
  const { view } = open(doc(p("live"), p("")));
  const line = removed(doc(p("lost")), doc());
  const prompt = vi.fn(() => false);
  expect(restoreBlock(page, "main", line, prompt)).toBe("cancelled");
  expect(prompt).toHaveBeenCalledWith("Insert “lost” at the end of the current page?");
  expect(view.state.doc.textContent).toBe("live");
  expect(restoreBlock(page, "main", line, approve)).toMatchObject({ pos: 6 });
  expect(view.state.doc.child(2).textContent).toBe("");
});

it.each([doc(p("updated")), doc(p("")), doc(p("new"), p("new")), doc(p("unrelated"), p("new")), doc(p("new", { color: "red" }))])(
  "refuses stale, missing, ambiguous or moved unanchored targets (%#)",
  (live) => {
    const { view } = open(live);
    const before = view.state.doc;
    const prompt = vi.fn(approve);
    expect(restoreBlock(page, "main", removed(doc(p("old")), doc(p("new"))), prompt)).toBe("stale");
    expect(prompt).not.toHaveBeenCalled();
    expect(view.state.doc).toBe(before);
  },
);

it("checks again after confirmation and never falls back to another pane or read-only session", () => {
  const { view, editor, provider } = open(doc(p("new")));
  const line = removed(doc(p("old")), doc(p("new")));
  expect(restoreBlock(page, "side", line, approve)).toBe("unavailable");
  for (const role of ["viewer", "commenter"] as const) expect(restoreBlock({ ...page, role }, "main", line, approve)).toBe("unavailable");
  expect(restoreBlock({ ...page, locked: true }, "main", line, approve)).toBe("unavailable");
  expect(restoreBlock({ ...page, pageType: "notebook" }, "main", line, approve)).toBe("unavailable");
  for (const denial of [{ isSynced: false }, { isAuthenticated: false }, { authorizedScope: "readonly" }]) {
    const initial = { ...provider };
    Object.assign(provider, denial);
    expect(restoreBlock(page, "main", line, approve)).toBe("unavailable");
    Object.assign(provider, initial);
  }
  expect(
    restoreBlock(page, "main", line, () => {
      editor.isEditable = false;
      return true;
    }),
  ).toBe("unavailable");
  editor.isEditable = true;
  expect(
    restoreBlock(page, "main", line, () => {
      view.dispatch(view.state.tr.insertText("!", 4));
      return true;
    }),
  ).toBe("stale");
  expect(view.state.doc.textContent).toBe("new!");
});

it("leaves nested content, references and unknown blocks display-only and avoids pairing unrelated changes", () => {
  const link = p("link");
  link.content![0]!.marks = [{ type: "link", attrs: { href: "/page/private" } }];
  const complex = doc(
    link,
    list(item(p("one"), p("two"))),
    { type: "syncedBlock" },
    { type: "taskList", content: [{ type: "taskItem", attrs: { repeat: "daily" }, content: [p("every day")] }] },
    { type: "paragraph", content: [...p("text").content!, { type: "pageMention" }] },
  );
  expect(historyDiff(complex, doc()).every((l) => !l.block)).toBe(true);
  expect(historyDiff(doc(p("a"), p("b")), doc(p("c"), p("d"))).every((l) => !l.replaces)).toBe(true);
});
