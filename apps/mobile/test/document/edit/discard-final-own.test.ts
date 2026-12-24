import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { finishSearchPurges } from "../../../src/search/indexing";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles } from "./replica-scan";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.setConfig({ testTimeout: 60_000 });

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/**
 * Discard is final for the person's own edits too, when the server lost them after it took them, or lost the same
 * deletion made by someone else. No row says that the server lost anything then: the person's own row carries it already
 * (`held` in session.ts). What the iPad stored of the page still holds it.
 */
const MINE = "qzxtypedbyme";
const startOf = (texts: string[]) => {
  const doc = new Y.Doc();
  writeContent(doc.getXmlFragment(DOCUMENT_FIELD), texts.map((text) => content.paragraph(null, text)) as ContentNode[]);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
};
async function probes(w: World, d: Launch, count: number) {
  for (let probe = 0; probe < count; probe++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
  }
}
/** Discard as the editor makes it, then the server answers again, and someone else writes on the page. */
async function discard(w: World, d: Launch) {
  await d.drafts.discardEdits("p");
  d.sessions.session("p")!.retry();
  await d.settle();
  // The download queue's part, which this launch runs without: it rewrites the search index once the body has gone.
  await finishSearchPurges(d.replica);
  const files = await scanFiles(d.replica, w.root, [MINE]);
  await d.download();
  w.fault.send = undefined;
  d.drafts.sender.resume();
  await probes(w, d, 3);
  const browser = author();
  browser.receive(w.server.snapshot("p").update);
  w.server.web("p", browser.append("someone else"));
  browser.destroy();
  await probes(w, d, 3);
  return files;
}

describe("the editor's Discard of the person's own edits", () => {
  it("does not send typing again that the server took, though its answer never came, and then lost", async () => {
    const w = await world(cleanup, [page("p")]);
    const before = startOf(["alpha"]);
    w.server.restore("p", before);
    const d = await w.launch();
    await d.download();
    let pane = d.open();
    await d.settle();
    w.fault.send = () => "lose";
    pane.type(MINE);
    await d.settle();
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual([`alpha${MINE}`]);
    w.fault.send = () => refuse(500, "internal");
    pane.close();
    await d.settle();
    await d.download();
    pane = d.open();
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toMatchObject([{ typed: MINE, server: false }]);
    // The question names what goes with the person's edits.
    expect(await d.drafts.editorServerRows("p")).toBe(true);
    expect(await discard(w, d)).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "someone else"]);
    expect(pane.text()).toEqual(["alpha", "someone else"]);
  });

  it("does not send a deletion again that someone else made too, and that the server lost", async () => {
    const w = await world(cleanup, [page("p")]);
    const before = startOf(["alpha", "beta"]);
    w.server.restore("p", before);
    const d = await w.launch();
    await d.download();
    let pane = d.open();
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    pane.remove(1, 0, 4);
    await d.settle();
    const browser = author();
    browser.receive(before);
    ((browser.doc.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 4);
    w.server.restore("p", browser.state());
    browser.destroy();
    pane.close();
    await d.settle();
    await d.download();
    pane = d.open();
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toMatchObject([{ typed: "", server: false }]);
    await discard(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "beta", "someone else"]);
    expect(pane.text()).toEqual(["alpha", "beta", "someone else"]);
  });
});

describe("the reader's Discard of a page created on this iPad, in view, that the server refuses", () => {
  it("is asked about as what it deletes: the editor's edits, text the server lost and the page as the iPad has it", async () => {
    const w = await world(cleanup, [page("p")]);
    w.server.restore("p", startOf([""]));
    const d = await w.launch();
    await d.download();
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "p" }, "INSERT INTO document_drafts(page_id, create_id, session, generation) VALUES ('p', 'create', ?, ?)", [
        w.catalog.session,
        w.catalog.generation,
      ]),
    );
    const release = d.drafts.retain("p");
    const pane = d.open();
    await d.settle();
    const before = w.server.snapshot("p").update;
    pane.type(MINE);
    await d.settle();
    await d.send();
    w.fault.send = () => refuse(400, "invalid_input");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    d.drafts.sender.resume();
    await d.send();
    await d.settle();
    pane.close();
    await release();
    await d.settle();
    expect(await d.rows()).toMatchObject([{ typed: "", server: true }]);
    expect(await d.drafts.read("p")).toMatchObject({ issue: "rejected", edits: true, server: true });
    await d.drafts.discard("p");
    // Nothing of the page stays on the iPad, as after the editor's Discard.
    for (const table of ["document_updates", "document_snapshots", "document_heads", "download_pages"])
      expect(await d.replica.read(`SELECT page_id FROM ${table} WHERE page_id = 'p'`), table).toEqual([]);
  });
});
