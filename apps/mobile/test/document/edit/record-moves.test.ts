import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { decodeRecord, encodeRecord } from "../../../src/document/edit/record";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * When a page's stored rows are opened by their records and when by comparing text (the README, "Records of edits"): by
 * the records only while every row this iPad wrote has a complete one, and otherwise as before there were any, for all of
 * them. What a record tells of a move is the model's (packages/document-model/test/moves.records.test.ts).
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const ok = (ack: { status: string }) => expect(ack.status).toBe("applied");

/**
 * The person types a second "milk " before the one of the page, and joins the line to the one before, in one row that
 * waits unsent; `first` edits the page before that. The page is closed, and the browser types inside its own "milk".
 */
async function start(first?: (s: { d: Launch; a: TestPane; send: () => Promise<void> }) => Promise<void>) {
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  const line = (value: string) => content.paragraph(null, value);
  writeContent(seed.getXmlFragment(DOCUMENT_FIELD), [line("- "), line("Buy milk"), line("End")]);
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  await first?.({
    d,
    a,
    async send() {
      await d.settle();
      await d.send();
      await d.settle();
    },
  });
  d.setOnline(() => false);
  const block = a.view!.blocks[1]!.ref;
  // One batch of keys makes one row.
  a.batch([
    { type: "insert", at: { block, offset: 4 }, text: "milk " },
    { type: "joinBackward", at: { block, offset: 0 } },
  ]).forEach(ok);
  await d.settle();
  a.close();
  await d.settle();

  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(5, "...");
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();

  /** The rows' records as they are on disk, and a way to change one. */
  const records = () =>
    d.replica.read<{ sequence: number; origin: string; acknowledged: number; written: Uint8Array | null }>(
      "SELECT sequence, origin, acknowledged, written FROM document_updates ORDER BY sequence",
    );
  const setRecord = async (sequence: number, written: Uint8Array | null) => {
    storeRecord(w.root, written, sequence);
    expect((await records()).find((row) => row.sequence === sequence)?.written ?? null).toEqual(written);
  };
  return { w, d, records, setRecord };
}
type Started = Awaited<ReturnType<typeof start>>;

const TOLD = "- Buy milk m...ilk";
/** By text, the word the person typed first is taken for the one that was there. */
const BY_TEXT = "- Buy m...ilk milk";

/** The page opened again, or left to the sender; then everything is sent. Returns its second line as the server has it. */
async function ends({ w, d }: Started, opens = true) {
  const a = opens ? d.open() : undefined;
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
  if (a) expect(a.text()).toEqual(page);
  return page[0];
}

describe("the moves of a page's stored rows", () => {
  it.each([
    ["the page opened again", true],
    ["the sender, with the page closed", false],
  ])("come from the records when every row has a complete one: %s", async (_, opens) => {
    const s = await start();
    expect(await s.records()).toMatchObject([{ origin: "local", acknowledged: 0 }]);
    expect(await ends(s, opens)).toBe(TOLD);
  });

  it.each([
    ["has none", (): Uint8Array | null => null],
    ["has one that cannot be read", () => new Uint8Array([1, 2, 3])],
    ["has one that does not add up to what it typed", (written: Uint8Array) => encodeRecord({ ...decodeRecord(written, "milk ")!, typed: [] })!],
    ["is not told whole", (written: Uint8Array) => encodeRecord({ ...decodeRecord(written, "milk ")!, complete: false })!],
  ])("come from the text when the row %s", async (_, changed) => {
    for (const opens of [true, false]) {
      const s = await start();
      const [row] = await s.records();
      await s.setRecord(row!.sequence, changed(row!.written!));
      expect(await ends(s, opens)).toBe(BY_TEXT);
    }
  });

  it.each([
    ["one more that waits", false],
    ["one the server has already", true],
  ])("come from the text for all rows when another has no record: %s", async (_, sent) => {
    for (const missing of [true, false]) {
      const s = await start(async ({ d, a, send }) => {
        ok(a.type(" of the list", 2));
        // The next one is a row of its own: this one is on its way, or arrived.
        if (sent) await send();
        else {
          await d.settle();
          d.setOnline(() => false);
        }
      });
      const rows = (await s.records()).filter(({ origin }) => origin === "local");
      expect(rows.map(({ acknowledged }) => acknowledged)).toEqual([Number(sent), 0]);
      if (missing) await s.setRecord(rows[0]!.sequence, null);
      expect(await ends(s)).toBe(missing ? BY_TEXT : TOLD);
    }
  });
});
