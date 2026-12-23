import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import type { SendContext } from "../../../src/document/edit/send";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Moves whose insertion waits in a row set aside (the README, "Set-aside rows"), where the deletion is of the person's
 * own typing, the server loses state twice, typing was accepted before the page became read-only, or a read is older
 * than the body the iPad downloaded meanwhile. `torn-moves.test.ts` has the plain cases.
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

async function start(first: string[], strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    first.map((value) => content.paragraph(null, value)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  await d.download();
  const pull = async () => {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  return {
    w,
    d,
    pull,
    text: () => paragraphs(w.server.doc("p")),
    state: () => d.sessions.session("p")?.state,
    browser() {
      const one = author();
      cleanup.push(async () => one.destroy());
      one.receive(w.server.snapshot("p").update);
      return one;
    },
    /** One browser change, saved as one update. */
    change(one: ReturnType<typeof author>, run: (doc: Y.Doc) => void) {
      const vector = Y.encodeStateVector(one.doc);
      one.doc.transact(() => run(one.doc));
      w.server.web("p", Y.encodeStateAsUpdate(one.doc, vector));
    },
    async rounds(count = 5) {
      for (let i = 0; i < count; i++) {
        d.drafts.sender.resume();
        await d.send();
        await pull();
      }
    },
    /** The server goes back to `state`, and the iPad gets that page while it cannot ask for changes, with it closed. */
    async lose(pane: TestPane, state: Uint8Array) {
      w.fault.changes = w.fault.snapshot = failing;
      w.server.restore("p", state);
      w.server.receipts.clear();
      await d.download();
      await d.settle();
      pane.close();
      await d.settle();
      w.fault.changes = w.fault.snapshot = undefined;
    },
  };
}
const opened = async (d: Launch) => {
  const pane = d.open();
  await d.settle();
  return pane;
};

/** "bravo" and "unsaved" are two browsers' paragraphs behind `first`; "bravo" was moved behind "unsaved", and all of it was lost. */
async function lostMove(first: string[], strict: boolean) {
  const page = await start(first, strict);
  const { w, d, pull, browser, change, lose } = page;
  const before = w.server.snapshot("p").update;
  const [web, other] = [browser(), browser()];
  const [source, target] = [web.append("bravo"), other.append("unsaved")];
  w.server.web("p", target);
  w.server.web("p", source);
  await d.download();
  const pane = await opened(d);
  other.receive(source);
  const [from, to] = ["bravo", "unsaved"].map((value) => paragraphs(other.doc).indexOf(value)) as [number, number];
  change(other, (doc) => {
    textAt(doc, from).delete(0, "bravo".length);
    textAt(doc, to).insert("unsaved".length, " bravo");
  });
  await pull();
  await lose(pane, before);
  return { ...page, sendSource: () => w.server.web("p", source) };
}

describe.each([false, true])("half of a move stays on the iPad (strict sends: %s)", (strict) => {
  it("when a browser moved the person's own typing, which the server took without its reply arriving", async () => {
    const { w, d, pull, text, state, browser, change, rounds, lose } = await start(["alpha", ""], strict);
    const before = w.server.snapshot("p").update;
    let pane = await opened(d);
    const web = browser();
    w.server.web("p", web.append("unsaved"));
    // In the page's body, not in a row: once the server lacks it, the iPad has the paragraph nowhere.
    await d.download();
    await d.settle();
    w.fault.send = () => "lose";
    expect(pane.type("mine", 1).status).toBe("applied");
    await d.settle();
    await d.send();
    w.fault.send = failing;
    expect(text()).toEqual(["alpha", "mine", "unsaved"]);
    web.receive(w.server.snapshot("p").update);
    change(web, (doc) => {
      textAt(doc, 1).delete(0, "mine".length);
      textAt(doc, 2).insert("unsaved".length, " mine");
    });
    await pull();
    expect(pane.text()).toEqual(["alpha", "", "unsaved mine"]);
    await lose(pane, before);
    w.fault.send = undefined;
    pane = await opened(d);
    await rounds();
    // The iPad shows an empty line where the server has "mine": Backspace there would delete it for everyone.
    expect(state()).toEqual(INCOMPLETE);
    expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("refused");
    await rounds();
    expect(text()).toEqual(["alpha", "mine"]);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    await rounds();
    expect(text()).toEqual(["alpha", "", "unsaved mine"]);
    expect(pane.text()).toEqual(text());
    expect(state()).toEqual(EDITABLE);
  });

  it("when the server loses the deletion as well, after the iPad found what else it had lost", async () => {
    const { w, d, pull, text, state, browser, change, rounds, lose } = await start(["alpha", "bravo"], strict);
    const uncut = w.server.snapshot("p").update;
    let pane = await opened(d);
    const [web, third] = [browser(), browser()];
    change(web, (doc) => textAt(doc, 1).delete(0, "bravo".length));
    const cut = w.server.snapshot("p").update;
    w.server.web("p", web.append("unsaved"));
    await d.download();
    await d.settle();
    change(web, (doc) => textAt(doc, 2).insert("unsaved".length, " bravo"));
    await pull();
    w.server.web("p", third.insert(0, "alpha".length, " extra"));
    await pull();
    // The cut is saved and the paste is not; what was lost besides the move, " extra", waits to be sent again.
    await lose(pane, cut);
    w.fault.send = failing;
    pane = await opened(d);
    await pull();
    expect(await d.rows()).toHaveLength(1);
    w.server.restore("p", uncut);
    await pull();
    w.fault.send = undefined;
    await rounds();
    expect(text()).toEqual(["alpha extra", "bravo"]);
    expect(state()).toEqual(INCOMPLETE);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    await rounds();
    expect(text()).toEqual(["alpha extra", "", "unsaved bravo"]);
    expect(pane.text()).toEqual(text());
    expect(state()).toEqual(EDITABLE);
  });
});

it("typing from before the page became read-only is recovery text when a strict server refuses it", async () => {
  const { w, d, pull, text, state, browser, change, rounds, sendSource } = await lostMove(["alpha", "second"], true);
  const pane = await opened(d);
  await pull();
  expect(state()).toEqual(EDITABLE);
  w.fault.send = failing;
  expect(pane.type(" mine", 0).status).toBe("applied");
  await d.settle();
  sendSource();
  change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1));
  await pull();
  expect(state()).toEqual(INCOMPLETE);
  w.fault.send = undefined;
  await rounds(8);
  expect(text()).toEqual(["second", "bravo"]);
  expect(await d.rows()).toEqual([]);
  expect(await d.recovered()).toBe(" mine");
  expect(state()).toEqual(INCOMPLETE);
});

it("the page takes edits again after a reply older than the body that was downloaded meanwhile", async () => {
  const { w, d, pull, text, state, browser, change, rounds } = await lostMove(["alpha", "word"], false);
  const pane = await opened(d);
  await pull();
  expect(state()).toEqual(EDITABLE);
  const wire = (d.sessions.options as unknown as { wire: SendContext["wire"] }).wire;
  const snapshot = wire.snapshot!;
  let release!: () => void;
  const arrives = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  wire.snapshot = async (...args) => {
    const reply = await snapshot(...args);
    if (!reads++) await arrives;
    return reply;
  };
  w.server.web("p", browser().insert(0, "alpha".length, " more"));
  await w.time.advance(PROBE_INTERVAL);
  expect(reads).toBe(1);
  // A browser deletes a word, and the iPad downloads the page without it before that read's reply arrives.
  change(browser(), (doc) => textAt(doc, 1).delete(0, "word".length));
  await d.download();
  await w.time.advance(0);
  release();
  await d.settle();
  await rounds();
  expect(pane.text()).toEqual(["alpha more", ""]);
  expect(text()).toEqual(pane.text());
  expect(state()).toEqual(EDITABLE);
});
