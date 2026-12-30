import { getExtensionField, type Editor } from "@tiptap/core";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { redo, undo, yUndoPlugin } from "@tiptap/y-tiptap";
import type { KeyedItem, ProseMirrorNode as Node } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, expect, it, vi } from "vitest";
import { KeyLinks } from "../src/editor/keyLinks";
import { clone, schema, serialized, tiptapEditor, webPeer } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (...content: Node[]): Node => ({ type: "paragraph", content });
const text = (text: string, ...marks: string[]): Node => ({ type: "text", text, marks: marks.map((type) => ({ type })) });
const settled = () => new Promise((resolve) => setTimeout(resolve));
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

/** An editor of a text with the extension, for somebody who reads WEB-1 to WEB-9; "OLD-1" is what WEB-1 was called. */
function open(...content: Node[]) {
  const ydoc = serialized(schema.nodeFromJSON({ type: "doc", content: content.length ? content : [p()] }), 101);
  const view = webPeer(ydoc, [yUndoPlugin()]);
  const editor = Object.assign(tiptapEditor(view), { isEditable: true, isDestroyed: false }) as Editor;
  const find = vi.fn(async (keys: string[]) =>
    keys.flatMap((asked): KeyedItem[] => {
      const id = /^(?:WEB|Web|OLD)-(\d)$/.exec(asked)?.[1];
      return id ? [{ asked, page: { id: `item-${id}` } as KeyedItem["page"], item: { key: `WEB-${id}` } }] : [];
    }),
  );
  const onFound = vi.fn();
  const bound = {
    name: KeyLinks.name,
    options: { pageId: "item-9", find, onFound },
    storage: { turned: [], waiting: new Set(), kept: [], before: null },
    editor,
  };
  const onTransaction = getExtensionField<(props: object) => void>(KeyLinks, "onTransaction", bound as never);
  const keys = getExtensionField<() => Record<string, (props: object) => boolean>>(KeyLinks, "addKeyboardShortcuts", bound as never)();
  const dispatch = view.dispatch.bind(view);
  view.dispatch = (tr: Transaction) => {
    dispatch(tr);
    onTransaction({ editor, transaction: tr });
  };
  cleanup.push(
    () => ydoc.destroy(),
    () => view.destroy(),
    () => getExtensionField<() => void>(KeyLinks, "onDestroy", bound as never)(),
  );
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
  return {
    ydoc,
    view,
    editor,
    find,
    onFound,
    type: async (typed: string) => {
      for (const letter of typed) view.dispatch(letter === "\n" ? view.state.tr.split(view.state.selection.from) : view.state.tr.insertText(letter));
      await settled();
    },
    paste: async (pasted: string) => {
      view.dispatch(view.state.tr.insertText(pasted).setMeta("paste", true).setMeta("uiEvent", "paste"));
      await settled();
    },
    backspace: () => keys.Backspace!({ editor }),
    /** The text, a link as [id]. */
    shown: () => view.state.doc.textBetween(0, view.state.doc.content.size, "\n", (leaf) => `[${leaf.attrs.pageId}]`),
  };
}

it.each([" ", ".", ",", ")", "?", "\n"])("makes a link of a key once %j follows it", async (after) => {
  const { type, shown, find, onFound } = open(p(text("See ")));
  await type("WEB-1");
  expect(find).not.toHaveBeenCalled();
  await type(after);
  expect(find).toHaveBeenCalledExactlyOnceWith(["WEB-1"]);
  expect(onFound).toHaveBeenCalledOnce();
  expect(shown()).toBe(`See [item-1]${after}`);
});

it("stores the item's id alone", async () => {
  const { type, view } = open();
  await type("OLD-1 ");
  expect(view.state.doc.firstChild!.firstChild!.toJSON()).toEqual({ type: "pageLink", attrs: { pageId: "item-1", title: null } });
});

it.each(["web-1 ", "covid-19 ", "x/WEB-1 ", "@WEB-1 ", "WEB-1-2 ", "WEB-01 ", "XWEB_WEB-1 "])("doesn't ask for %j", async (typed) => {
  const { type, find } = open();
  await type(typed);
  expect(find).not.toHaveBeenCalled();
});

it("leaves an unknown key, the item's own key, code and the words of a link alone", async () => {
  const { type, paste, shown, find } = open(p(text("a", "code")));
  await type("cme ");
  await type("ACME-1 WEB-9 ");
  expect(shown()).toBe("acme ACME-1 WEB-9 ");
  find.mockClear();
  const code = open({ type: "codeBlock", content: [text("x")] });
  await code.paste(" WEB-1 ");
  const inline = open(p({ type: "text", text: "WEB-1", marks: [{ type: "code" }] }));
  await inline.type(" ");
  const link = open(p({ type: "text", text: "WEB-1", marks: [{ type: "link", attrs: { href: "https://example.org" } }] }));
  await link.type(" ");
  for (const other of [code, inline, link]) expect(other.find).not.toHaveBeenCalled();
  await paste("no key");
  expect(find).not.toHaveBeenCalled();
});

it("keeps text when the server can't be asked", async () => {
  const { type, shown, find } = open();
  find.mockRejectedValue(new Error("offline"));
  await type("WEB-1 ");
  expect(shown()).toBe("WEB-1 ");
});

it.each(["undo", "Backspace"])("gives the text back with one %s, and it stays text", async (how) => {
  const { type, shown, view, backspace, find } = open();
  await type("See WEB-1 ");
  expect(shown()).toBe("See [item-1] ");
  if (how === "undo") undo(view.state);
  else expect(backspace()).toBe(true);
  expect(shown()).toBe("See WEB-1 ");
  find.mockClear();
  // The character after it, typed again.
  view.dispatch(view.state.tr.delete(10, 11));
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
  await type(" and");
  expect(shown()).toBe("See WEB-1 and");
  expect(find).not.toHaveBeenCalled();
  // The same key elsewhere is offered.
  await type(" WEB-1 ");
  expect(shown()).toBe("See WEB-1 and [item-1] ");
});

it("lets undo and redo go through it as a step of its own", async () => {
  const { type, shown, view } = open();
  await type("WEB-1 ");
  undo(view.state);
  expect(shown()).toBe("WEB-1 ");
  redo(view.state);
  expect(shown()).toBe("[item-1] ");
  await type("more");
  undo(view.state);
  expect(shown()).toBe("[item-1] ");
});

it("deletes as usual when something was typed since, or the cursor is elsewhere", async () => {
  const { type, view, backspace } = open();
  await type("a WEB-1 ");
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  expect(backspace()).toBe(false);
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
  await type("b");
  expect(backspace()).toBe(false);
});

it("gives the text back from the start of the new line", async () => {
  const { type, shown, backspace } = open();
  await type("WEB-1\n");
  expect(shown()).toBe("[item-1]\n");
  expect(backspace()).toBe(true);
  expect(shown()).toBe("WEB-1\n");
});

it("makes links of all the pasted keys in one step, at most fifty in one question", async () => {
  const { paste, shown, view, find, type } = open(p(text("Do ")));
  await paste("WEB-1, (WEB-2) and WEB-12-b, WEB-3");
  expect(shown()).toBe("Do [item-1], ([item-2]) and WEB-12-b, [item-3]");
  undo(view.state);
  expect(shown()).toBe("Do WEB-1, (WEB-2) and WEB-12-b, WEB-3");
  find.mockClear();
  await type(" ");
  expect(find).not.toHaveBeenCalled();
  await paste(Array.from({ length: 60 }, (_, i) => `ABC-${i + 1}`).join(" "));
  expect(find.mock.calls.map(([keys]) => keys.length)).toEqual([50, 10]);
});

it("makes links of all the keys of a paragraph when the answers are slow", async () => {
  const { type, shown, find, view } = open(p(text("See ")));
  const now = find.getMockImplementation()!;
  const answers: (() => void)[] = [];
  find.mockImplementation(async (keys) => {
    await new Promise<void>((resolve) => answers.push(resolve));
    return now(keys);
  });
  await type("WEB-1, WEB-2 and WEB-3 ok");
  for (const answer of answers) {
    answer();
    await settled();
  }
  expect(shown()).toBe("See [item-1], [item-2] and [item-3] ok");
  // One turned back stays text there, also when another key after it becomes a link later.
  undo(view.state);
  expect(shown()).toBe("See [item-1], [item-2] and WEB-3 ok");
});

it("finds its place when somebody else writes meanwhile, and never touches a key changed since", async () => {
  const { type, shown, ydoc, find } = open(p(text("Hello")), p(text("Bye ")));
  const other = clone(ydoc, 202);
  const peer = webPeer(other);
  cleanup.push(
    () => other.destroy(),
    () => peer.destroy(),
  );
  let answer!: () => void;
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  const now = find.getMockImplementation()!;
  find.mockImplementation(async (keys) => (await waiting, now(keys)));
  await type("WEB-1 WEB-2 ");
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
  peer.dispatch(peer.state.tr.insertText("Somebody writes. ", 1));
  const end = peer.state.doc.content.size - 1;
  // "WEB-2 " becomes "WEB-25 ".
  peer.dispatch(peer.state.tr.insertText("5", end - 1));
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
  expect(find).toHaveBeenCalledTimes(2);
  answer();
  await settled();
  expect(shown()).toBe("Somebody writes. Hello\nBye [item-1] WEB-25 ");
  // What the other wrote isn't this person's to turn into links.
  peer.dispatch(peer.state.tr.insertText("WEB-3 ", 1));
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
  expect(find).toHaveBeenCalledTimes(2);
});
