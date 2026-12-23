import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { storedBeyond, withoutHeldDeletions } from "../../../src/document/edit/access";
import { openTracked } from "../../../src/document/edit/moves";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { appendDocumentUpdate } from "../../../src/storage";
import { refuse } from "./fake-server";
import { author, paragraphs, world } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * The single conditions behind set-aside rows (the README, "Set-aside rows"): which deletions leave the iPad while
 * something waits, and when the server's state is read. `torn-moves.test.ts` and `torn-again.test.ts` have the cases
 * they are for.
 */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const INCOMPLETE = { status: "open", readOnly: "incomplete" };
const EDITABLE = { status: "open", readOnly: null };
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;

/** One change of a document, as one update. */
function change(doc: Y.Doc, run: () => void) {
  const vector = Y.encodeStateVector(doc);
  doc.transact(run);
  return Y.encodeStateAsUpdate(doc, vector);
}

describe("an update without the deletions of text the server holds", () => {
  it.each([
    ["holds none of the text", undefined, "aef"],
    ["holds a part of what is deleted", 3, "abcef"],
    ["holds all of it", 6, "abcdef"],
  ] as const)("when the server %s", (_, held, expected) => {
    // Without garbage collection the update says only in its delete set what is deleted, as the function reads it.
    const doc = new Y.Doc({ gc: false });
    doc.getText("t").insert(0, "abcdef");
    doc.getText("t").delete(1, 3);
    const update = withoutHeldDeletions(Y.encodeStateAsUpdate(doc), new Map(held === undefined ? [] : [[doc.clientID, held]]));
    const other = new Y.Doc();
    Y.applyUpdate(other, update);
    expect(other.getText("t").toString()).toBe(expected);
    doc.destroy();
    other.destroy();
  });
});

describe("what the sender's repair sends of a deletion the server lost", () => {
  /** "alpha", "bravo" and what browsers did next: a word more, "bravo" cut, and pasted behind "unsaved". */
  async function stored(rows: ("extra" | "cut" | "paste" | "gone")[], server: ("unsaved" | "paste")[]) {
    const [web, other] = [author(), author()];
    web.append("alpha");
    web.append("bravo");
    const body = web.state();
    other.receive(body);
    const updates = {
      unsaved: other.append("unsaved"),
      paste: other.extend(2, " bravo"),
      gone: change(other.doc, () => textAt(other.doc, 2).delete(0, "unsaved".length)),
      extra: web.insert(0, "alpha".length, " extra"),
      cut: change(web.doc, () => textAt(web.doc, 1).delete(0, "bravo".length)),
    };
    web.destroy();
    other.destroy();
    const w = await world(cleanup);
    w.server.web("p", body);
    const d = await w.launch();
    await d.download();
    await d.replica.write(function* (tx) {
      for (const name of rows) yield* appendDocumentUpdate(tx, { pageId: "p", operationId: w.newId(), bytes: updates[name], origin: "remote" });
    });
    for (const name of server) w.server.web("p", updates[name]);
    const repair = await d.replica.readSnapshot((tx) => storedBeyond(tx, "p", w.server.snapshot("p").update));
    w.server.web("p", repair!);
    return paragraphs(w.server.doc("p"));
  }

  it("goes when nothing waits", async () => {
    expect(await stored(["extra", "cut"], [])).toEqual(["alpha extra", ""]);
  });
  it("stays when a stored row waits", async () => {
    expect(await stored(["extra", "cut", "paste"], [])).toEqual(["alpha extra", "bravo"]);
  });
  it("stays when a stored row waits that only deletes", async () => {
    expect(await stored(["extra", "cut", "gone"], [])).toEqual(["alpha extra", "bravo"]);
  });
  it("stays when a change waits on the server", async () => {
    expect(await stored(["extra", "cut"], ["paste"])).toEqual(["alpha extra", "bravo"]);
  });
  it("stays when the server has what the stored row waits for: the text shows twice until the page is compared again", async () => {
    expect(await stored(["extra", "cut", "paste"], ["unsaved"])).toEqual(["alpha extra", "bravo", "unsaved bravo"]);
  });
});

it("a set-aside row's deletion counts only for the text the iPad holds", () => {
  const web = author();
  web.append("alpha");
  web.append("bra");
  const body = web.state();
  web.extend(1, "vo");
  const row = change(web.doc, () => textAt(web.doc, 1).delete(0, "bravo".length));
  web.destroy();
  const { doc, tracker, known, aside } = openTracked(body, [{ sequence: 1, bytes: row, origin: "remote", acknowledged: 1, server: false }]);
  expect(aside).toHaveLength(1);
  expect(paragraphs(doc)).toEqual(["alpha", ""]);
  // Otherwise the page would wait for the server to delete text it does not have.
  expect(Y.equalSnapshots(known!, Y.snapshot(doc))).toBe(true);
  tracker.destroy();
  doc.destroy();
});

describe("reads while rows are set aside", () => {
  /** A page of `first` where a browser moved "bravo" behind "unsaved", and the server then lost both. */
  async function lostMove(first: string[], strict = false) {
    const w = await world(cleanup, undefined, { strict });
    const peer = new Y.Doc();
    writeContent(
      peer.getXmlFragment(DOCUMENT_FIELD),
      first.map((value) => content.paragraph(null, value)),
    );
    w.server.web("p", Y.encodeStateAsUpdate(peer));
    peer.destroy();
    const d = await w.launch();
    const pull = async () => {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    };
    const browser = () => {
      const one = author();
      cleanup.push(async () => one.destroy());
      one.receive(w.server.snapshot("p").update);
      return one;
    };
    const before = w.server.snapshot("p").update;
    const [web, other] = [browser(), browser()];
    const [source, target] = [web.append("bravo"), other.append("unsaved")];
    w.server.web("p", target);
    w.server.web("p", source);
    await d.download();
    const pane = d.open();
    await d.settle();
    other.receive(source);
    const [from, to] = ["bravo", "unsaved"].map((value) => paragraphs(other.doc).indexOf(value)) as [number, number];
    w.server.web(
      "p",
      change(other.doc, () => {
        textAt(other.doc, from).delete(0, "bravo".length);
        textAt(other.doc, to).insert("unsaved".length, " bravo");
      }),
    );
    await pull();
    w.fault.changes = w.fault.snapshot = failing;
    w.server.restore("p", before);
    w.server.receipts.clear();
    await d.download();
    await d.settle();
    pane.close();
    await d.settle();
    w.fault.changes = w.fault.snapshot = undefined;
    return {
      w,
      d,
      pull,
      browser,
      sendSource: () => w.server.web("p", source),
      state: () => d.sessions.session("p")?.state,
      text: () => paragraphs(w.server.doc("p")),
      sends: async () => {
        d.drafts.sender.resume();
        await d.send();
      },
      /** The session's reads of the server's state, and the sender's before a send. */
      pulls: () => w.log.filter(({ kind }) => kind === "snapshot").length,
      moveReads: () => w.reads.filter(({ kind }) => kind === "moves").length,
    };
  }

  it("a page that waits for the rest of a move reads nothing while the server does not change", async () => {
    const { d, pull, sendSource, state, pulls } = await lostMove(["alpha"]);
    d.open();
    await d.settle();
    await pull();
    sendSource();
    await pull();
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    const before = pulls();
    for (let i = 0; i < 5; i++) await pull();
    expect(pulls()).toBe(before);
    expect(state()).toEqual(INCOMPLETE);
  });

  it.each([
    ["while a move may be torn", false],
    ["with the page closed", true],
  ])("the person's own move goes without a read before it %s", async (_, closed) => {
    const { w, d, pull, sendSource, state, sends, text, moveReads } = await lostMove(["alpha"]);
    const pane = d.open();
    await d.settle();
    await pull();
    expect(state()).toEqual(EDITABLE);
    w.fault.send = failing;
    expect(pane.edit({ type: "split", at: { block: pane.view!.blocks[0]!.ref, offset: 2 } }).status).toBe("applied");
    await d.settle();
    if (closed) pane.close();
    else sendSource();
    await pull();
    if (!closed) expect(state()).toEqual(INCOMPLETE);
    const before = moveReads();
    // Its sends keep failing for longer than a read counts as fresh.
    for (let i = 0; i < 3; i++) await pull();
    w.fault.send = undefined;
    await sends();
    // Nothing is repaired on such a page, so there is nothing to read for.
    expect(text()).toEqual(closed ? ["al", "pha"] : ["al", "pha", "bravo"]);
    expect(moveReads()).toBe(before);
  });
});
