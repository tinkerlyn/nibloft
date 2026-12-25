import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { longDocument } from "../../../src/document/input/longDocument";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { blockText } from "../../../src/document/input/protocol";
import { author, world, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * What the session adds to each keystroke: the journal write of each update the editing context releases. Measured
 * in a one-paragraph Document, a list of 5,000 items and `longDocument(5000)` (6,015 display blocks), early and late
 * in a journal that grows by a row a keystroke (nothing is sent). The keystroke's turn also holds the controller's
 * work, which grows with the Document and is measured by its own benchmark; the session's share of the turn is the
 * time spent queueing the journal writes. The bounds are loose, since this runs among other tests: they catch a cost
 * that grows with the Document or the journal, not a slow machine. NIBLOFT_SESSION_MEASURE=1 prints the medians.
 */

vi.setConfig({ testTimeout: 120_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const { paragraph, node } = content;
const KEYSTROKES = 300;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

function seed(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

async function measure(body: readonly ContentNode[]) {
  // Without the fixture's check of every row's record, which reads the page's rows and body in each write.
  const w = await world(cleanup, undefined, { records: false });
  seed(w, body);
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  const blocks = pane.view!.blocks;
  const middle = Math.floor(blocks.length / 2);
  let released = 0;
  let queued = 0;
  let queueing = 0;
  const session = d.sessions.session("p") as unknown as { context: { onUpdate(listener: () => void): () => void } };
  session.context.onUpdate(() => released++);
  d.drafts.journal.queue = ((queue) =>
    function (this: unknown, ...args: Parameters<typeof queue>) {
      queued++;
      const start = performance.now();
      try {
        return queue.apply(d.drafts.journal, args);
      } finally {
        queueing += performance.now() - start;
      }
    })(d.drafts.journal.queue);
  // `turn`: the keystroke's turn, from the pane's event to its acknowledgment, with the journal writes queued in it.
  // `write`: from then until those writes commit.
  const turn: number[] = [];
  const write: number[] = [];
  const share: number[] = [];
  for (let key = 0; key < KEYSTROKES; key++) {
    queueing = 0;
    const start = performance.now();
    expect(pane.type("x", middle).status).toBe("applied");
    const typed = performance.now();
    await d.drafts.journal.settled();
    write.push(performance.now() - typed);
    turn.push(typed - start);
    share.push(queueing);
  }
  const rows = (await d.allRows()).length;
  const third = KEYSTROKES / 3;
  return {
    blocks: blocks.length,
    released,
    queued,
    rows,
    turn: median(turn),
    share: median(share),
    early: median(write.slice(10, third)),
    late: median(write.slice(-third)),
  };
}

it("adds a journal write per keystroke whose cost grows neither with the Document nor with the journal", async () => {
  const small = await measure([paragraph("only", "A short note.")]);
  const list = await measure([node("bulletList", {}, ...Array.from({ length: 5_000 }, (_, i) => node("listItem", {}, paragraph(`item-${i}`, `Item ${i}`))))]);
  const long = await measure(longDocument(5_000));
  if (process.env.NIBLOFT_SESSION_MEASURE) {
    for (const [name, result] of Object.entries({ small, list, long })) {
      console.log(
        `${name}: ${result.blocks} blocks, ${result.released} released updates, ${result.rows} rows; keystroke turn ${result.turn.toFixed(3)} ms ` +
          `(journal queueing ${result.share.toFixed(3)} ms); ` +
          `journal write ${result.early.toFixed(3)} ms early, ${result.late.toFixed(3)} ms late`,
      );
    }
  }
  expect(list.blocks).toBe(5_000);
  expect(long.blocks).toBe(6_015);
  for (const result of [small, list, long]) {
    // Each keystroke releases its edit; the first also stamps the page's metadata. The session journals each keystroke's
    // releases as one row.
    expect(result.released).toBe(KEYSTROKES + 1);
    expect(result.queued).toBe(KEYSTROKES);
    expect(result.rows).toBe(KEYSTROKES);
    // The journal write of the last 100 keystrokes, with 200 to 300 rows before them, against the first.
    expect(result.late).toBeLessThan(3 * result.early + 1);
  }
  // The session's share of the keystroke's turn, and the journal write, in Documents of 5,000 and 6,015 blocks
  // against a one-paragraph Document.
  expect(long.share).toBeLessThan(3 * small.share + 0.5);
  expect(list.share).toBeLessThan(3 * small.share + 0.5);
  // The same write in a Document of 6,015 blocks against a one-paragraph Document.
  expect(long.early).toBeLessThan(3 * small.early + 1);
  expect(list.early).toBeLessThan(3 * small.early + 1);
});

it("makes exactly one request every 10 seconds for an open page that does not change", async () => {
  const w = await world(cleanup);
  seed(w, [paragraph("only", "A short note.")]);
  const d = await w.launch();
  await d.download();
  d.open();
  await d.settle();
  w.log.length = 0;
  await w.time.advance(10 * 60_000);
  expect(w.log.map(({ kind }) => kind)).toEqual(Array(60).fill("changes"));
  const times = w.log.map(({ at }) => at);
  expect(times.slice(1).map((at, i) => at - times[i]!)).toEqual(Array(59).fill(PROBE_INTERVAL));
});

/**
 * The download queue's write of a newer body (the edit README, "A body stored under unsent rows"), timed in the 6,015
 * block Document as the session fixture writes it (`download`: `followBody` and the body in one write): with no rows,
 * as the body write on `main` is; with unsent typing in a paragraph the browser joins away, where the write rebuilds the
 * page, follows the join and journals the repair; and with the same typing under later bodies that only add a
 * paragraph, which rebuild and find nothing to do. NIBLOFT_SESSION_MEASURE=1 prints the medians.
 */
it("stores a newer body under unsent editor rows with one rebuild of the page in the write", async () => {
  const BODIES = 7;
  const timeWrites = async (unsent: boolean) => {
    const w = await world(cleanup);
    seed(w, longDocument(5_000));
    const d = await w.launch();
    await d.download();
    const web = author();
    cleanup.push(async () => web.destroy());
    web.receive(w.server.snapshot("p").update);
    // The browser's Backspace at the start of list item 2502 joins its text into item 2501's paragraph; the iPad types
    // at the end of item 2502.
    const texts: Y.XmlText[] = [];
    const walk = (node: Y.XmlElement | Y.XmlFragment) => {
      for (const child of node.toArray()) {
        if (child instanceof Y.XmlText) texts.push(child);
        else if (child instanceof Y.XmlElement) walk(child);
      }
    };
    walk(web.doc.getXmlFragment(DOCUMENT_FIELD));
    const into = texts.find((text) => text.toString().startsWith("Reading 2501:"))!;
    const second = texts.find((text) => text.toString().startsWith("Reading 2502:"))!;
    const item = (second.parent as Y.XmlElement).parent as Y.XmlElement;
    const list = item.parent as Y.XmlElement;
    const joined = second.toString();
    if (unsent) {
      const pane = d.open();
      await d.settle();
      d.sendContext.online = () => false;
      const block = pane.view!.blocks.findIndex((candidate) => blockText(candidate) === joined);
      expect(pane.type(" ipadtyped", block).status).toBe("applied");
      await d.settle();
      pane.close();
      await d.settle();
    }
    const times: number[] = [];
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => {
      into.insert(into.length, joined);
      list.delete(list.toArray().indexOf(item), 1);
    });
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    for (let body = 0; body < BODIES; body++) {
      if (body) w.server.web("p", web.append(`Later ${body}`));
      const start = performance.now();
      await d.download();
      times.push(performance.now() - start);
    }
    const rows = (await d.edits()).map(({ typed }) => typed);
    return { times, rows, stored: await d.stored() };
  };
  const none = await timeWrites(false);
  const typed = await timeWrites(true);
  if (process.env.NIBLOFT_SESSION_MEASURE) {
    console.log(
      `body write, 6,015 blocks: no rows ${none.times[0]!.toFixed(1)} ms, then median ${median(none.times.slice(1)).toFixed(1)} ms; ` +
        `unsent typing, the join followed ${typed.times[0]!.toFixed(1)} ms, then median ${median(typed.times.slice(1)).toFixed(1)} ms`,
    );
  }
  expect(none.rows).toEqual([]);
  // The typing's row and the join's repair, once; the later bodies journal nothing.
  expect(typed.rows).toEqual([" ipadtyped", ""]);
  expect(typed.stored.getXmlFragment(DOCUMENT_FIELD).toString()).toContain(" ipadtyped");
  none.stored.destroy();
  typed.stored.destroy();
  // Loose, as above: a rebuild that grew with something other than the Document would show here.
  expect(median(typed.times.slice(1))).toBeLessThan(2_000);
});
