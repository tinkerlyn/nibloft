import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, plainText } from "./model.mjs";
import { waitUntil } from "./wait.mjs";

/**
 * Edits that move text while another device edits it (the README, "Edits that move text"), with the real server, a
 * real browser and the iPad's code: two iPads, a kill between the move and its repair, the repair running after two
 * reads and meeting undo. `faults.mixed.mjs` holds the scenarios of the faults this removed.
 */

const applied = (acks) => acks.every(({ status }) => status === "applied");
const blockTexts = (doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((block) => plainText(block));
/** Every observed side shows each token once. */
function onceEverywhere(texts, tokens) {
  for (const [side, text] of Object.entries(texts)) {
    for (const token of tokens) expect(count(text, token), `${token} in ${side}: ${JSON.stringify(text)}`).toBe(1);
  }
}
const joined = ["Alpha lineBeta line wjoinlost"];
const tokens = ["Alpha line", "Beta line", "wjoinlost"];

/** A page of two paragraphs, "Alpha line" and "Beta line", open on the iPad and in the browser. */
async function twoLines() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  return { w, ipad, pageId, pane, tab };
}

it("two iPads join offline while the browser types into the joined paragraph: every text once on every side", async () => {
  const { w, ipad, pageId, pane, tab } = await twoLines();
  const other = await w.device(join(dirname(ipad.directory), "second-ipad"));
  expect(await other.syncCatalog()).toEqual({ phase: "idle" });
  const otherPane = other.open(pageId);
  await other.settle();
  expect(otherPane.text()).toEqual(["Alpha line", "Beta line"]);
  w.network.online = false;
  expect(applied(pane.joinBackward("Beta"))).toBe(true);
  expect(applied(otherPane.joinBackward("Beta"))).toBe(true);
  await ipad.drafts.journal.settled();
  await other.drafts.journal.settled();
  await tab.typeEnd(1, " wjoinlost");
  await w.waitStored(pageId, ["wjoinlost"]);
  w.network.online = true;
  // The first reads the typing and sends its join with the rescue; the second reads that join before it sends its own.
  await ipad.reconnected();
  await other.reconnected();
  await w.converge(pageId, ipad, tab);
  await w.converge(pageId, other, tab);
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(joined);
  onceEverywhere(await w.observe(pageId, ipad, pane, tab), tokens);
  onceEverywhere(await w.observe(pageId, other, otherPane, tab), tokens);
});

it("killed between the join and its repair: the relaunched iPad's sender reads and repairs before it sends", async () => {
  const { w, ipad, pageId, pane, tab } = await twoLines();
  w.network.online = false;
  expect(applied(pane.joinBackward("Beta"))).toBe(true);
  await ipad.drafts.journal.settled();
  ipad.kill();
  await tab.typeEnd(1, " wjoinlost");
  await w.waitStored(pageId, ["wjoinlost"]);
  w.network.online = true;
  const relaunched = await w.device(ipad.directory);
  // No pane is open: the sender builds the page from the replica, reads the server and repairs, then sends.
  await relaunched.flush();
  await waitUntil(() => w.serverText(pageId).includes(joined[0]), { what: "the join and its rescue to reach the room" });
  const view = relaunched.open(pageId);
  await relaunched.settle();
  await w.converge(pageId, relaunched, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(joined);
  onceEverywhere(await w.observe(pageId, relaunched, view, tab), tokens);
});

it("the repair runs after two reads and meets undo: every text once on every side", async () => {
  const { w, ipad, pageId, pane, tab } = await twoLines();
  w.network.holdUpdates = true;
  expect(applied(pane.joinBackward("Beta"))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, " wjoinlost");
  await w.waitStored(pageId, ["wjoinlost"]);
  // The first probe reads the typing and the repair rescues it; the second finds nothing more to do.
  await ipad.poll();
  expect(pane.text()).toEqual(joined);
  await ipad.poll();
  expect(pane.text()).toEqual(joined);
  // The repair wrote into the joined paragraph in its own origin: the join's undo step went with it.
  expect(pane.batch([{ type: "undo" }]).map(({ status }) => status)).toEqual(["refused"]);
  w.network.holdUpdates = false;
  await ipad.sendHeld();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(joined);
  onceEverywhere(await w.observe(pageId, ipad, pane, tab), tokens);
});

it("an Enter every three seconds for two minutes, the page open: a read before each send of a move, and no request refused", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page(
    Array.from({ length: 40 }, (_, i) => paragraph(`Paragraph ${i} of the page`)),
    ipad,
  );
  const pane = ipad.open(pageId);
  await ipad.settle();
  const mark = w.requests.length;
  // The requests of each three seconds; the server counts 30 a minute per device session, the three routes together.
  const perStep = [];
  for (let step = 0; step < 40; step++) {
    // Typing, then Enter inside what was typed six seconds before: the server has that text by now, so its shorter half
    // goes to a new paragraph as a move the browser may write into. (Enter inside typing that is still to be sent moves
    // nothing the browser has, and needs no read.)
    expect(applied(pane.typeEnd(step, ` k${step}z tail`))).toBe(true);
    if (step >= 2) expect(applied(pane.splitAt(`k${step - 2}z`))).toBe(true);
    const before = w.requests.length;
    await w.advance(3_000);
    await ipad.settle();
    perStep.push(w.requests.length - before);
  }
  await ipad.poll();
  const made = w.requests.slice(mark);
  const kinds = Object.groupBy(made, ({ kind }) => kind);
  const busiest = Math.max(...perStep.map((_, at) => perStep.slice(Math.max(0, at - 19), at + 1).reduce((a, b) => a + b, 0)));
  if (process.env.MOVES_BUDGET_REPORT)
    console.log("requests over two minutes:", { updates: kinds.updates?.length, snapshot: kinds.snapshot?.length, changes: kinds.changes?.length, busiest });
  expect(made.filter(({ status }) => status !== 200)).toEqual([]);
  expect(kinds.snapshot?.length ?? 0).toBeGreaterThanOrEqual((kinds.updates?.length ?? 0) - 1);
  expect(busiest).toBeLessThanOrEqual(30);
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0)).toEqual([]);
  const text = w.serverText(pageId);
  for (let step = 0; step < 40; step++) expect(count(text, `k${step}z`), `k${step}z`).toBe(1);
});
