import { getExtensionField, type Editor } from "@tiptap/core";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, ySyncPluginKey, yUndoPlugin } from "@tiptap/y-tiptap";
import type { KeyedItem, ProseMirrorNode as Node } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeyLinks, type Awareness } from "../src/editor/keyLinks";
import { clone, schema, serialized, tiptapEditor, webDoc, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

// A key stays text while somebody else's cursor is in its paragraph (src/editor/keyLinks.ts). Ann writes keys; the cursors of
// the others reach her as the connection brings them, as places in the shared document.

const p = (...content: Node[]): Node => ({ type: "paragraph", content });
const text = (text: string): Node => ({ type: "text", text });
const cleanup: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  vi.useRealTimers();
});

const shown = ({ state }: FakeView) => state.doc.textBetween(0, state.doc.content.size, "\n", (leaf) => `[${leaf.attrs.pageId}]`);
/** The place right behind these words, or before them. */
function at(view: FakeView, words: string, before = false) {
  let found = -1;
  view.state.doc.descendants((node, pos) => {
    const index = found < 0 && node.isText ? node.text!.indexOf(words) : -1;
    if (index >= 0) found = pos + index + (before ? 0 : words.length);
  });
  if (found < 0) throw new Error(`No "${words}"`);
  return found;
}

function open(content: Node[], people = 1) {
  const ydoc = serialized(schema.nodeFromJSON({ type: "doc", content }), 101);
  const view = webPeer(ydoc, [yUndoPlugin()]);
  const editor = Object.assign(tiptapEditor(view), { isEditable: true, isDestroyed: false }) as Editor;
  const find = vi.fn(async (keys: string[]) =>
    keys.flatMap((asked): KeyedItem[] => {
      const id = /^WEB-(\d)$/.exec(asked)?.[1];
      return id ? [{ asked, page: { id: `item-${id}` } as KeyedItem["page"], item: { key: asked } }] : [];
    }),
  );
  const states: ReturnType<Awareness["getStates"]> = new Map([[ydoc.clientID, {}]]);
  const listeners = new Set<() => void>();
  const awareness: Awareness = { getStates: () => states, on: (_, run) => listeners.add(run), off: (_, run) => listeners.delete(run) };
  const moved = () => listeners.forEach((run) => run());
  const options = { pageId: "page", find, onFound: () => {}, awareness };
  const bound = { name: KeyLinks.name, options, storage: { turned: [], waiting: new Set(), kept: [], before: null }, editor };
  const field = <T>(name: "onCreate" | "onDestroy" | "onTransaction" | "addKeyboardShortcuts") => getExtensionField<T>(KeyLinks, name, bound as never);
  const onTransaction = field<(props: object) => void>("onTransaction");
  const dispatch = view.dispatch.bind(view);
  view.dispatch = (tr: Transaction) => {
    const { selection } = view.state;
    dispatch(tr);
    onTransaction({ editor, transaction: tr });
    // Her own cursor is told as well.
    if (!selection.eq(view.state.selection)) moved();
  };
  field<() => void>("onCreate")();
  const stop = field<() => void>("onDestroy");
  cleanup.push(
    () => ydoc.destroy(),
    () => view.destroy(),
    () => {
      stop();
      expect(listeners.size).toBe(0);
    },
  );

  const others = Array.from({ length: people }, (_, i) => {
    const doc = clone(ydoc, 202 + i);
    const own = webPeer(doc);
    cleanup.push(
      () => doc.destroy(),
      () => own.destroy(),
    );
    const sync = () => {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(ydoc));
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(doc));
    };
    /** Tells where this cursor is: null when it isn't in the text any more. */
    const tell = (from: number | null, to = from) => {
      const { type, binding } = ySyncPluginKey.getState(own.state)!;
      // As it comes from the connection.
      const place = (pos: number) => JSON.parse(JSON.stringify(absolutePositionToRelativePosition(pos, type, binding.mapping)));
      states.set(doc.clientID, { cursor: from === null ? null : { anchor: place(from), head: place(to!) } });
      moved();
    };
    return {
      view: own,
      sync,
      tell,
      click: (words: string) => {
        own.dispatch(own.state.tr.setSelection(TextSelection.create(own.state.doc, at(own, words))));
        tell(own.state.selection.head);
      },
      /** The letters go first, then the cursor. */
      type: (typed: string) => {
        for (const letter of typed) {
          own.dispatch(own.state.tr.insertText(letter));
          sync();
          tell(own.state.selection.head);
        }
      },
      close: () => {
        states.delete(doc.clientID);
        moved();
      },
    };
  });
  const settle = () => vi.runAllTimersAsync();
  return {
    view,
    find,
    others,
    settle,
    click: (words: string) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at(view, words)))),
    type: async (typed: string) => {
      for (const letter of typed) view.dispatch(letter === "\n" ? view.state.tr.split(view.state.selection.from) : view.state.tr.insertText(letter));
      await settle();
    },
    paste: async (pasted: string) => {
      view.dispatch(view.state.tr.insertText(pasted).setMeta("paste", true).setMeta("uiEvent", "paste"));
      await settle();
    },
    erase: async () => {
      view.dispatch(view.state.tr.delete(view.state.selection.from - 1, view.state.selection.from));
      await settle();
    },
    backspace: () => field<() => Record<string, (props: object) => boolean>>("addKeyboardShortcuts")().Backspace!({ editor }),
    shown: () => shown(view),
  };
}

const TWO = [p(text("One two.")), p(text("Elsewhere"))];

it("makes the link at once when nobody else is in the paragraph", async () => {
  const ann = open(TWO, 2);
  // One in another paragraph, one who only has the page open.
  ann.others[0]!.click("Elsewhere");
  ann.others[1]!.tell(null);
  ann.click("One");
  await ann.type(" WEB-1 ");
  expect(ann.shown()).toBe("One [item-1]  two.\nElsewhere");
});

it.each([
  ["in front of the key", "On"],
  ["behind it", "two."],
])("leaves the key as text while somebody is %s, and makes the link when they have gone", async (_where, words) => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  bob.click(words);
  ann.click("One");
  await ann.type(" WEB-1 ok");
  bob.sync();
  bob.type("abc");
  await ann.settle();
  await ann.type(" and on");
  const typed = "One WEB-1 ok and on two.\nElsewhere".replace(words, `${words}abc`);
  expect(ann.shown()).toBe(typed);
  expect(ann.find).toHaveBeenCalledOnce();
  bob.click("Elsewhere");
  await ann.settle();
  expect(ann.shown()).toBe(typed.replace("WEB-1", "[item-1]"));
  bob.sync();
  expect(shown(bob.view)).toBe(ann.shown());
});

it.each([
  ["goes elsewhere on the screen", (bob: ReturnType<typeof open>["others"][0]) => bob.tell(null)],
  ["closes the page", (bob: ReturnType<typeof open>["others"][0]) => bob.close()],
])("makes the link when the other person %s", async (_what, leave) => {
  const ann = open(TWO);
  ann.others[0]!.click("two");
  ann.click("One");
  await ann.type(" WEB-1 ");
  expect(ann.shown()).toBe("One WEB-1  two.\nElsewhere");
  leave(ann.others[0]!);
  await ann.settle();
  expect(ann.shown()).toBe("One [item-1]  two.\nElsewhere");
});

it("counts a selection that reaches into the paragraph, and none that ends before it", async () => {
  const ann = open([p(text("Before")), p(text("One two.")), p(text("After"))]);
  const bob = ann.others[0]!;
  const reach = async (from: number, to: number) => {
    bob.tell(from, to);
    await ann.settle();
  };
  ann.click("One");
  // All three paragraphs, from either end.
  await reach(at(bob.view, "Bef"), at(bob.view, "Af"));
  await ann.type(" WEB-1 ");
  await reach(at(bob.view, "Af"), at(bob.view, "Bef"));
  await reach(at(bob.view, "Before"), at(bob.view, "One", true));
  await reach(at(bob.view, "two."), at(bob.view, "After"));
  expect(ann.shown()).toBe("Before\nOne WEB-1  two.\nAfter");
  await reach(at(bob.view, "Before", true), at(bob.view, "Before"));
  expect(ann.shown()).toBe("Before\nOne [item-1]  two.\nAfter");
});

it("waits until the last of several people has gone", async () => {
  const ann = open(TWO, 2);
  const [bob, cat] = ann.others;
  bob!.click("two");
  cat!.click("On");
  ann.click("One");
  await ann.type(" WEB-1 ");
  bob!.click("Elsewhere");
  await ann.settle();
  expect(ann.shown()).toBe("One WEB-1  two.\nElsewhere");
  cat!.click("Elsewhere");
  await ann.settle();
  expect(ann.shown()).toBe("One [item-1]  two.\nElsewhere");
});

it("waits for a cursor that it can't find", async () => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  // Behind a letter that hasn't arrived.
  bob.click("two");
  bob.view.dispatch(bob.view.state.tr.insertText("x"));
  bob.tell(bob.view.state.selection.head);
  ann.click("One");
  await ann.type(" WEB-1 ");
  expect(ann.shown()).toBe("One WEB-1  two.\nElsewhere");
});

it("turns pasted keys into links but for those where somebody is", async () => {
  const ann = open([p(text("One two.")), p(text("Three"))]);
  ann.others[0]!.click("two");
  ann.click("One");
  await ann.paste(" WEB-1 and WEB-2");
  ann.click("Three");
  await ann.paste(" WEB-3, WEB-4");
  expect(ann.shown()).toBe("One WEB-1 and WEB-2 two.\nThree [item-3], [item-4]");
  ann.others[0]!.tell(null);
  await ann.settle();
  expect(ann.shown()).toBe("One [item-1] and [item-2] two.\nThree [item-3], [item-4]");
});

it("keeps a key as text that Backspace gave back, also after somebody came and went", async () => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  ann.click("One");
  await ann.type(" WEB-1 ");
  expect(ann.shown()).toBe("One [item-1]  two.\nElsewhere");
  expect(ann.backspace()).toBe(true);
  bob.sync();
  bob.click("two");
  await ann.erase();
  await ann.type(" ok");
  bob.click("Elsewhere");
  await ann.settle();
  expect(ann.shown()).toBe("One WEB-1 ok two.\nElsewhere");
});

it("gives the key back with one Backspace after it waited, and makes one link when it waited twice", async () => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  bob.click("two");
  ann.click("One");
  await ann.type(" WEB-1 ");
  await ann.erase();
  await ann.type(" ");
  bob.tell(null);
  await ann.settle();
  expect(ann.shown()).toBe("One [item-1]  two.\nElsewhere");
  expect(ann.backspace()).toBe(true);
  bob.click("two");
  bob.tell(null);
  await ann.settle();
  expect(ann.shown()).toBe("One WEB-1  two.\nElsewhere");
});

it("never makes a link of a key that was changed while it waited, nor in the browser of somebody else", async () => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  bob.click("two");
  ann.click("One");
  await ann.type(" WEB-1 ");
  bob.sync();
  bob.click("WEB-1");
  bob.type("2");
  bob.tell(null);
  await ann.settle();
  expect(ann.shown()).toBe("One WEB-12  two.\nElsewhere");
  // Bob's own key isn't Ann's to turn into a link.
  bob.click("Elsewhere");
  bob.type(" WEB-3 ");
  bob.tell(null);
  await ann.settle();
  expect(ann.shown()).toBe("One WEB-12  two.\nElsewhere WEB-3 ");
  expect(ann.find).toHaveBeenCalledOnce();
});

it("writes nothing while it waits", async () => {
  const ann = open(TWO);
  const bob = ann.others[0]!;
  bob.click("two");
  ann.click("One");
  await ann.type(" WEB-1 ");
  const { doc } = ySyncPluginKey.getState(ann.view.state)!;
  const before = Y.encodeStateVector(doc);
  for (const words of ["On", "two", "tw"]) (bob.click(words), await ann.settle());
  expect(Y.encodeStateVector(doc)).toEqual(before);
  expect(ann.view.state.doc.toJSON()).toEqual(webDoc(doc).toJSON());
});
