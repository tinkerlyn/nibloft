import type { JSONContent } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { redo, undo, yUndoPlugin } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { afterEach, expect, it, vi } from "vitest";
import { keepCursor } from "../src/editor/remoteCursor";
import { clone, schema, serialized, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

// One's cursor while someone else edits the same page (src/editor/remoteCursor.ts): two web editors on two documents that
// exchange their changes, as the server passes them on.

const words = (text: string, attrs?: object): JSONContent => ({ type: "paragraph", attrs, content: text ? [{ type: "text", text }] : [] });
const byBob = { editedBy: "bob", editedByName: "Bob", editedAt: 1_800_000_000_000 };
const byAnn = { editedBy: "ann", editedByName: "Ann", editedAt: 1_800_000_000_500 };
const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function together(content: JSONContent[]) {
  const start = serialized(schema.nodeFromJSON({ type: "doc", content }), 1);
  const [annDoc, bobDoc] = [clone(start, 2), clone(start, 3)];
  const ann = webPeer(annDoc, [yUndoPlugin(), new Plugin({ key: new PluginKey("remoteCursor"), appendTransaction: keepCursor })]);
  const bob = webPeer(bobDoc);
  const send = (from: Y.Doc, to: Y.Doc) => from.on("update", (update: Uint8Array, origin: unknown) => origin !== "sent" && Y.applyUpdate(to, update, "sent"));
  send(annDoc, bobDoc);
  send(bobDoc, annDoc);
  stops.push(() => [ann, bob].forEach((view) => view.destroy()));
  return { ann, bob, annDoc, bobDoc };
}
/** The position right behind these words, or before them. */
function at(view: FakeView, text: string, before = false) {
  let found = -1;
  view.state.doc.descendants((node, pos) => {
    const index = found < 0 && node.isText ? node.text!.indexOf(text) : -1;
    if (index >= 0) found = pos + index + (before ? 0 : text.length);
  });
  if (found < 0) throw new Error(`No "${text}"`);
  return found;
}
const select = (view: FakeView, from: number, to = from) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
const edit = (view: FakeView, change: (tr: Transaction) => Transaction) => view.dispatch(change(view.state.tr));
/** The block the cursor is in, with a "|" where it is. */
function shown(view: FakeView) {
  const { $head } = view.state.selection;
  const text = $head.parent.textContent;
  return `${text.slice(0, $head.parentOffset)}|${text.slice($head.parentOffset)}`;
}
const index = (view: FakeView) => view.state.selection.$head.index(0);

it("stays when someone types before it in a block that was edited before", () => {
  const { ann, bob } = together([words("Start alpha beta", byBob), words("Second", byAnn)]);
  select(ann, at(ann, "alpha"));
  for (const key of "ZZZ") edit(bob, (tr) => tr.insertText(key, at(bob, "Start", true)));
  expect(shown(ann)).toBe("ZZZStart alpha| beta");
});

it("stays when who edited the block last is written with the text, and among equal lines", () => {
  const { ann, bob } = together([words("Same line"), words("Same line"), words("Same line")]);
  select(ann, at(ann, "Same"));
  // Without a block's own attributes, the first line is found again in the second.
  edit(bob, (tr) => tr.insertText("Z", 1));
  expect([index(ann), shown(ann)]).toEqual([0, "ZSame| line"]);
  edit(bob, (tr) => tr.setNodeMarkup(0, undefined, byBob));
  edit(bob, (tr) => tr.insertText("Y", 1).setNodeMarkup(0, undefined, byAnn));
  expect([index(ann), shown(ann)]).toEqual([0, "YZSame| line"]);
});

it("keeps the selected text selected", () => {
  const { ann, bob } = together([words("Start alpha beta gamma", byBob)]);
  select(ann, at(ann, "beta"), at(ann, "alpha", true));
  edit(bob, (tr) => tr.insertText("ZZZ", 1));
  edit(bob, (tr) => tr.insertText("YY", at(bob, "alpha")));
  const { from, to, anchor, head } = ann.state.selection;
  expect(ann.state.doc.textBetween(from, to)).toBe("alphaYY beta");
  expect(anchor).toBeGreaterThan(head);
});

it("goes where its words were when someone deletes them", () => {
  const { ann, bob } = together([words("Start alpha beta gamma", byBob)]);
  select(ann, at(ann, "bet"));
  edit(bob, (tr) => tr.delete(at(bob, "alpha", true), at(bob, "beta ")));
  expect(shown(ann)).toBe("Start |gamma");
});

it("stays before what someone types right at it, also in an empty line", () => {
  const { ann, bob } = together([words("Line", byBob), words(""), words("")]);
  select(ann, at(ann, "Line"));
  for (const key of "abc") edit(bob, (tr) => tr.insertText(key, bob.state.doc.child(0).nodeSize - 1));
  expect(shown(ann)).toBe("Line|abc");
  const empty = ann.state.doc.child(0).nodeSize + 1;
  select(ann, empty);
  for (const [n, key] of [..."abc"].entries()) edit(bob, (tr) => tr.insertText(key, empty + n));
  expect([index(ann), shown(ann)]).toEqual([1, "|abc"]);
});

it("follows its block when someone moves it", () => {
  const { ann, bob } = together([words("First one"), words("Second one", byBob), words("Third one")]);
  select(ann, at(ann, "First"));
  edit(bob, (tr) => {
    const first = tr.doc.child(0);
    return tr.delete(0, first.nodeSize).insert(tr.doc.child(0).nodeSize, first);
  });
  expect([index(ann), shown(ann)]).toEqual([1, "First| one"]);
});

it("follows its block when another one's text is written over it", () => {
  const { ann, annDoc } = together([words("Hello there"), words("Goodbye now")]);
  select(ann, at(ann, "Hello"));
  // As a copy of the page without the blocks' identities is written back.
  annDoc.transact(() => {
    const [one, two] = annDoc
      .getXmlFragment("default")
      .toArray()
      .map((block) => (block as Y.XmlElement).get(0) as Y.XmlText);
    one.delete(0, one.length);
    one.insert(0, "Goodbye now");
    two.delete(0, two.length);
    two.insert(0, "Hello there");
  }, "sent");
  expect([index(ann), shown(ann)]).toEqual([1, "Hello| there"]);
});

it("leaves undo as it is: one step for what was typed on both sides of a change of others, and its cursor", () => {
  const { ann, bob, annDoc } = together([words("Start alpha beta", byBob)]);
  select(ann, at(ann, "alpha"));
  edit(ann, (tr) => tr.insertText("1"));
  edit(bob, (tr) => tr.insertText("ZZZ", 1));
  let sent = 0;
  annDoc.on("update", () => sent++);
  edit(ann, (tr) => tr.insertText("2"));
  expect(sent).toBe(1);
  expect(shown(ann)).toBe("ZZZStart alpha12| beta");
  undo(ann.state);
  expect(shown(ann)).toBe("ZZZStart alpha| beta");
  redo(ann.state);
  expect(ann.state.doc.textContent).toBe("ZZZStart alpha12 beta");
});

it("stays behind its character through many edits of others", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  let next = 0x4e00;
  // Each character is there once, so that the one before the cursor names its place.
  const fresh = (n: number) => String.fromCharCode(...Array.from({ length: n }, () => next++));
  for (let round = 0; round < 60; round++) {
    const { ann, bob } = together([words(fresh(6), byBob), words(fresh(6), byAnn), words(fresh(6)), words("")]);
    for (let step = 0; step < 12; step++) {
      const block = random(3);
      let start = 1;
      for (let i = 0; i < block; i++) start += ann.state.doc.child(i).nodeSize;
      const { size } = ann.state.doc.child(block).content;
      const offset = 1 + random(size);
      select(ann, start + offset);
      const mine = ann.state.doc.textBetween(start + offset - 1, start + offset);
      edit(bob, (tr) => {
        const target = random(4) ? block : random(3);
        let from = 1;
        for (let i = 0; i < target; i++) from += tr.doc.child(i).nodeSize;
        const length = tr.doc.child(target).content.size;
        const place = random(length + 1);
        if (random(3) || length < 4) tr.insertText(fresh(1 + random(3)), from + place);
        else tr.delete(from + Math.min(place, length - 2), from + Math.min(place, length - 2) + 1);
        return random(2) ? tr.setNodeMarkup(from - 1, undefined, { ...byBob, editedAt: next }) : tr;
      });
      const { doc, selection } = ann.state;
      if (doc.textContent.includes(mine)) expect(doc.textBetween(selection.head - 1, selection.head), `round ${round}, step ${step}`).toBe(mine);
      else expect(selection.$head.index(0)).toBe(block);
      expect(doc.eq(bob.state.doc)).toBe(true);
    }
  }
});
