import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { ConnectionError } from "../../../src/connection/errors";
import { author, paragraphs, world } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 });

/**
 * A line cut and pasted into another one, while someone else types in it. Pasted text counts as typed, so the deletion wins
 * and that typing goes: a known fault, on a page that stays open too. Only the text of rows that a failed send merged into
 * one shows a move, and there the record is worse than comparing text.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

async function ends(records: boolean, oneRow: boolean, opens = true) {
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  const fragment = seed.getXmlFragment(DOCUMENT_FIELD);
  writeContent(
    fragment,
    ["Alpha ", "Beta by the window", "Next"].map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  const [first, second] = a.view!.blocks.map((block) => ({ block: block.ref, offset: 0 }));
  const cut = { type: "delete", range: { from: second!, to: { ...second!, offset: 18 } } } as const;
  const backspace = { type: "joinBackward", at: second! } as const;
  const paste = { type: "paste", range: { from: { ...first!, offset: 6 }, to: { ...first!, offset: 6 } }, text: "Beta by the window" } as const;
  for (const edit of [cut, backspace, paste]) {
    expect(a.batch([edit])[0]!.status).toBe("applied");
    await d.settle();
  }
  await d.settle();
  const typed = a.text();
  a.close();
  await d.settle();
  if (oneRow) {
    // The sender merges the waiting rows into one, and its request never reaches the server.
    d.setOnline(() => true);
    w.fault.send = () => new ConnectionError("offline");
    await d.send();
    await d.settle();
    w.fault.send = undefined;
    d.setOnline(() => false);
  }
  const rows = await d.replica.read<{ sequence: number; written: Uint8Array | null }>("SELECT sequence, written FROM document_updates WHERE origin = 'local'");
  expect(rows).toHaveLength(oneRow ? 1 : 3);
  if (!records) for (const { sequence } of rows) storeRecord(w.root, null, sequence);

  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(4, "...");
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();

  const b = opens ? d.open() : undefined;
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
  if (b) expect(b.text().map((line) => line.replace("\u2028", ""))).toEqual(page);
  return { typed, page };
}

it.each([
  ["one row, its record", true, true, ["Alpha Beta by the window", "Next"]],
  ["one row, no record, as every row on main", false, true, ["Alpha Beta... by the window", "Next"]],
  ["three rows, their records", true, false, ["Alpha Beta by the window", "Next"]],
  ["three rows, no records", false, false, ["Alpha Beta by the window", "Next"]],
])("a line cut and pasted into the one before, someone else typing in it, opened again by %s", async (_, records, oneRow, want) => {
  const { typed, page } = await ends(records, oneRow);
  expect(typed).toEqual(["Alpha Beta by the window", "Next"]);
  expect(page).toEqual(want);
});

it.each([
  ["their records", true],
  ["no records, as on main", false],
])("the same with the page left closed and a send that arrives: nothing is merged first, so both lose it, by %s", async (_, records) => {
  expect((await ends(records, false, false)).page).toEqual(["Alpha Beta by the window", "Next"]);
});
