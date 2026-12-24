import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { MAX_STAYED, openInOrder, openTracked, type StoredRow } from "../../../src/document/edit/moves";
import { emptyRecord, joinRecords, stayedIn } from "../../../src/document/edit/record";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import type { Edit } from "../../../src/document/input/protocol";
import { DOCUMENT_FIELD, MoveTracker, type UnitRange } from "../../../src/reuse/document";
import { loadDocument } from "./helpers";
import { recordingEditor, type Attempt } from "./record-fixture";
import { author, paragraphs } from "./session-fixture";

vi.setConfig({ testTimeout: 60_000 });

/**
 * Up to how many letters in an equal one's place a page is opened by its records (the README, "Records of edits"): past
 * `MAX_STAYED` all of its rows are compared by text, as when one has no record. What each way ends with is the model's;
 * here it is which one a page gets. How a page fares that changes from one to the other is in `record-crossing.test.ts`.
 */

const { paragraph, node } = content;
/** A line of dashes with a line break after it, in a quote: Enter before the one at `offset` leaves all from there on in another's place. */
const dashes = (length: number) => node("blockquote", {}, paragraph(null, "-".repeat(length), node("hardBreak"), "today"));

/** An iPad that writes rows of its own on a page, as its journal would store them. */
function writer(...lines: Parameters<typeof writeContent>[1][number][]) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  writeContent(seed.getXmlFragment(DOCUMENT_FIELD), lines);
  const body = Y.encodeStateAsUpdate(seed);
  seed.destroy();
  const rows: StoredRow[] = [];
  let attempts: Attempt[] = [];
  const editor = recordingEditor(loadDocument(body, 9), (attempt) => attempts.push(attempt));
  const at = (block: number, offset: number) => ({ block: editor.replica.blocks[block]!.ref, offset });
  /** One batch of keys makes one row, as unsent rows are merged. */
  const write = (...edits: Edit[]) => {
    for (const { status } of editor.batch(...edits).acks) expect(status).toBe("applied");
    editor.pause();
    const bytes = Y.mergeUpdates(attempts.flatMap(({ updates }) => updates));
    rows.push({ bytes, acknowledged: 0, sequence: rows.length + 1, origin: "local", server: false, record: joinRecords(attempts)! });
    attempts = [];
  };
  return {
    body,
    rows,
    at,
    write,
    enter: (block: number, offset: number) => write({ type: "split", at: at(block, offset) }),
    backspace: (block: number) => write({ type: "joinBackward", at: at(block, 0) }),
    /** What each row leaves in another's place. */
    stayed: () => rows.map((row) => stayedIn(row.record!, row.bytes)),
  };
}
const sum = (numbers: readonly number[]) => numbers.reduce((all, number) => all + number, 0);

/** The page opened from its rows, and after a read of what the server has; `without`: as if no row had a record. */
function ends(body: Uint8Array, rows: readonly StoredRow[], server: Uint8Array, { without = false, open = openTracked } = {}) {
  const { doc, tracker, broken } = open(body, without ? rows.map(({ record: _, ...row }) => row) : rows);
  expect(broken).toBe(false);
  const held = loadDocument(server, 77);
  const now = Y.snapshot(held);
  tracker.serverHolds(now.sv);
  Y.applyUpdate(doc, server);
  tracker.repair(now);
  const text = paragraphs(doc);
  for (const each of [doc, held]) each.destroy();
  return text;
}

describe("the letters a row leaves in an equal one's place", () => {
  it("are those its record names and it did not write", () => {
    const line = writer(dashes(10), paragraph(null, "Next"));
    line.enter(0, 1);
    line.backspace(1);
    line.enter(0, 4);
    expect(line.stayed()).toEqual([9, 0, 6]);
    const words = writer(paragraph(null, "the the the place", node("hardBreak"), "today"));
    words.enter(0, 4);
    expect(words.stayed()).toEqual([8]);
    // An Enter whose text moves whole, and typing.
    const plain = writer(paragraph(null, "Buy milk"), paragraph(null, "Next"));
    plain.enter(0, 4);
    plain.write({ type: "insert", at: plain.at(2, 0), text: "the " });
    expect(plain.stayed()).toEqual([0, 0]);
  });

  it("are counted by the unit where a copy is partly the row's own", () => {
    const doc = new Y.Doc();
    doc.clientID = 5;
    const text = doc.getText();
    text.insert(0, "0123456789");
    const before = Y.encodeStateVector(doc);
    text.insert(10, "abcde");
    const bytes = Y.encodeStateAsUpdate(doc, before);
    const copied = (...copies: UnitRange[]) =>
      stayedIn({ ...emptyRecord(), copies: copies.map((range) => ({ ...range, source: { client: 1, clock: 0 } })) }, bytes);
    expect(copied({ client: 5, clock: 10, len: 5 })).toBe(0);
    expect(copied({ client: 5, clock: 7, len: 5 })).toBe(3);
    expect(copied({ client: 5, clock: 13, len: 6 })).toBe(4);
    expect(copied({ client: 5, clock: 0, len: 4 }, { client: 6, clock: 11, len: 2 })).toBe(6);
    expect(stayedIn({ ...emptyRecord(), copies: [{ client: 5, clock: 0, len: 4, source: { client: 1, clock: 0 } }] }, new Uint8Array([255, 255]))).toBe(0);
  });
});

/**
 * The person types a second "milk " before the one of the page, and joins the line to the one before. The browser types
 * inside its own "milk": by records the typing goes with that word, by text with the one the person typed. In the same page
 * `count` letters stay in another's place, in a line of dashes.
 */
function page(count: number) {
  // Two Enters: one before the second dash, the other there too, or one further on for an odd count.
  const half = Math.ceil(count / 2);
  const w = writer(dashes(half + 1), paragraph(null, "- "), paragraph(null, "Buy milk"), paragraph(null, "End"));
  w.enter(0, 1);
  w.backspace(1);
  w.write({ type: "insert", at: w.at(2, 4), text: "milk " }, { type: "joinBackward", at: w.at(2, 0) });
  w.enter(0, 1 + (count % 2));
  expect(sum(w.stayed())).toBe(count);
  const web = author(2);
  web.receive(w.body);
  ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(2) as Y.XmlElement).get(0) as Y.XmlText).insert(5, "...");
  const server = Y.encodeStateAsUpdate(web.doc);
  web.destroy();
  return { ...w, server };
}
const TOLD = "- Buy milk m...ilk";
const BY_TEXT = "- Buy m...ilk milk";

describe("a page is opened", () => {
  it("by its records up to the bound, and by comparing text past it", () => {
    const [below, over] = [page(MAX_STAYED), page(MAX_STAYED + 1)];
    expect(ends(below.body, below.rows, below.server)).toContain(TOLD);
    expect(ends(below.body, below.rows, below.server, { without: true })).toContain(BY_TEXT);
    // Past it, exactly what a page without records gives.
    expect(ends(over.body, over.rows, over.server)).toContain(BY_TEXT);
    expect(ends(over.body, over.rows, over.server)).toEqual(ends(over.body, over.rows, over.server, { without: true }));
  });

  it("the same way for the naming plan of a strict send", () => {
    const [below, over] = [page(MAX_STAYED), page(MAX_STAYED + 1)];
    expect(ends(below.body, below.rows, below.server, { open: openInOrder })).toContain(TOLD);
    expect(ends(over.body, over.rows, over.server, { open: openInOrder })).toContain(BY_TEXT);
  });

  it("the same way whichever of its rows the server has, in whatever body", () => {
    const [below, over] = [page(MAX_STAYED), page(MAX_STAYED + 1)];
    for (const [{ body, rows, server }, line] of [
      [below, TOLD],
      [over, BY_TEXT],
    ] as const) {
      // The Enters and the Backspace in the dashes are acknowledged; the row that shows which way it went is not.
      const some = rows.map((row, index) => ({ ...row, acknowledged: Number(index !== 2) }));
      const both = loadDocument(server, 78);
      for (const { bytes } of some.filter(({ acknowledged }) => acknowledged)) Y.applyUpdate(both, bytes);
      const whole = Y.encodeStateAsUpdate(both);
      both.destroy();
      expect(ends(body, some, whole)).toContain(line);
      // The body holds the first rows already.
      const early = loadDocument(body, 79);
      for (const { bytes } of rows.slice(0, 2)) Y.applyUpdate(early, bytes);
      const later = Y.encodeStateAsUpdate(early);
      early.destroy();
      expect(ends(later, some, whole)).toContain(line);
    }
  });

  it("by its records again once the rows that left the letters are gone", () => {
    const { body, rows, server } = page(MAX_STAYED + 1);
    const held = loadDocument(body, 80);
    for (const { bytes } of rows.slice(0, 2)) Y.applyUpdate(held, bytes);
    expect(ends(Y.encodeStateAsUpdate(held), rows.slice(2), server)).toContain(TOLD);
    held.destroy();
  });

  it("all of it one way: every row gives its record, or none does", () => {
    const replay = vi.spyOn(MoveTracker.prototype, "replay");
    try {
      for (const open of [openTracked, openInOrder]) {
        for (const count of [MAX_STAYED, MAX_STAYED + 1]) {
          const { body, rows } = page(count);
          // Most rows leave nothing: by themselves they are far under the bound.
          expect(rows.map((row) => stayedIn(row.record!, row.bytes) > 0)).toEqual([true, false, false, true]);
          replay.mockClear();
          const { doc, tracker } = open(body, rows);
          expect(replay.mock.calls.map(([, , , written]) => written)).toEqual(rows.map(({ record }) => (count > MAX_STAYED ? undefined : record)));
          tracker.destroy();
          doc.destroy();
        }
      }
    } finally {
      replay.mockRestore();
    }
  });

  it("without counting what a row of another origin has", () => {
    const { body, rows, server } = page(MAX_STAYED);
    const [first] = rows;
    // A read stores no record. If one had one, it would say nothing about this iPad's moves.
    const read: StoredRow = { ...first!, origin: "remote", acknowledged: 1, sequence: 0, bytes: server };
    expect(stayedIn(read.record!, read.bytes)).toBeGreaterThan(0);
    expect(ends(body, [read, ...rows], server)).toContain(TOLD);
  });
});

/** Rows of Enter and Backspace in one line, Enter before each of `places` in turn: `rows` of them, or as long as no more than `most` letters stay. */
function fiddled(line: string, places: readonly number[], { rows = Infinity, most = Infinity }) {
  const w = writer(paragraph(null, line, node("hardBreak"), "today"), paragraph(null, "Next"));
  // No line takes more than two rows for each letter.
  for (let k = 0, stayed = 0; w.rows.length < Math.min(rows, 3 * most); k++) {
    if (k % 2) w.backspace(1);
    else w.enter(0, places[(k >> 1) % places.length]!);
    const last = w.rows.at(-1)!;
    stayed += stayedIn(last.record!, last.bytes);
    if (stayed <= most) continue;
    w.rows.pop();
    break;
  }
  return w;
}

describe("what it costs", () => {
  const { env } = process;
  /** The fastest of three: a test machine is busy, and only its slowness varies. */
  const took = (label: string, run: () => void) => {
    const times = [0, 0, 0].map(() => {
      const start = performance.now();
      run();
      return performance.now() - start;
    });
    if (env.NIBLOFT_BOUND_REPORT) console.log(`${label}: ${Math.min(...times).toFixed(0)} ms`);
    return Math.min(...times);
  };
  /** A browser moves the whole line, which calls for the most a repair can have to look at. */
  const moved = (body: Uint8Array) => {
    const web = author(2);
    web.receive(body);
    web.doc.transact(() => {
      const [first, next] = web.doc.getXmlFragment(DOCUMENT_FIELD).toArray() as Y.XmlElement[];
      const text = first!.get(0) as Y.XmlText;
      (next!.get(0) as Y.XmlText).insert(0, text.toString());
      text.delete(0, text.length);
    });
    const server = Y.encodeStateAsUpdate(web.doc);
    web.destroy();
    return server;
  };

  it.each([
    ["500 rows in a line of 200 dashes", "-".repeat(200), [1, 2, 3], { rows: 500 }],
    ["500 rows in a line of 15 words", "the ".repeat(15), [4, 8, 12], { rows: 500 }],
    // The shorter the line, the more rows it takes to get there, and each letter costs more with every row.
    ["as many as the bound allows in a line of 2 dashes", "--", [1], { most: MAX_STAYED }],
    ["as many as the bound allows in a line of 8 dashes", "-".repeat(8), [1], { most: MAX_STAYED }],
  ])("opening and reading a page with %s", (label, line, places, until) => {
    const { body, rows } = fiddled(line, places, until);
    const server = moved(body);
    // Before the bound the first took over 4 s to open alone, 9 to 12 s with the read.
    expect(took(`${label} (${rows.length} rows)`, () => void ends(body, rows, server))).toBeLessThan(3_000);
  });

  it("what a person does by accident stays far under the bound", () => {
    // Prose split and joined again and again.
    const { rows, stayed } = fiddled("The plan for the week is to write the report and to read the book.", [1, 2, 3], { rows: 300 });
    expect(rows).toHaveLength(300);
    expect(sum(stayed())).toBeLessThan(MAX_STAYED / 10);
    // Enter in a line of dashes, taken back: more than 5,000 rows of ordinary writing leave between such lines.
    const line = writer(dashes(80), paragraph(null, "Next"));
    line.enter(0, 1);
    line.backspace(1);
    expect(sum(line.stayed())).toBe(79);
    expect(sum(line.stayed())).toBeLessThan(MAX_STAYED / 10);
  });

  it("counting 5,000 rows", () => {
    const { rows } = fiddled("the ".repeat(15), [4, 8, 12], { rows: 50 });
    const many = Array.from({ length: 100 }, () => rows).flat();
    let count = 0;
    expect(took("counting 5,000 rows", () => (count = sum(many.map((row) => stayedIn(row.record!, row.bytes)))))).toBeLessThan(1_000);
    expect(count).toBe(100 * sum(rows.map((row) => stayedIn(row.record!, row.bytes))));
  });
});
