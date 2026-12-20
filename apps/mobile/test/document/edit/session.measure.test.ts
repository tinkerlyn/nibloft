import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { longDocument } from "../../../src/document/input/longDocument";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { world, type World } from "./session-fixture";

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
  const w = await world(cleanup);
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
