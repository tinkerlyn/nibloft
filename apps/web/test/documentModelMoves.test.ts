import { type Node as PMNode } from "@tiptap/pm/model";
import { type EditorState } from "@tiptap/pm/state";
import { undo, yUndoPlugin, yUndoPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { MoveTracker, type RepairOptions } from "../../../packages/document-model/src/index";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

/**
 * The iPad's repair of edits that move text (packages/document-model/src/moves.ts) against the web's real binding:
 * the browser is y-tiptap's sync plugin on a ProseMirror state, the server a document that collects garbage, the iPad
 * the model and a `MoveTracker` on a document that keeps deleted content. Each scenario runs the deliveries in every
 * order that matters and checks that every replica shows the same text, with nothing duplicated and nothing the
 * server held lost.
 */

const p = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const docOf = (...nodes: PMNode[]) => schema.node("doc", null, nodes);

function ipadOf(source: Y.Doc, clientID = 900) {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientID;
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  const tracker = new MoveTracker(doc);
  const model = bindDocument(doc.getXmlFragment("default"));
  return { doc, tracker, model };
}
type Ipad = ReturnType<typeof ipadOf>;

/** What `to` lacks of `from`, applied. */
const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
/** The iPad reads the server and repairs against what it read; plain sends unless `options` asks for more. */
function read(ipad: Ipad, server: Y.Doc, options: RepairOptions = {}) {
  send(server, ipad.doc);
  ipad.tracker.repair(Y.snapshot(server), options);
}
const textOf = (doc: Y.Doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((node) =>
      (node as Y.XmlElement)
        .toArray()
        .map((child) => (child instanceof Y.XmlText ? child.toString().replace(/<[^>]+>/g, "") : ""))
        .join(""),
    );
const blocksOf = (state: EditorState) => {
  const blocks: string[] = [];
  state.doc.forEach((node) => blocks.push(node.textContent));
  return blocks;
};
/** The browser, the server and the iPad show the same blocks. */
function agree(view: FakeView, server: Y.Doc, ipad: Ipad) {
  const shown = textOf(server);
  expect(textOf(ipad.doc)).toEqual(shown);
  expect(blocksOf(view.state).filter(Boolean)).toEqual(shown.filter(Boolean));
  return shown;
}
const endOf = (state: EditorState, index: number) => {
  let pos = 0;
  for (let i = 0; i <= index; i++) pos += state.doc.child(i).nodeSize;
  return pos - 1;
};

describe("a join on the iPad while the browser types at the end of the joined paragraph", () => {
  type Step = "save" | "read" | "send";
  // The browser saves its typing; the iPad reads the server (and repairs); the iPad sends. The read comes before the
  // send, as the sender does it; the browser receives everything at the end.
  const orders: { steps: Step[]; blocks: string[] }[] = [
    // The read finds the typing: it is rescued into the joined paragraph, where it was typed.
    { steps: ["save", "read", "send"], blocks: ["Alpha lineBeta line wjoinlost"] },
    // Saved after the iPad's read: the window that remains, the same as the web's own join (the README, "What remains").
    { steps: ["read", "save", "send"], blocks: ["Alpha lineBeta line"] },
    { steps: ["read", "send", "save"], blocks: ["Alpha lineBeta line"] },
  ];
  for (const { steps, blocks } of orders) {
    test(steps.join(", "), () => {
      const base = serialized(docOf(p("Alpha line"), p("Beta line")), 1);
      const server = clone(base, 2);
      const webDoc = clone(base, 3);
      const view = webPeer(webDoc);
      const ipad = ipadOf(base);
      const [first, second] = ipad.model.project().blocks;
      expect(apply(ipad.model, { type: "joinBlocks", block: first!.ref, next: second!.ref })).toMatchObject({ ok: true });
      view.dispatch(view.state.tr.insertText(" wjoinlost", endOf(view.state, 1)));
      for (const step of steps) {
        if (step === "save") send(webDoc, server);
        else if (step === "read") read(ipad, server);
        else send(ipad.doc, server);
      }
      read(ipad, server);
      send(ipad.doc, server);
      send(server, webDoc);
      expect(agree(view, server, ipad)).toEqual(blocks);
      view.destroy();
    });
  }
});

/** A paragraph of two text nodes, the first written by `first`, the second by `second`, as concurrent typing leaves it. */
function twoNodes(firstText: string, secondText: string, second: number) {
  const base = new Y.Doc();
  base.clientID = 1;
  const paragraph = new Y.XmlElement("paragraph");
  base.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText(firstText)]);
  const writer = clone(base, second);
  (writer.getXmlFragment("default").get(0) as Y.XmlElement).insert(1, [new Y.XmlText(secondText)]);
  send(writer, base);
  return base;
}

describe("Enter on the iPad in a paragraph of two text nodes while the browser types at its end", () => {
  // The browser's node "wqy" first, the iPad's "iqxk" second: y-tiptap rewrites the paragraph when it types, copying
  // the second node into its own and deleting it.
  // Sent before the read, Enter inside the iPad's node moves "xk" while the browser copies it: both copies reach the
  // server before either side sees the other's. The sender reads before it sends a move, so only a read that failed or
  // came too early leaves this (the README, "What remains").
  const twice = { offset: 5, readFirst: false, token: "xk" };
  for (const offset of [3, 5]) {
    for (const readFirst of [true, false]) {
      const duplicated = offset === twice.offset && readFirst === twice.readFirst ? twice.token : undefined;
      test(`Enter after ${offset} units, ${readFirst ? "read before the send" : "sent before the read"}: ${duplicated ? `"${duplicated}" twice (the window)` : "each character once"}`, () => {
        const base = twoNodes("wqy", "iqxk", 900);
        const server = clone(base, 2);
        const webDoc = clone(base, 3);
        const view = webPeer(webDoc);
        const ipad = ipadOf(base);
        const [block] = ipad.model.project().blocks;
        expect(apply(ipad.model, { type: "splitBlock", block: block!.ref, offset })).toMatchObject({ ok: true });
        view.dispatch(view.state.tr.insertText("wend", endOf(view.state, 0)));
        send(webDoc, server);
        if (readFirst) read(ipad, server);
        send(ipad.doc, server);
        read(ipad, server);
        send(ipad.doc, server);
        send(server, webDoc);
        const shown = agree(view, server, ipad).join("\n");
        for (const token of ["wqy", "iq", "xk", "wend"]) expect(shown.split(token).length - 1, `${token} in ${shown}`).toBe(token === duplicated ? 2 : 1);
        view.destroy();
      });
    }
  }
});

describe("typing on the iPad into a text node the browser merges away", () => {
  for (const readFirst of [true, false]) {
    test(`${readFirst ? "read before the send: the typing follows the browser's copy, after x and y" : "sent before the read: the server holds the typing inside the merged node, and it stays lost, as on main"}`, () => {
      // The iPad and the browser type into one empty paragraph at once; the browser's client ID is the larger, so its
      // node comes second. When the browser draws the iPad's node, y-tiptap's `mergeNextYText` moves its own node's text
      // into the iPad's and deletes its node.
      const base = new Y.Doc();
      base.clientID = 1;
      base.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
      const server = clone(base, 2);
      const ipad = ipadOf(base, 2);
      const webDoc = clone(base, 900);
      const view = webPeer(webDoc);
      const start = { block: ipad.model.project().blocks[0]!.ref, offset: 0 };
      expect(apply(ipad.model, { type: "replaceText", range: { from: start, to: start }, text: "iqx" })).toMatchObject({ ok: true });
      view.dispatch(view.state.tr.insertText("wqy", 1));
      send(webDoc, server);
      read(ipad, server);
      send(ipad.doc, server);
      send(server, webDoc);
      view.dispatch(view.state.tr);
      expect((webDoc.getXmlFragment("default").get(0) as Y.XmlElement).length).toBe(1);
      send(webDoc, server);
      expect((ipad.doc.getXmlFragment("default").get(0) as Y.XmlElement).length).toBe(2);
      const [block] = ipad.model.project().blocks;
      const end = { block: block!.ref, offset: 6 };
      expect(apply(ipad.model, { type: "replaceText", range: { from: end, to: end }, text: "izafter" })).toMatchObject({ ok: true });
      if (readFirst) read(ipad, server);
      send(ipad.doc, server);
      read(ipad, server);
      send(ipad.doc, server);
      send(server, webDoc);
      // Sent first, the typing reached the server inside a node it had deleted: held text never follows (delete wins).
      expect(agree(view, server, ipad)).toEqual([readFirst ? "iqxwqyizafter" : "iqxwqy"]);
      view.destroy();
    });
  }
});

describe("Enter in the browser before the iPad's unsent typing", () => {
  // y-tiptap's Enter keeps the paragraph and its text node, deletes the characters after the caret from it and writes
  // them into a new paragraph. Where the page's sends are strict, the iPad's typing follows the text it was typed after
  // while the server does not hold it; with plain sends it stays where Yjs puts it, as between two browsers.
  const cases = [
    {
      label: "typing at the end",
      at: 18,
      typed: " ilateenter",
      caret: 5,
      read: ["Gamma", " first second ilateenter"],
      sent: ["Gamma ilateenter", " first second"],
    },
    { label: "typing inside the half that moves", at: 11, typed: " XX", caret: 5, read: ["Gamma", " first XX second"], sent: ["Gamma XX", " first second"] },
    { label: "typing before the caret", at: 5, typed: "Q", caret: 5, read: ["GammaQ", " first second"], sent: ["GammaQ", " first second"] },
  ];
  for (const { label, at, typed, caret, read: afterRead, sent } of cases) {
    for (const [readFirst, strict] of [
      [true, true],
      [false, true],
      [true, false],
    ] as const) {
      const expected = readFirst && strict ? afterRead : sent;
      const when = !strict
        ? "plain sends, read before the send (stays where Yjs puts it)"
        : readFirst
          ? "strict sends, read before the send"
          : "strict sends, sent before the read (held where the server put it, as between two browsers)";
      test(`${label}, ${when}: ${JSON.stringify(expected)}`, () => {
        const base = serialized(docOf(p("Gamma first second")), 1);
        const server = clone(base, 2);
        const webDoc = clone(base, 3);
        const view = webPeer(webDoc);
        const ipad = ipadOf(base);
        const [block] = ipad.model.project().blocks;
        const where = { block: block!.ref, offset: at };
        expect(apply(ipad.model, { type: "replaceText", range: { from: where, to: where }, text: typed })).toMatchObject({ ok: true });
        view.dispatch(enter(view.state, 1 + caret)!);
        send(webDoc, server);
        const options = { follow: strict };
        if (readFirst) read(ipad, server, options);
        send(ipad.doc, server);
        read(ipad, server, options);
        send(ipad.doc, server);
        send(server, webDoc);
        expect(agree(view, server, ipad)).toEqual(expected);
        view.destroy();
      });
    }
  }
});

describe("the browser undoes its Enter (y-tiptap's undo) after the iPad's typing followed it", () => {
  // Not yet supported (the editor README): the undo writes the moved text back into the first paragraph as new
  // characters and deletes its own copy, and y-tiptap's undo keeps a paragraph that holds another device's text. Nothing
  // is lost; the typing stays in that paragraph, where `main` has it at the end of the restored one.
  function setup() {
    const base = serialized(docOf(p("Gamma first second")), 1);
    const server = clone(base, 2);
    const webDoc = clone(base, 3);
    const view = webPeer(webDoc, [yUndoPlugin()]);
    const ipad = ipadOf(base);
    const [block] = ipad.model.project().blocks;
    const where = { block: block!.ref, offset: 18 };
    expect(apply(ipad.model, { type: "replaceText", range: { from: where, to: where }, text: " ilateenter" })).toMatchObject({ ok: true });
    view.dispatch(enter(view.state, 6)!);
    send(webDoc, server);
    return { server, webDoc, view, ipad };
  }
  const undoEnter = (view: FakeView) => {
    // A new undo step, as after y-tiptap's capture time.
    yUndoPluginKey.getState(view.state)!.undoManager.stopCapturing();
    expect(undo(view.state)).toBe(true);
  };

  test("the follow sent and seen by the browser, then undone there: the typing ends in a paragraph of its own", () => {
    const { server, webDoc, view, ipad } = setup();
    read(ipad, server, { follow: true });
    expect(textOf(ipad.doc)).toEqual(["Gamma", " first second ilateenter"]);
    send(ipad.doc, server);
    send(server, webDoc);
    expect(blocksOf(view.state)).toEqual(["Gamma", " first second ilateenter"]);
    undoEnter(view);
    send(webDoc, server);
    read(ipad, server, { follow: true });
    send(ipad.doc, server);
    send(server, webDoc);
    expect(agree(view, server, ipad)).toEqual(["Gamma first second", " ilateenter"]);
    view.destroy();
  });

  test("plain sends: the typing stayed where Yjs put it, and the undo leaves it at the end of the restored paragraph", () => {
    const { server, webDoc, view, ipad } = setup();
    read(ipad, server);
    expect(textOf(ipad.doc)).toEqual(["Gamma ilateenter", " first second"]);
    send(ipad.doc, server);
    send(server, webDoc);
    undoEnter(view);
    send(webDoc, server);
    read(ipad, server);
    send(ipad.doc, server);
    send(server, webDoc);
    expect(agree(view, server, ipad)).toEqual(["Gamma first second ilateenter"]);
    view.destroy();
  });

  test("undone before the browser saw the follow, still unsent: the typing follows the undo's copy back to the end", () => {
    const { server, webDoc, view, ipad } = setup();
    read(ipad, server, { follow: true });
    undoEnter(view);
    send(webDoc, server);
    read(ipad, server, { follow: true });
    send(ipad.doc, server);
    send(server, webDoc);
    expect(agree(view, server, ipad)).toEqual(["Gamma first second ilateenter"]);
    view.destroy();
  });
});
