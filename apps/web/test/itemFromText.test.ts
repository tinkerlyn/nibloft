import { TextSelection } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, undo, ySyncPluginKey, yUndoPlugin } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { QueryClient } from "@tanstack/react-query";
import type { CommentInfo, ProseMirrorNode as Node } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commentDescription, itemFromComment } from "../src/comments/itemFromComment";
import { itemFromSelection, TITLE_MAX } from "../src/editor/itemFromSelection";
import type { Awareness } from "../src/editor/keyLinks";
import type { NewItemRequest } from "../src/lib/newItem";
import { schema, serialized, tiptapEditor, webPeer } from "./documentModelHarness";

/*
 * "Create item from this": what the window starts with, and the link that is left at the place. Which of these links the
 * server stores by id alone is in apps/server/test/item-links.test.ts.
 */
const world = vi.hoisted(() => ({
  asked: [] as NewItemRequest[],
  calls: [] as { path: string; method?: string; body?: unknown }[],
  toasts: [] as string[],
  editor: null as unknown,
  /** The key or title of the pages that this person can read. */
  pages: {} as Record<string, { title: string; key?: string }>,
  refuses: [] as string[],
}));

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
vi.mock("../src/lib/newItem", () => ({ openNewItem: (request: NewItemRequest) => void world.asked.push(request) }));
vi.mock("../src/lib/editors", () => ({ findEditor: () => world.editor }));
vi.mock("../src/lib/queries", () => ({ keys: { page: (id: string) => ["page", id] } }));
vi.mock("../src/components/Toasts", () => ({ toast: ({ text }: { text: string }) => void world.toasts.push(text), toastError: () => {} }));
vi.mock("../src/lib/api", () => ({
  api: async (path: string, { method, body }: { method?: string; body?: unknown } = {}) => {
    world.calls.push({ path, method, body });
    if (world.refuses.some((refused) => path.endsWith(refused))) throw new Error("refused");
    if (method) return { link: { id: "source" }, thread: { id: "t" } };
    const ids = new URLSearchParams(path.split("?")[1]).get("ids")!.split(",");
    const pages = ids.flatMap((id) => (world.pages[id] ? [{ id, title: world.pages[id]!.title }] : []));
    return { pages, unavailable: [], items: Object.fromEntries(ids.flatMap((id) => (world.pages[id]?.key ? [[id, { key: world.pages[id]!.key }]] : []))) };
  },
}));

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ITEM = "00000000-0000-4000-8000-00000000000c";

const p = (...content: Node[]): Node => ({ type: "paragraph", content });
const text = (text: string): Node => ({ type: "text", text });
const link = (pageId: string): Node => ({ type: "pageLink", attrs: { pageId } });
const settled = () => new Promise((resolve) => setTimeout(resolve));
const cleanup: (() => void)[] = [];
beforeEach(() => {
  Object.assign(world, { asked: [], calls: [], toasts: [], editor: null, pages: { [A]: { title: "Fix login", key: "WEB-3" } }, refuses: [] });
});
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function open(...content: Node[]) {
  const ydoc = serialized(schema.nodeFromJSON({ type: "doc", content }), 101);
  const view = webPeer(ydoc, [yUndoPlugin()]);
  const editor = Object.assign(tiptapEditor(view), { isEditable: true, isDestroyed: false }) as Editor;
  world.editor = editor;
  cleanup.push(
    () => ydoc.destroy(),
    () => view.destroy(),
  );
  /** Where these words begin. */
  const at = (words: string) => {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      const index = node.isText ? node.text!.indexOf(words) : -1;
      if (found < 0 && index >= 0) found = pos + index;
    });
    return found;
  };
  const select = (from: number, to: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  return {
    view,
    editor,
    at,
    select,
    pick: (words: string) => select(at(words), at(words) + words.length),
    /** The text, a link as [id], a new block after "|". */
    shown: () => view.state.doc.textBetween(0, view.state.doc.content.size, "|", (leaf) => `[${leaf.attrs.pageId}]`),
    /** Somebody else's cursor at this place. */
    cursor: (pos: number): Awareness => {
      const ys = ySyncPluginKey.getState(view.state) as { type: Y.XmlFragment; binding: { mapping: any } };
      const place = Y.relativePositionToJSON(absolutePositionToRelativePosition(pos, ys.type, ys.binding.mapping));
      return { getStates: () => new Map([[7, { cursor: { anchor: place, head: place } }]]), on: () => {}, off: () => {} };
    },
    create: async (awareness?: Awareness) => {
      const done = itemFromSelection(editor, { pageId: "source", workspaceId: "space", pane: null, qc: new QueryClient(), awareness });
      await settled();
      return done;
    },
    made: async () => {
      world.asked.at(-1)!.onCreated!({ id: ITEM });
      await settled();
    },
  };
}

it("offers a selection of one line as the title and a longer one as the description", async () => {
  const short = "a".repeat(TITLE_MAX);
  const long = "b".repeat(TITLE_MAX + 1);
  const { pick, select, at, create } = open(p(text(short)), p(text(long)), p(text("one two")), p(text("three")));
  pick(short);
  expect(await create()).toBe(true);
  pick(long);
  await create();
  select(at("one"), at("three") + 5);
  await create();
  expect(world.asked.map(({ title, text, workspaceId }) => ({ title, text, workspaceId }))).toEqual([
    { title: short, text: undefined, workspaceId: "space" },
    { title: undefined, text: long, workspaceId: "space" },
    { title: undefined, text: "one two\n\nthree", workspaceId: "space" },
  ]);
});

it("writes a linked page by its key or title, and one this person can't read as a lock", async () => {
  const { select, view, create } = open(p(text("See "), link(A), text(" and "), link(B)), p(text("too")));
  select(1, view.state.doc.child(0).nodeSize - 1);
  await create();
  expect(world.asked[0]!.title).toBe("See WEB-3 and 🔒");
  select(1, view.state.doc.content.size - 1);
  await create();
  expect(world.asked[1]!.text).toBe(`See [WEB-3](/page/${A}) and 🔒\n\ntoo`);
  expect(world.calls[0]!.path).toBe(`/pages/source/links?ids=${A},${B}`);
});

it("is for selected text of a page that can be written", async () => {
  const { select, at, editor, create } = open(p(text("word "), link(A)));
  select(at("word"), at("word"));
  expect(await create()).toBe(false);
  select(6, 7);
  expect(await create()).toBe(false);
  select(1, 5);
  Object.assign(editor, { isEditable: false });
  expect(await create()).toBe(false);
  expect(world.asked).toEqual([]);
});

it("leaves the selected text and puts the link after it, and lists the page on the item", async () => {
  const { pick, shown, view, create, made } = open(p(text("We should fix the login today.")));
  pick("fix the login");
  await create();
  await made();
  expect(shown()).toBe(`We should fix the login [${ITEM}] today.`);
  expect(view.state.doc.firstChild!.child(1).toJSON()).toEqual({ type: "pageLink", attrs: { pageId: ITEM, title: null } });
  expect(world.calls).toEqual([{ path: `/pages/${ITEM}/page-links`, method: "POST", body: { pageId: "source" } }]);
  expect(world.toasts).toEqual([]);
  // A step of its own.
  undo(view.state);
  expect(shown()).toBe("We should fix the login today.");
});

it("doesn't part a word, and ends a triple click with its line", async () => {
  const word = open(p(text("Broken logins")), p(text("next")));
  word.pick("Broken log");
  await word.create();
  await word.made();
  expect(word.shown()).toBe(`Broken logins [${ITEM}]|next`);
  const line = open(p(text("A line")), p(text("next")));
  line.select(1, line.at("next"));
  await line.create();
  await line.made();
  expect(line.shown()).toBe(`A line [${ITEM}]|next`);
});

it("puts the link at the end of a paragraph in which somebody else is", async () => {
  const { pick, at, cursor, shown, create, made } = open(p(text("Fix the login and the rest")));
  pick("login");
  await create(cursor(at("rest")));
  await made();
  expect(shown()).toBe(`Fix the login and the rest [${ITEM}]`);
});

it("puts the link below a block of code", async () => {
  const { pick, shown, create, made } = open({ type: "codeBlock", content: [text("npm run login")] }, p(text("next")));
  pick("login");
  await create();
  await made();
  expect(shown()).toBe(`npm run login|[${ITEM}]|next`);
});

it.each(["the passage is gone", "the page can't be written any more", "the page is closed"])("says so when %s", async (how) => {
  const { pick, view, editor, shown, create, made } = open(p(text("Fix the login today")));
  pick("the login");
  await create();
  if (how === "the passage is gone") view.dispatch(view.state.tr.delete(view.state.selection.from, view.state.selection.to));
  else if (how === "the page is closed") world.editor = null;
  else Object.assign(editor, { isEditable: false });
  const before = shown();
  await made();
  expect(shown()).toBe(before);
  expect(world.toasts).toEqual(["The item was created, but a link to it couldn’t be put in the page."]);
});

it("says nothing when the page can't be listed on the item", async () => {
  world.refuses = ["/page-links"];
  const { pick, shown, create, made } = open(p(text("Fix it")));
  pick("Fix it");
  await create();
  await made();
  expect(shown()).toBe(`Fix it [${ITEM}]`);
  expect(world.toasts).toEqual([]);
});

const person = (id: string) => (id === "u1" ? "Ada" : undefined);
const page = (id: string) => (id === A ? "WEB-3" : id === B ? "Notes [draft]" : undefined);

it("writes a comment as a description without anything only the comment can show", () => {
  expect(commentDescription({ format: "plain", body: "Ask <@u1> and <@u2>" }, person, page)).toBe("Ask @Ada and @?");
  const body = `**Please** <@u1>:\n\n- see [@](/page/${A}) and [@](/page/${B})\n- not [@](/page/${ITEM}) ![@](/api/comments/files/${ITEM})`;
  expect(commentDescription({ format: "markdown", body }, person, page)).toBe(
    `**Please** @Ada:\n- see [WEB-3](/page/${A}) and [Notes \\[draft\\]](/page/${B})\n- not 🔒`,
  );
});

const comment = (body: string) => ({ id: "c", body, format: "markdown" }) as CommentInfo;
const fromComment = async (body: string) => {
  const qc = new QueryClient();
  qc.setQueryData(["page", "source"], { workspaceId: "space" });
  await itemFromComment({ qc, pageId: "source", threadId: "t", comment: comment(body), person, update: (call) => call() });
  return world.asked.at(-1)!;
};

it("replies to a comment with the item's id alone, and lists the page on the item", async () => {
  const request = await fromComment(`Broken, see [@](/page/${A})`);
  expect(request).toMatchObject({ text: `Broken, see [WEB-3](/page/${A})`, workspaceId: "space" });
  expect(request.title).toBeUndefined();
  expect(world.calls[0]!.path).toBe(`/pages/source/comments/links?ids=${A}`);
  await request.onCreated!({ id: ITEM });
  await settled();
  expect(world.calls.slice(1)).toEqual([
    { path: `/pages/${ITEM}/page-links`, method: "POST", body: { pageId: "source" } },
    { path: "/comments/threads/t/replies", method: "POST", body: { body: `[@](/page/${ITEM})`, format: "markdown" } },
  ]);
  expect(world.toasts).toEqual([]);
});

it("says so when the reply can't be added", async () => {
  world.refuses = ["/replies"];
  const request = await fromComment("Broken");
  await request.onCreated!({ id: ITEM });
  await settled();
  expect(world.toasts).toEqual(["The item was created, but a link to it couldn’t be added to the comment."]);
});
