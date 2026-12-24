import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 });

/**
 * A line of two halves that start alike, one Enter between them, and someone deletes the first half: the open page reads that
 * and lets the half go. Opened again before its rows were sent, the page may not count that deletion for a second letter.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

/**
 * What the page holds when the iPad has sent everything, and what the open page showed before it was closed. `next`: what
 * someone else deletes from the start of the line that is left, once the page is closed.
 */
async function ends(line: string, first: string, records: boolean, { enter = first.length, next = "" } = {}) {
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  const fragment = seed.getXmlFragment(DOCUMENT_FIELD);
  writeContent(fragment, [content.paragraph(null, line), content.paragraph(null, "Next")]);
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
  // Enter after the first half, with no connection.
  a.batch([{ type: "split", at: { block: a.view!.blocks[0]!.ref, offset: enter } }]).forEach((ack) => expect(ack.status).toBe("applied"));
  await d.settle();

  // Someone else deletes the first half. ProseMirror's binding compares the line before and after, and deletes from where the two differ.
  const takeOut = (part: string, client: number) => {
    const web = author(client);
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
    const before = Y.encodeStateVector(web.doc);
    const text = (web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const [was, left] = [text.toString(), text.toString().slice(part.length)];
    expect(was).toBe(part + left);
    let same = 0;
    while (was[same] === left[same]) same++;
    text.delete(same, part.length);
    expect(text.toString()).toBe(left);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    web.destroy();
  };
  takeOut(first, 2);

  // The iPad is online again, reads that, and its own rows do not get through.
  w.fault.send = () => new ConnectionError("offline", { delivery: "unsent" });
  d.setOnline(() => true);
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  await d.send();
  await d.settle();
  const open = a.text().map((each) => each.replace("\u2028", "/"));
  a.close();
  await d.settle();
  const rows = await d.replica.read<{ sequence: number }>("SELECT sequence FROM document_updates WHERE origin = 'local'");
  if (!records) for (const { sequence } of rows) storeRecord(w.root, null, sequence);
  if (next) takeOut(next, 3);
  w.fault.send = undefined;

  d.open();
  await d.settle();
  for (let round = 0; round < 3; round++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    await d.settle();
  }
  expect(await d.rows()).toEqual([]);
  return { open, page: paragraphs(w.server.doc("p")) };
}

it.each([
  ["Buy milk Buy eggs", "Buy milk ", "Buy eggs", true],
  ["Buy milk Buy eggs", "Buy milk ", "Buy eggs", false],
  ["10:00 bank 10:30 call", "10:00 bank ", "10:30 call", true],
  ["10:00 bank 10:30 call", "10:00 bank ", "10:30 call", false],
])(
  "%s: Enter after %j, someone deletes that half, and %j is still there when the page is opened again (by records: %s)",
  async (line, first, left, records) => {
    const { open, page } = await ends(line, first, records);
    expect(open.slice(0, 2)).toEqual(["", `${left}/today`]);
    expect(page).toEqual(["", `${left}today`, "Next"]);
  },
);

/**
 * A known fault of records, to cure before the editor is switched on (the README, "Not yet supported"): the repair of the open
 * page let one "the " go for the first deletion, and by its record that one was the copy of the word that goes next. So the
 * second deletion takes nothing, and a word someone deleted is there again. By text, as on main, both are gone.
 */
it.each([
  ["its record", true, ["the ", "the cattoday", "Next"]],
  ["no record, as every row on main", false, ["", "the cattoday", "Next"]],
])(
  "FAULT: Enter after the second of three equal words, someone deletes one that the iPad reads and one after that, opened again by %s",
  async (_, records, shown) => {
    const { open, page } = await ends("the the the cat", "the ", records, { enter: 8, next: "the " });
    expect(open.slice(0, 2)).toEqual(["the ", "the cat/today"]);
    expect(page).toEqual(shown);
  },
);
