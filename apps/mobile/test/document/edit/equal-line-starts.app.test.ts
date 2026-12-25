import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 });

/**
 * The page of the model's `equal-line-starts.test.ts` through the app: one Enter between two halves that start alike, written
 * to the journal, the page closed, opened again and sent.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

async function ends(records: boolean) {
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  const fragment = seed.getXmlFragment(DOCUMENT_FIELD);
  writeContent(fragment, [content.paragraph(null, "Buy milk Buy eggs"), content.paragraph(null, "Next")]);
  const rest = new Y.XmlText();
  (fragment.get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), rest]);
  rest.insert(0, "today");
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  // Enter before "Buy eggs".
  a.batch([{ type: "split", at: { block: a.view!.blocks[0]!.ref, offset: 9 } }]).forEach((ack) => expect(ack.status).toBe("applied"));
  await d.settle();
  const typed = a.text();
  a.close();
  await d.settle();
  const rows = await d.replica.read<{ sequence: number; written: Uint8Array | null }>("SELECT sequence, written FROM document_updates WHERE origin = 'local'");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.written).not.toBe(null);
  if (!records) storeRecord(w.root, null, rows[0]!.sequence);

  // The browser presses Enter at the start of the line: its text goes into a line of its own under it.
  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  web.doc.transact(() => {
    const page = web.doc.getXmlFragment(DOCUMENT_FIELD);
    const text = (page.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const line = new Y.XmlElement("paragraph");
    const moved = text.toString();
    page.insert(1, [line]);
    line.insert(0, [new Y.XmlText(moved)]);
    text.delete(0, moved.length);
  });
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();

  const b = d.open();
  await d.settle();
  d.setOnline(() => true);
  for (let round = 0; round < 3; round++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    await d.settle();
  }
  expect(await d.rows()).toEqual([]);
  const page = paragraphs(w.server.doc("p"));
  expect(b.text().map((line) => line.replace("\u2028", ""))).toEqual(page);
  return { typed, page };
}

it.each([
  ["its record", true],
  ["no record, as every row on main", false],
])("Enter between two halves that start the same, opened again by %s", async (_, records) => {
  const { typed, page } = await ends(records);
  expect(typed[0]).toBe("Buy milk ");
  expect(page).toEqual(["", "today", "Buy milk Buy eggs", "Next"]);
});

/**
 * The browser moves the first of three equal words, the iPad stores the page as it is then, and the browser moves the third.
 * The Enter that waited all the while may not count the third word's deletion for two. Other such pages still lose a word (the
 * README, "Not yet supported").
 */
it.each([
  ["its record", true],
  ["no record, as every row on main", false],
])("Enter in a line of equal words that a browser moves in two goes, the page stored in between, opened again by %s", async (_, records) => {
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  const fragment = seed.getXmlFragment(DOCUMENT_FIELD);
  writeContent(fragment, [content.paragraph(null, "the the the place"), content.paragraph(null, "Next")]);
  const rest = new Y.XmlText();
  (fragment.get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), rest]);
  rest.insert(0, "today");
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  a.batch([{ type: "split", at: { block: a.view!.blocks[0]!.ref, offset: 4 } }]).forEach((ack) => expect(ack.status).toBe("applied"));
  await d.settle();
  a.close();
  await d.settle();
  const rows = await d.replica.read<{ sequence: number }>("SELECT sequence FROM document_updates WHERE origin = 'local'");
  expect(rows).toHaveLength(1);
  if (!records) storeRecord(w.root, null, rows[0]!.sequence);

  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  /** The browser puts the word at an offset of the line into a line of its own at the end of the page. */
  const move = (offset: number) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => {
      const page = web.doc.getXmlFragment(DOCUMENT_FIELD);
      ((page.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(offset, 4);
      const line = new Y.XmlElement("paragraph");
      page.push([line]);
      line.insert(0, [new Y.XmlText("the ")]);
    });
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  move(0);
  d.setOnline(() => true);
  await d.download();
  d.setOnline(() => false);
  await d.settle();
  move(4);
  web.destroy();

  d.open();
  await d.settle();
  d.setOnline(() => true);
  for (let round = 0; round < 3; round++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    await d.settle();
  }
  expect(await d.rows()).toEqual([]);
  expect(paragraphs(w.server.doc("p"))).toEqual(["", "the placetoday", "Next", "the ", "the "]);
});
