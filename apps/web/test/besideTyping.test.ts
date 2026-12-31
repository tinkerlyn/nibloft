import { getExtensionField, type JSONContent } from "@tiptap/core";
import { TextSelection, type Plugin, type Transaction } from "@tiptap/pm/state";
import { redo, undo, yUndoPlugin } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteCursor } from "../src/editor/remoteCursor";
import { bindDocument, clone, schema, serialized, webDoc, webPeer, wire, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

// Typing in a paragraph while somebody else puts a link into it (src/editor/besideTyping.ts): editors on documents of their
// own, whose changes reach each other through a server, late.

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

const paragraph = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const text = (words: string, ...marks: string[]): JSONContent => ({ type: "text", text: words, marks: marks.map((type) => ({ type })) });
const link = (pageId = "item-1"): JSONContent => ({ type: "pageLink", attrs: { pageId } });

type Person = ReturnType<typeof person>;
function person(doc: Y.Doc, plugins: Plugin[]) {
  const view = webPeer(doc, plugins);
  return {
    doc,
    view,
    /** Its changes that the server hasn't had, and the server's that it hasn't. */
    out: [] as Uint8Array[],
    in: [] as Uint8Array[],
    cursor(needle: string, before = false) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, place(view, needle, before))));
    },
    type(words: string) {
      for (const letter of words) view.dispatch(view.state.tr.insertText(letter));
    },
    erase: () => view.dispatch(view.state.tr.delete(view.state.selection.from - 1, view.state.selection.from)),
    edit: (change: (tr: Transaction) => Transaction) => view.dispatch(change(view.state.tr)),
    /** The text with "|" at the cursor, a link as [L], a new line as "/". */
    shown: () => around(view, view.state.selection.head),
  };
}
const words = (view: FakeView, from: number, to: number) =>
  view.state.doc.textBetween(from, to, "\n", (leaf) => ({ pageLink: "[L]", hardBreak: "/" })[leaf.type.name] ?? `[${leaf.type.name}]`);
const around = (view: FakeView, at: number) => `${words(view, 0, at)}|${words(view, at, view.state.doc.content.size)}`;
function place(view: FakeView, needle: string, before = false) {
  let found = -1;
  view.state.doc.descendants((node, pos) => {
    const index = found < 0 && node.isText ? node.text!.indexOf(needle) : -1;
    if (index >= 0) found = pos + index + (before ? 0 : needle.length);
  });
  if (found < 0) throw new Error(`No "${needle}"`);
  return found;
}

/** Everybody on one document, with what the web's editors have. */
function together(content: JSONContent[], people = 2) {
  const plugins = getExtensionField<() => Plugin[]>(RemoteCursor, "addProseMirrorPlugins", { name: RemoteCursor.name, options: {} } as never);
  const start = serialized(schema.nodeFromJSON({ type: "doc", content }), 1);
  const server = clone(start, 2);
  const all = Array.from({ length: people }, (_, i) => person(clone(start, 10 + i), [yUndoPlugin(), ...plugins()]));
  for (const one of all) {
    one.doc.on("update", (update: Uint8Array, origin: unknown) => origin !== "server" && one.out.push(update));
    stops.push(() => one.view.destroy());
  }
  /** One change of this person's reaches the server, and is on its way to the others. */
  const send = (one: Person) => {
    const update = one.out.shift();
    if (!update) return;
    Y.applyUpdate(server, update);
    for (const other of all) if (other !== one) other.in.push(update);
  };
  const receive = (one: Person) => {
    const update = one.in.shift();
    if (update) Y.applyUpdate(one.doc, update, "server");
  };
  const settle = () => {
    while (all.some((one) => one.in.length || one.out.length)) for (const one of all) (send(one), receive(one));
    for (const one of all) expect(one.view.state.doc.toJSON()).toEqual(webDoc(server).toJSON());
  };
  return { all, server, send, receive, settle };
}

/** What people put into a line: the "@web" they chose it with, or the key, goes. */
const inline = (written: string, ...nodes: JSONContent[]) => ({
  written,
  put: ({ view, edit }: Person) => {
    const at = place(view, written, true);
    edit((tr) =>
      tr.replaceWith(
        at,
        at + written.length,
        nodes.map((node) => schema.nodeFromJSON(node)),
      ),
    );
  },
});
const kinds = {
  "a key": { ...inline("WEB-1", link()), shown: "[L]" },
  'a link chosen with "@"': { ...inline("@web", link(), text(" ")), shown: "[L] " },
  "a date": { ...inline("@tod", { type: "dateMention", attrs: { id: "1", date: "2026-11-15" } }, text(" ")), shown: "[dateMention] " },
  "an equation": { ...inline("$x$", { type: "mathInline", attrs: { latex: "x" } }), shown: "[mathInline]" },
  "a new line": { ...inline("^", { type: "hardBreak" }), shown: "/" },
};

describe.each(Object.entries(kinds))("%s put into the paragraph", (_name, { written, put, shown }) => {
  it("leaves what is typed behind it whole and in place", () => {
    const { all, send, receive, settle } = together([paragraph(text(`One ${written} two three.`))]);
    const [ann, bob] = all as [Person, Person];
    ann.cursor("three");
    ann.type("ab");
    send(ann);
    receive(bob);
    put(bob);
    ann.type("cd");
    send(bob);
    receive(ann);
    expect(ann.shown()).toBe(`One ${shown} two threeabcd|.`);
    ann.type("ef");
    settle();
    expect(ann.shown()).toBe(`One ${shown} two threeabcdef|.`);
  });

  it("leaves what is typed in the paragraph that it begins whole and in place", () => {
    const { all, settle } = together([paragraph(text(`${written} two three.`))]);
    const [ann, bob] = all as [Person, Person];
    ann.cursor("three");
    ann.type("ab");
    put(bob);
    ann.type("cd");
    settle();
    ann.type("ef");
    settle();
    expect(ann.shown()).toBe(`${shown} two threeabcdef|.`);
  });

  it("leaves what is typed before it alone", () => {
    const { all, settle } = together([paragraph(text(`One ${written} two three.`))]);
    const [ann, bob] = all as [Person, Person];
    ann.cursor("One");
    ann.type("ab");
    put(bob);
    ann.type("cd");
    settle();
    ann.type("ef");
    settle();
    expect(ann.shown()).toBe(`Oneabcdef| ${shown} two three.`);
  });
});

it("holds between two links, at the start of a list item, and with formatting", () => {
  const { all, server, settle } = together([
    paragraph(text("One "), link(), text("WEB-1 two "), text("bold", "bold"), text(" end "), link("item-2"), text(" last")),
    { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("WEB-2 three"))] }] },
  ]);
  const [ann, bob] = all as [Person, Person];
  ann.cursor("bo");
  ann.type("xy");
  inline("WEB-1", link()).put(bob);
  settle();
  expect(ann.shown()).toContain("One [L][L] two boxy|ld end [L] last");
  ann.type("z");
  expect(webDoc(ann.doc).firstChild!.child(4).toJSON()).toEqual(text("boxyzld", "bold"));
  ann.cursor("thr");
  ann.type("xy");
  inline("WEB-2", link()).put(bob);
  settle();
  expect(ann.shown()).toContain("[L] thrxy|ee");
  expect(webDoc(server).textContent).toBe(ann.view.state.doc.textContent);
});

it("writes nothing for somebody who hasn't typed", () => {
  const { all, send, receive, settle } = together([paragraph(text("One WEB-1 two."))], 3);
  const [ann, bob, cat] = all as [Person, Person, Person];
  cat.cursor("two");
  ann.cursor("two");
  ann.type("ab#");
  while (ann.out.length) send(ann);
  while (bob.in.length) receive(bob);
  ann.erase();
  inline("WEB-1", link()).put(bob);
  settle();
  expect(cat.doc.store.clients.has(cat.doc.clientID)).toBe(false);
  expect(cat.shown()).toBe("One [L] two|ab.");
  expect(ann.shown()).toBe("One [L] twoab|.");
});

it("keeps the formatting of what goes along", () => {
  const { all, server, settle } = together([paragraph(text("One WEB-1 two "), text("bold", "bold"), text(" end"))]);
  const [ann, bob] = all as [Person, Person];
  ann.cursor("bo");
  ann.type("xy");
  ann.cursor("en");
  ann.type("q");
  inline("WEB-1", link()).put(bob);
  settle();
  expect(webDoc(server).firstChild!.toJSON().content.slice(2)).toEqual([
    { type: "text", text: " two " },
    text("boxyld", "bold"),
    { type: "text", text: " enqd" },
  ]);
  expect(ann.shown()).toBe("One [L] two boxyld enq|d");
});

it("keeps selected text selected", () => {
  const { all, settle } = together([paragraph(text("One WEB-1 two three four"))]);
  const [ann, bob] = all as [Person, Person];
  ann.edit((tr) => tr.setSelection(TextSelection.create(tr.doc, place(ann.view, "three"), place(ann.view, "two", true))));
  inline("WEB-1", link()).put(bob);
  settle();
  const { from, to, anchor, head } = ann.view.state.selection;
  expect(words(ann.view, from, to)).toBe("two three");
  expect(anchor).toBeGreaterThan(head);
});

it("undoes what went along in one step with what was typed before it, and brings it back", () => {
  const { all, settle } = together([paragraph(text("One WEB-1 two."))]);
  const [ann, bob] = all as [Person, Person];
  ann.cursor("two");
  ann.type("abc");
  inline("WEB-1", link()).put(bob);
  settle();
  ann.type("d");
  undo(ann.view.state);
  settle();
  expect(bob.shown()).toContain("[L] two.");
  redo(ann.view.state);
  settle();
  expect(ann.view.state.doc.textContent).toBe("One  twoabcd.");
});

it("stays in place when the link is taken back, and made again", () => {
  const { all, settle } = together([paragraph(text("One WEB-1 two three."))]);
  const [ann, bob] = all as [Person, Person];
  ann.cursor("two");
  ann.type("ab");
  inline("WEB-1", link()).put(bob);
  settle();
  ann.type("cd");
  settle();
  ann.type("ef");
  undo(bob.view.state);
  ann.type("gh");
  settle();
  expect(ann.shown()).toBe("One WEB-1 twoabcdefgh| three.");
  // Somebody's next letter there makes one text of the two.
  ann.type("ij");
  bob.cursor("WEB-1");
  bob.type("!");
  settle();
  expect(ann.shown()).toBe("One WEB-1! twoabcdefghij| three.");
  undo(bob.view.state);
  settle();
  redo(bob.view.state);
  ann.type("k");
  settle();
  expect(ann.shown()).toBe("One WEB-1! twoabcdefghijk| three.");
});

it("leaves a text alone that was changed and got a link behind it, after a time without connection", () => {
  const { all, server } = together([paragraph(text("One two three"))]);
  const [ann, bob] = all as [Person, Person];
  ann.cursor("One ");
  ann.type("ab");
  while (ann.out.length) Y.applyUpdate(bob.doc, ann.out.shift()!, "server");
  Y.applyUpdate(server, Y.encodeStateAsUpdate(bob.doc));
  bob.edit((tr) => tr.delete(place(bob.view, "One", true), place(bob.view, "One")));
  bob.edit((tr) => tr.insert(tr.doc.content.size - 1, [schema.nodeFromJSON(link()), schema.text("!")]));
  // All at once.
  Y.applyUpdate(ann.doc, Y.encodeStateAsUpdate(bob.doc, Y.encodeStateVector(ann.doc)), "server");
  expect(ann.shown()).toBe(" ab|two three[L]!");
});

it("goes for a link made in the iPad's editor too", () => {
  const { all, server, settle } = together([paragraph(text("One WEB-1 two three."))], 1);
  const [ann] = all as [Person];
  const pad = clone(server, 50);
  const model = bindDocument(pad.getXmlFragment("default"));
  ann.cursor("three");
  ann.type("ab");
  const { revision, blocks } = model.project();
  const block = blocks[0]!.ref;
  const range = { from: { block, offset: 4 }, to: { block, offset: 9 } };
  const result = model.apply({ type: "insertInline", range, name: "pageLink", attrs: { pageId: "item-1" } }, revision);
  expect(result).toMatchObject({ ok: true });
  const update = Y.encodeStateAsUpdate(pad);
  Y.applyUpdate(server, update);
  ann.in.push(update);
  settle();
  expect(ann.shown()).toBe("One [L] two threeab|.");
});

it.each([
  ["three people who type and erase while one of them makes a link", 2, false],
  ["two people when the link is taken back", 1, true],
])("keeps every letter of %s, however late it all arrives", (_what, typists, takenBack) => {
  let seed = 11;
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  for (let round = 0; round < 200; round++) {
    const start = random(2) ? "" : "Zero ";
    const { all, send, receive, settle } = together([paragraph(text(`${start}@ one two three four five`))], typists + 1);
    const [bob, ...others] = all as [Person, ...Person[]];
    const makeLink = () => inline("@", link()).put(bob);
    if (takenBack) (makeLink(), settle());
    const places = ["one", "three", "five"].sort(() => random(3) - 1);
    const typed = others.map(() => "");
    others.forEach((one, i) => one.cursor(places[i]!));
    const moment = random(30);
    for (let step = 0; step < 60; step++) {
      if (step === moment) (takenBack ? () => undo(bob.view.state) : makeLink)();
      const i = random(typists);
      const one = others[i]!;
      if (random(3)) {
        const letter = String.fromCharCode(0x4e00 + step);
        one.type(letter);
        typed[i] += letter;
        // Mistyped, and put right.
        if (!random(6)) (one.type("#"), random(2) && send(one), one.erase());
      }
      for (const each of all) (random(3) && send(each), random(3) && receive(each));
    }
    settle();
    let wanted = `${start}${takenBack ? "@" : "[L]"} one two three four five`;
    others.forEach((_, i) => (wanted = wanted.replace(places[i]!, places[i]! + typed[i])));
    expect(bob.shown().replace("|", ""), `round ${round}`).toBe(wanted);
    others.forEach((one, i) =>
      expect(
        one
          .shown()
          .split("|")[0]!
          .endsWith(places[i]! + typed[i]),
        `cursor ${i}, round ${round}`,
      ).toBe(true),
    );
  }
});

it("writes a link at the start of a text as the binding does", () => {
  const { all, server, settle } = together([paragraph(text("WEB-1 two"))]);
  inline("WEB-1", link()).put(all[0]!);
  settle();
  expect(wire(server.getXmlFragment("default"))).toEqual(wire(serialized(webDoc(server), 9).getXmlFragment("default")));
});
