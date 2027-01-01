import { getExtensionField, type JSONContent } from "@tiptap/core";
import { TextSelection, type Plugin } from "@tiptap/pm/state";
import { redo, undo, yUndoPlugin } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteCursor } from "../src/editor/remoteCursor";
import { clone, schema, serialized, webDoc, webPeer } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

// What a link put into a paragraph leaves whole when it goes again, with Ann writing behind it and Bob deleting it, taking it
// back or making it again. Whoever changes how the letters of others are kept beside a link (Yjs cuts the text in two for
// it) has to keep this too: nothing there twice, nothing gone that nobody deleted, nothing deleted that comes back.

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

const text = (words: string): JSONContent => ({ type: "text", text: words });
const link: JSONContent = { type: "pageLink", attrs: { pageId: "item-1" } };

function person(doc: Y.Doc, plugins: Plugin[]) {
  const view = webPeer(doc, [yUndoPlugin(), ...plugins]);
  const at = (words: string) => {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      const index = found < 0 && node.isText ? node.text!.indexOf(words) : -1;
      if (index >= 0) found = pos + index;
    });
    if (found < 0) throw new Error(`No "${words}"`);
    return found;
  };
  return {
    doc,
    view,
    cursor: (pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos))),
    before: at,
    type: (words: string) => [...words].forEach((letter) => view.dispatch(view.state.tr.insertText(letter))),
    put: (written: string, ...nodes: JSONContent[]) =>
      view.dispatch(
        view.state.tr.replaceWith(
          at(written),
          at(written) + written.length,
          nodes.map((node) => schema.nodeFromJSON(node)),
        ),
      ),
    link: () => {
      let found = -1;
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === "pageLink") found = pos;
      });
      return found;
    },
    shown: () => view.state.doc.textBetween(0, view.state.doc.content.size, "\n", () => "[L]"),
  };
}

/** Ann and Bob on one paragraph. `settle` brings each the changes of the other, one by one. */
function together(line: string) {
  const plugins = getExtensionField<() => Plugin[]>(RemoteCursor, "addProseMirrorPlugins", { name: RemoteCursor.name, options: {} } as never);
  const start = serialized(schema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [text(line)] }] }), 1);
  const [ann, bob] = [10, 11].map((id) => person(clone(start, id), plugins())) as [ReturnType<typeof person>, ReturnType<typeof person>];
  const sent = new Map([ann, bob].map((one) => [one, [] as Uint8Array[]]));
  for (const one of [ann, bob]) {
    one.doc.on("update", (update: Uint8Array, origin: unknown) => origin !== "server" && sent.get(one)!.push(update));
    stops.push(() => one.view.destroy());
  }
  const settle = () => {
    while ([...sent.values()].some((updates) => updates.length))
      for (const [one, other] of [
        [ann, bob],
        [bob, ann],
      ] as const)
        for (const update of sent.get(one)!.splice(0)) Y.applyUpdate(other.doc, update, "server");
    expect(ann.view.state.doc.toJSON()).toEqual(bob.view.state.doc.toJSON());
    expect(ann.view.state.doc.toJSON()).toEqual(webDoc(bob.doc).toJSON());
  };
  return { ann, bob, settle };
}

it.each([
  ["one letter", "One WEB-1 two.", "WEB-1", false, " two", "a", "One a two."],
  ["two letters", "One WEB-1 two.", "WEB-1", false, " two", "ab", "One ab two."],
  ["a sentence", "One WEB-1 two.", "WEB-1", false, " two", " and all of this", "One  and all of this two."],
  ["a sentence at the end", "One WEB-1", "WEB-1", false, "", " and all of this", "One  and all of this"],
  ["letters further on", "One WEB-1 two three.", "WEB-1", false, " three", "ab", "One  twoab three."],
  ['a letter behind the space that "@" writes', "One @webtwo.", "@web", true, "two", "a", "One  atwo."],
  ['letters behind the space that "@" writes', "One @webtwo.", "@web", true, "two", "ab", "One  abtwo."],
  ['letters between that space and the next, for "@"', "One @web two.", "@web", true, " two", "ab", "One  ab two."],
])("leaves %s there once when the link before is deleted", (_what, line, written, space, before, letters, left) => {
  const { ann, bob, settle } = together(line);
  bob.put(written, link, ...(space ? [text(" ")] : []));
  settle();
  ann.cursor(before ? ann.before(before) : ann.view.state.doc.content.size - 1);
  ann.type(letters);
  settle();
  bob.view.dispatch(bob.view.state.tr.delete(bob.link(), bob.link() + 1));
  settle();
  expect(ann.shown()).toBe(left);
});

it.each([
  ["with the link", 3, "", "One  two."],
  ["with the link, but for the last one", 2, "", "One c two."],
  ["when something is typed over them and the link", 3, "x", "One x two."],
])("doesn't bring back letters that are deleted %s", (_what, letters, over, left) => {
  const { ann, bob, settle } = together("One WEB-1 two.");
  bob.put("WEB-1", link);
  settle();
  ann.cursor(ann.before(" two"));
  ann.type("abc");
  settle();
  const at = bob.link();
  const { tr } = bob.view.state;
  bob.view.dispatch(over ? tr.insertText(over, at, at + 1 + letters) : tr.delete(at, at + 1 + letters));
  settle();
  expect(ann.shown()).toBe(left);
});

/** Everything is there, each once, wherever Ann's letters ended up. */
const whole = (shown: string, rest: string, letters: string) => {
  for (const letter of letters) expect(shown.split(letter), `"${letter}" in "${shown}"`).toHaveLength(2);
  expect([...shown].filter((c) => !letters.includes(c)).join("")).toBe(rest);
};

it("keeps the paragraph when the link is taken back and made again while somebody was typing in it", () => {
  const { ann, bob, settle } = together("One WEB-1 two three.");
  // There before the link, and she types on all the time.
  ann.cursor(ann.before(" three"));
  bob.put("WEB-1", link);
  settle();
  for (const letter of "αβ") (ann.type(letter), settle());
  whole(ann.shown(), "One [L] two three.", "αβ");
  undo(bob.view.state);
  settle();
  for (const letter of "γδ") (ann.type(letter), settle());
  whole(ann.shown(), "One WEB-1 two three.", "αβγδ");
  redo(bob.view.state);
  settle();
  whole(ann.shown(), "One [L] two three.", "αβγδ");
  undo(bob.view.state);
  settle();
  whole(ann.shown(), "One WEB-1 two three.", "αβγδ");
});

it("keeps what was on its way when the link is made and deleted again", () => {
  const { ann, bob, settle } = together("One WEB-1 two three.");
  ann.cursor(ann.before(" three"));
  ann.type("α");
  bob.put("WEB-1", link);
  ann.type("β");
  settle();
  ann.type("γ");
  bob.view.dispatch(bob.view.state.tr.delete(bob.link(), bob.link() + 1));
  ann.type("δ");
  settle();
  whole(ann.shown(), "One  two three.", "αβγδ");
});
