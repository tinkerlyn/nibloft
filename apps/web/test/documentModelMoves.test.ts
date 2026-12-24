import { type Node as PMNode } from "@tiptap/pm/model";
import { type EditorState } from "@tiptap/pm/state";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { MoveTracker } from "../../../packages/document-model/src/index";
import { apply, bindDocument, clone, schema, serialized, webPeer, type FakeView } from "./documentModelHarness";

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
/** The iPad reads the server and repairs against what it read. */
function read(ipad: Ipad, server: Y.Doc) {
  send(server, ipad.doc);
  ipad.tracker.repair(Y.snapshot(server));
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

describe("the paragraph the browser joins text into is gone on the server: the browser's copy arrives collected", () => {
  /** "Alpha", "ab", the source, "Omega". The iPad joins the source into the paragraph before it; so does the browser, or it deletes it. */
  function scene(source: PMNode, removed: boolean) {
    const origin = serialized(docOf(p("Alpha"), p("ab"), source, p("Omega")), 1);
    const server = clone(origin, 2);
    const webDoc = clone(origin, 3);
    const view = webPeer(webDoc);
    const ipad = ipadOf(origin);
    read(ipad, server);
    const ref = (index: number) => ipad.model.project().blocks[index]!.ref;
    if (removed) {
      expect(apply(ipad.model, { type: "deleteBlock", block: ref(1) })).toMatchObject({ ok: true });
      send(ipad.doc, server);
      read(ipad, server);
    }
    const at = removed ? 1 : 2;
    expect(apply(ipad.model, { type: "joinBlocks", block: ref(at - 1), next: ref(at) })).toMatchObject({ ok: true });
    const start = endOf(view.state, 1) + 1;
    return {
      server,
      view,
      ipad,
      join: () => view.dispatch(view.state.tr.join(start)),
      remove: () => view.dispatch(view.state.tr.delete(start, start + view.state.doc.child(2).nodeSize)),
      /** Typed into the last paragraph and that paragraph deleted, unread: the server collects the typing. */
      collect: () => {
        view.dispatch(view.state.tr.insertText(" tmp", endOf(view.state, 3)));
        view.dispatch(view.state.tr.delete(endOf(view.state, 2) + 1, view.state.doc.content.size));
      },
      finish: () => {
        send(webDoc, server);
        const shown = textOf(server);
        read(ipad, server);
        send(ipad.doc, server);
        send(server, webDoc);
        const end = agree(view, server, ipad);
        view.destroy();
        return { shown, end };
      },
    };
  }
  const bold = schema.node("paragraph", null, [schema.text("Beta "), schema.text("bold", [schema.marks.bold!.create()]), schema.text(" line")]);

  for (const [name, source, text] of [
    ["three letters", p("XYZ"), "XYZ"],
    ["a sentence with a bold word", bold, "Beta bold line"],
  ] as const) {
    test(`${name}: the iPad had removed that paragraph, the server shows the text nowhere, and the iPad's copy stays`, () => {
      const { join, finish } = scene(source, true);
      join();
      expect(finish()).toEqual({ shown: ["Alpha", "Omega"], end: [`Alpha${text}`, "Omega"] });
    });

    test(`${name}: joined into a paragraph that is there, while other text of the browser arrives collected: once, in the browser's`, () => {
      const { join, collect, finish } = scene(source, false);
      collect();
      join();
      expect(finish()).toEqual({ shown: ["Alpha", `ab${text}`], end: ["Alpha", `ab${text}`] });
    });

    test(`${name}: the browser deletes the paragraph and nothing arrives collected: delete wins`, () => {
      const { remove, finish } = scene(source, false);
      remove();
      expect(finish()).toEqual({ shown: ["Alpha", "ab", "Omega"], end: ["Alpha", "ab", "Omega"] });
    });
  }
});

// Joining paragraphs around a hard break, y-tiptap keeps the second one and writes the first one's text into it; so does
// the iPad, as the web does. The iPad puts the first paragraph back (the model's moves.putback.test.ts); the web has no
// move tracker, and two browsers still lose it (the editor README, "What remains").
describe("a join into the page's first paragraph of one with a hard break, which another editor removes before it reads the join", () => {
  const source = schema.node("paragraph", null, [schema.text("Beta line"), schema.node("hardBreak"), schema.text("second line")]);

  for (const joiner of ["another browser", "the iPad"] as const) {
    const ending = joiner === "the iPad" ? "nobody deleted, is put back" : "nobody deleted, goes too";
    test(`joined by ${joiner}: the first paragraph's text, which ${ending}`, () => {
      const origin = serialized(docOf(p("Alpha"), source, p("Omega")), 1);
      const server = clone(origin, 2);
      const removingDoc = clone(origin, 3);
      const removing = webPeer(removingDoc);
      const joined = joiner === "the iPad" ? ipadOf(origin) : undefined;
      const joiningDoc = joined?.doc ?? clone(origin, 4);
      const joining = joined ? undefined : webPeer(joiningDoc);
      const between = endOf(removing.state, 0) + 1;
      if (joined) {
        read(joined, server);
        const [first, second] = joined.model.project().blocks;
        expect(apply(joined.model, { type: "joinBlocks", block: first!.ref, next: second!.ref })).toMatchObject({ ok: true });
      } else joining!.dispatch(joining!.state.tr.join(between));
      expect(textOf(joiningDoc)).toEqual(["AlphaBeta linesecond line", "Omega"]);
      removing.dispatch(removing.state.tr.delete(between, between + removing.state.doc.child(1).nodeSize));
      expect(textOf(removingDoc)).toEqual(["Alpha", "Omega"]);
      send(removingDoc, server);
      if (joined) read(joined, server);
      else send(server, joiningDoc);
      send(joiningDoc, server);
      send(server, removingDoc);
      // Wanted for two browsers as well: ["Alpha", "Omega"].
      const page = joined ? ["Alpha", "Omega"] : ["Omega"];
      expect([server, joiningDoc, removingDoc].map(textOf)).toEqual([page, page, page]);
      joining?.destroy();
      removing.destroy();
    });
  }
});
