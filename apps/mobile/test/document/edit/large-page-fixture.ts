import { expect } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, world, type Launch, type World } from "./session-fixture";

/** What the server answers whole here, instead of 4 MiB: less than the page, more than any change to it. */
export const LIMIT = 2_000;
const LONG = "x".repeat(2 * LIMIT);
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;

/** "alpha", "second" and a long paragraph, downloaded on the iPad. The server still answers it whole. */
async function longPage(cleanup: (() => Promise<unknown>)[], realQueue = false) {
  const w = await world(cleanup, undefined, { strict: true });
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    ["alpha", "second", LONG].map((value) => content.paragraph(null, value)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch({ realQueue });
  await d.download();
  return { w, d };
}
type Page = { w: World; d: Launch };

const browser = ({ w }: Page, cleanup: (() => Promise<unknown>)[]) => {
  const one = author();
  cleanup.push(async () => one.destroy());
  one.receive(w.server.snapshot("p").update);
  return one;
};
export async function pull({ w, d }: Page) {
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
}
export async function opened(d: Launch) {
  const pane = d.open();
  await d.settle();
  return pane;
}
/** A browser deletes "alpha": a strict server refuses what the iPad typed into it, and the sender has to read the page. */
export function deleteFirst({ w }: Page, cleanup: (() => Promise<unknown>)[]) {
  const web = browser({ w } as Page, cleanup);
  const vector = Y.encodeStateVector(web.doc);
  web.doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
}

/**
 * The page is closed and holds " mine", typed into "alpha", and " kept", typed into "second", both unsent. A row of a
 * browser's waits for text the server lost, so the page takes no edits until it has been read whole.
 */
export async function rowWaits(cleanup: (() => Promise<unknown>)[], { realQueue = false } = {}) {
  const page = await longPage(cleanup, realQueue);
  const { w, d } = page;
  const web = browser(page, cleanup);
  const before = w.server.snapshot("p").update;
  w.server.web("p", web.append("unsaved"));
  await d.download();
  let pane = await opened(d);
  const vector = Y.encodeStateVector(web.doc);
  textAt(web.doc, 3).insert("unsaved".length, " more");
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
  await pull(page);
  w.fault.snapshot = w.fault.changes = failing;
  w.server.restore("p", before);
  w.server.receipts.clear();
  await d.download();
  pane.close();
  await d.settle();
  w.fault.snapshot = w.fault.changes = undefined;
  w.fault.send = failing;
  pane = await opened(d);
  await pull(page);
  expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  expect(pane.type(" mine", 0).status).toBe("applied");
  expect(pane.type(" kept", 1).status).toBe("applied");
  await d.settle();
  pane.close();
  await d.settle();
  w.fault.send = undefined;
  return page;
}

/** The page is open and takes edits, with " mine" typed into "alpha" and unsent. No row waits. */
export async function typedOpen(cleanup: (() => Promise<unknown>)[]) {
  const page = await longPage(cleanup);
  const { w, d } = page;
  const pane = await opened(d);
  w.fault.send = failing;
  expect(pane.type(" mine", 0).status).toBe("applied");
  await d.settle();
  w.fault.send = undefined;
  return { ...page, pane };
}

/**
 * The page is closed, and " mine" is typed into a browser's paragraph that the server has lost since, with a body
 * downloaded after that: nothing the iPad has stored can place the row. Then the catalog changes with `updates`, one
 * after the other, before anything can be sent.
 */
export async function typedIntoLost(cleanup: (() => Promise<unknown>)[], ...updates: Parameters<Launch["publish"]>[0][]) {
  const page = await longPage(cleanup);
  const { w, d } = page;
  const before = w.server.snapshot("p").update;
  w.server.web("p", browser(page, cleanup).append("unsaved"));
  await d.download();
  const pane = await opened(d);
  w.fault.send = w.fault.snapshot = w.fault.changes = failing;
  expect(pane.type(" mine").status).toBe("applied");
  await d.settle();
  pane.close();
  await d.settle();
  w.server.restore("p", before);
  w.server.receipts.clear();
  await d.download();
  for (const update of updates) await d.publish(update);
  w.fault.send = w.fault.snapshot = w.fault.changes = undefined;
  return page;
}
