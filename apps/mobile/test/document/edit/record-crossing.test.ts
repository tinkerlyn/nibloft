import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { MAX_STAYED, readStoredRows } from "../../../src/document/edit/moves";
import { stayedIn } from "../../../src/document/edit/record";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type TestPane } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 60_000 });

/**
 * A page that crosses the bound of `record-bound.test.ts` between two openings, through the whole app: rows are added to it,
 * or the server's copy takes them in and they go, while a browser types in the words this iPad moves. It is opened by its
 * records before and by comparing text after, or the other way round. What is typed can then end in the other one of two
 * equal words, as it can by text alone; nothing is lost and nothing is there twice.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;

/** Which way a page is opened: two Enters in its lines of dashes stay under the bound, or the second one crosses it, or it has no records. */
const [SHORT, LONG] = [MAX_STAYED / 4, (MAX_STAYED * 3) / 4];
const WAYS = { records: { dashes: SHORT, records: true }, crossing: { dashes: LONG, records: true }, text: { dashes: LONG, records: false } };
type Way = keyof typeof WAYS;

const letters = (doc: Y.Doc) => paragraphs(doc).join("") + (doc.getXmlFragment(DOCUMENT_FIELD).toString().match(/-/g) ?? []).join("");
const sorted = (text: string) => [...text].sort().join("");

async function start(way: Way) {
  const { dashes, records } = WAYS[way];
  const w = await world(cleanup, undefined, { records: false });
  const seed = new Y.Doc();
  writeContent(seed.getXmlFragment(DOCUMENT_FIELD), [
    ...["one", "two"].map((name) => node("blockquote", {}, paragraph(null, "-".repeat(dashes), node("hardBreak"), name))),
    ...["- ", "Buy milk", "+ ", "Get eggs", "End"].map((line) => paragraph(null, line)),
  ]);
  /** Every letter the page should have: the seed's, and what anyone typed. */
  let every = letters(seed);
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  d.setOnline(() => false);
  let pane: TestPane | undefined;
  const at = (part: string, offset: number) => ({ block: pane!.view!.blocks[pane!.text().findIndex((line) => line.includes(part))]!.ref, offset });
  const write = async (...edits: Parameters<TestPane["batch"]>[0]) => {
    for (const { status } of pane!.batch(edits)) expect(status).toBe("applied");
    await d.settle();
  };
  return {
    d,
    w,
    async open() {
      pane = d.open();
      await d.settle();
    },
    async close() {
      pane!.close();
      pane = undefined;
      await d.settle();
      if (records) return;
      for (const { sequence, origin } of await d.allRows()) if (origin === "local") storeRecord(w.root, null, sequence);
    },
    /** Enter before the second dash of a line: every dash after it stays in another's place. */
    enter: (name: string) => write({ type: "split", at: at(name, 1) }),
    /** A second `word` before the one of the page, and the line joined to the one before. */
    async join(line: string, word: string) {
      every += `${word} `;
      const { block } = at(line, 0);
      await write({ type: "insert", at: { block, offset: 4 }, text: `${word} ` }, { type: "joinBackward", at: { block, offset: 0 } });
    },
    /** The browser types inside a word, after its first letter. */
    browser(word: string, text = "...") {
      every += text;
      const web = author(2);
      web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
      const before = Y.encodeStateVector(web.doc);
      const lines = paragraphs(web.doc);
      const index = lines.findIndex((line) => line.includes(word));
      web.insert(index, lines[index]!.lastIndexOf(word) + 1, text);
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
      web.destroy();
    },
    /** Whether the page's rows leave more in another's place than the bound allows. */
    async over() {
      const rows = await d.replica.readSnapshot((tx) => readStoredRows(tx, "p"));
      return rows.reduce((sum, { record, bytes }) => sum + (record ? stayedIn(record, bytes) : 0), 0) > MAX_STAYED;
    },
    /** The iPad is online for a while: it reads, and sends what it can. */
    async online(rounds = 1) {
      d.setOnline(() => true);
      for (let round = 0; round < rounds; round++) {
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        await d.send();
        await d.settle();
      }
      d.setOnline(() => false);
    },
    /** What the server has in the end, below the lines of dashes: every letter there is, once. */
    async ends() {
      expect(await d.rows()).toEqual([]);
      const page = w.server.doc("p");
      expect(sorted(letters(page))).toBe(sorted(every));
      const lines = paragraphs(page);
      if (pane) expect(pane.text().slice(-3)).toEqual(lines.slice(-3));
      return lines.slice(-3);
    },
  };
}

describe("rows added take a page past the bound", () => {
  const sends = {
    "what was there is sent": undefined,
    "nothing arrives before": () => new ConnectionError("offline"),
    "the replies are lost": () => "lose" as const,
  };
  type Sends = keyof typeof sends;

  /** Opened with one Enter in the dashes, read and perhaps sent; then another one, and the page opened again, or left to the sender. */
  async function ends(way: Way, sent: Sends, opens: boolean) {
    const s = await start(way);
    await s.open();
    await s.enter("one");
    await s.join("Buy milk", "milk");
    if (way !== "text") expect(await s.over()).toBe(false);
    await s.close();
    s.browser("milk");
    s.w.fault.send = sends[sent];
    await s.open();
    await s.online();
    await s.enter("two");
    await s.join("Get eggs", "eggs");
    if (way !== "text") expect(await s.over()).toBe(way === "crossing");
    await s.close();
    s.browser("eggs");
    // In the word it typed in before.
    s.browser("ilk", "!");
    if (opens) await s.open();
    s.w.fault.send = undefined;
    await s.online(6);
    return s.ends();
  }

  it.each<[Sends, Record<Way, string>]>([
    ["what was there is sent", { records: "- Buy milk m...i!lk", crossing: "- Buy milk m...i!lk", text: "- Buy m...ilk mi!lk" }],
    ["the replies are lost", { records: "- Buy milk m...i!lk", crossing: "- Buy milk m...i!lk", text: "- Buy m...ilk mi!lk" }],
    // The iPad gave the "..." to the second word while the records told, and the "!" to the first when the text did.
    ["nothing arrives before", { records: "- Buy milk m...i!lk", crossing: "- Buy mi!lk m...ilk", text: "- Buy m...i!lk milk" }],
  ])("%s", async (sent, first) => {
    expect(await ends("records", sent, true)).toEqual([first.records, "+ Get eggs e...ggs", "End"]);
    expect(await ends("text", sent, true)).toEqual([first.text, "+ Get e...ggs eggs", "End"]);
    // What the page did before the crossing stays as its records told; what comes after goes as by text.
    for (const opens of [true, false]) expect(await ends("crossing", sent, opens)).toEqual([first.crossing, "+ Get e...ggs eggs", "End"]);
  });
});

describe("rows the server's copy took in bring a page back under the bound", () => {
  /** Opened with both Enters in the dashes, and sent; then the copy with them is downloaded, or not, and the page edited again. */
  async function ends(way: Way, downloaded: boolean, opens: boolean) {
    const s = await start(way);
    await s.open();
    await s.enter("one");
    await s.enter("two");
    await s.join("Buy milk", "milk");
    if (way !== "text") expect(await s.over()).toBe(way === "crossing");
    await s.close();
    s.browser("milk");
    await s.open();
    await s.online(3);
    await s.close();
    if (downloaded) await s.d.download();
    await s.open();
    await s.join("Get eggs", "eggs");
    if (way !== "text") expect(await s.over()).toBe(way === "crossing" && !downloaded);
    await s.close();
    s.browser("eggs");
    s.browser("ilk", "!");
    if (opens) await s.open();
    await s.online(3);
    return s.ends();
  }

  it("and it is opened by its records again", async () => {
    expect(await ends("records", true, true)).toEqual(["- Buy milk m...i!lk", "+ Get eggs e...ggs", "End"]);
    expect(await ends("text", true, true)).toEqual(["- Buy m...ilk mi!lk", "+ Get e...ggs eggs", "End"]);
    for (const opens of [true, false]) expect(await ends("crossing", true, opens)).toEqual(["- Buy m...ilk mi!lk", "+ Get eggs e...ggs", "End"]);
  });

  it("but not while they are stored", async () => {
    for (const opens of [true, false]) expect(await ends("crossing", false, opens)).toEqual(["- Buy m...ilk mi!lk", "+ Get e...ggs eggs", "End"]);
  });
});
