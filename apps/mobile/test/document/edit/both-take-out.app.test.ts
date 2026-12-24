import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 });

/**
 * A line of two halves that start alike. The iPad presses Enter between them and deletes the first half, with no connection;
 * someone else deletes the same half in a browser. Both wanted "Buy milk " gone and nobody touched "Buy eggs".
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

/** What the page holds when the iPad has sent everything. */
async function ends(line: string, first: string, records: boolean) {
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
  a.batch([{ type: "split", at: { block: a.view!.blocks[0]!.ref, offset: first.length } }]).forEach((ack) => expect(ack.status).toBe("applied"));
  await d.settle();
  const line0 = a.view!.blocks[0]!.ref;
  a.batch([{ type: "delete", range: { from: { block: line0, offset: 0 }, to: { block: line0, offset: first.length } } }]).forEach((ack) =>
    expect(ack.status).toBe("applied"),
  );
  await d.settle();
  expect(
    a
      .text()
      .map((each) => each.replace("\u2028", "/"))
      .slice(0, 2),
  ).toEqual(["", `${line.slice(first.length)}/today`]);
  a.close();
  await d.settle();

  // Someone else deletes the first half. ProseMirror's binding compares the line before and after, and deletes from where the two differ.
  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  const text = (web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  const left = line.slice(first.length);
  let same = 0;
  while (line[same] === left[same]) same++;
  text.delete(same, first.length);
  expect(text.toString()).toBe(left);
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();

  const rows = await d.replica.read<{ sequence: number }>("SELECT sequence FROM document_updates WHERE origin = 'local'");
  if (!records) for (const { sequence } of rows) storeRecord(w.root, null, sequence);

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
  return { page: paragraphs(w.server.doc("p")) };
}

it.each([
  ["Buy milk Buy eggs", "Buy milk ", "Buy eggs", true],
  ["Buy milk Buy eggs", "Buy milk ", "Buy eggs", false],
  ["10:00 bank 10:30 call", "10:00 bank ", "10:30 call", true],
  ["10:00 bank 10:30 call", "10:00 bank ", "10:30 call", false],
])("%s: Enter after %j, both delete that half, and %j is still there when the page is opened again (by records: %s)", async (line, first, left, records) => {
  const { page } = await ends(line, first, records);
  expect(page).toEqual(["", `${left}today`, "Next"]);
});
