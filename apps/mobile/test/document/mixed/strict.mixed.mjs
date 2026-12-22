import { expect, it } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, plainText } from "./model.mjs";

/**
 * Strict Document updates (src/document/edit/README.md, "Sending and refusals") with the real server, a real browser
 * and the iPad's code: the iPad sends `"strict": true` because discovery advertises it; a refusal runs a round (read,
 * repair, naming row, recovery text) or falls back to a plain send. Each case checks the sender's counts. The read
 * before a send is measured as in `moves.mixed.mjs`; MOVES_BUDGET_REPORT=1 prints the requests.
 */

const applied = (acks) => acks.every(({ status }) => status === "applied");
const blockTexts = (doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((block) => plainText(block));
const noFallbacks = (counts) => Object.values(counts.fallbacks).every((value) => value === 0);
const listItem = (text) => ({ type: "listItem", content: [paragraph(text)] });

/** A page of `blocks`, open on an iPad that sends strict and in the browser. */
async function opened(blocks) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { strict: true });
  const pageId = await w.page(blocks, ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  return { w, ipad, pageId, pane, tab };
}

/** Backspace at the start of the browser's block holding `needle`. */
async function webJoin(tab, needle) {
  await tab.caret(needle, true);
  await tab.press("Backspace");
}

it("own typing in a paragraph the browser joins away: refused once, followed by the round, taken strict with no fallback", async () => {
  const { w, ipad, pageId, pane, tab } = await opened([paragraph("Alpha line"), paragraph("Beta line")]);
  w.network.online = false;
  expect(applied(pane.typeAt("Beta line", " ipadtyped"))).toBe(true);
  await ipad.drafts.journal.settled();
  await webJoin(tab, "Beta line");
  await w.waitStored(pageId, ["Alpha lineBeta line"]);
  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(["Alpha lineBeta line ipadtyped"]);
  expect(pane.text()).toEqual(["Alpha lineBeta line ipadtyped"]);
  const counts = ipad.drafts.sender.strictCounts();
  expect(noFallbacks(counts), JSON.stringify(counts)).toBe(true);
  // Every update request was strict.
  expect(w.requests.filter(({ kind }) => kind === "updates").every(({ strict }) => strict)).toBe(true);
  expect(await ipad.recovered(pageId)).toBeUndefined();
});

it("an item typed into a list the browser deletes: recovery text once, named, and the page is the browser's", async () => {
  const { w, ipad, pageId, pane, tab } = await opened([paragraph("Intro"), { type: "bulletList", content: [listItem("one"), listItem("two")] }]);
  w.network.online = false;
  expect(applied(pane.splitAt("two"))).toBe(true);
  expect(applied(pane.typeEnd(-1, "three"))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.setContent({ type: "doc", content: [paragraph("Intro")] });
  await tab.ready();
  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(["Intro"]);
  expect(await ipad.recovered(pageId)).toBe("three");
  const counts = ipad.drafts.sender.strictCounts();
  expect(counts, JSON.stringify(counts)).toMatchObject({ refusals: 1, named: 1, recovered: 1 });
  expect(noFallbacks(counts)).toBe(true);
  expect(count(w.serverText(pageId), "three")).toBe(0);
  expect(pane.text()).toEqual(["Intro"]);
});

it("decided: the iPad deletes a paragraph the browser typed into, no move: delete wins, through the counted fallback", async () => {
  const { w, ipad, pageId, pane, tab } = await opened([paragraph("Alpha"), paragraph("Beta"), paragraph("Gamma")]);
  w.network.online = false;
  const beta = pane.find("Beta");
  expect(applied(pane.batch([{ type: "delete", range: { from: { block: beta.block.ref, offset: 0 }, to: { block: beta.block.ref, offset: 4 } } }]))).toBe(true);
  expect(applied(pane.batch([{ type: "joinBackward", at: { block: pane.blocks()[1].ref, offset: 0 } }]))).toBe(true);
  expect(pane.text()).toEqual(["Alpha", "Gamma"]);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, " webtyped");
  await w.waitStored(pageId, ["webtyped"]);
  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(["Alpha", "Gamma"]);
  const counts = ipad.drafts.sender.strictCounts();
  expect(counts, JSON.stringify(counts)).toMatchObject({ refusals: 1, fallbacks: { unaccounted: 1 } });
  expect(w.requests.find(({ code }) => code === "document_update_hides_content")).toBeDefined();
});

it("decided: a hard break the iPad added in a paragraph the browser joins away is named and lost; the text stays once", async () => {
  const { w, ipad, pageId, pane, tab } = await opened([paragraph("Alpha line"), paragraph("Beta line")]);
  w.network.online = false;
  expect(applied(pane.typeAt("Beta", "\u2028"))).toBe(true);
  await ipad.drafts.journal.settled();
  await webJoin(tab, "Beta");
  await w.waitStored(pageId, ["Alpha lineBeta line"]);
  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  expect(blockTexts(w.serverDoc(pageId))).toEqual(["Alpha lineBeta line"]);
  const counts = ipad.drafts.sender.strictCounts();
  expect(counts, JSON.stringify(counts)).toMatchObject({ refusals: 1, named: 1, recovered: 0 });
  expect(noFallbacks(counts)).toBe(true);
  expect(count(w.serverText(pageId), "Beta")).toBe(1);
});

/** The requests of `steps` edits, one every three seconds, as `moves.mixed.mjs` measures them. */
async function measure(edit, { strict = true } = {}) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { strict });
  const pageId = await w.page(
    Array.from({ length: 40 }, (_, i) => paragraph(`Paragraph ${i} of the page`)),
    ipad,
  );
  const pane = ipad.open(pageId);
  await ipad.settle();
  const mark = w.requests.length;
  const reads = ipad.senderReads();
  const perStep = [];
  for (let step = 0; step < 40; step++) {
    edit(pane, step);
    const before = w.requests.length;
    await w.advance(3_000);
    await ipad.settle();
    perStep.push(w.requests.length - before);
  }
  await ipad.poll();
  const made = w.requests.slice(mark);
  const kinds = Object.groupBy(made, ({ kind }) => kind);
  const busiest = Math.max(...perStep.map((_, at) => perStep.slice(Math.max(0, at - 19), at + 1).reduce((a, b) => a + b, 0)));
  const report = {
    updates: kinds.updates?.length ?? 0,
    snapshot: kinds.snapshot?.length ?? 0,
    senderReads: ipad.senderReads() - reads,
    changes: kinds.changes?.length ?? 0,
    busiest,
  };
  expect(made.filter(({ status }) => status !== 200)).toEqual([]);
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0)).toEqual([]);
  return { w, ipad, pageId, report, made };
}

it("strict, an Enter inside own typing every three seconds for two minutes: a read only when the typing reached the server first", async () => {
  const { report, made, ipad } = await measure((pane, step) => {
    expect(applied(pane.typeEnd(step, ` k${step}z tail`))).toBe(true);
    expect(applied(pane.splitAt(`k${step}z`))).toBe(true);
  });
  if (process.env.MOVES_BUDGET_REPORT) console.log("strict, Enter after typing, two minutes:", report);
  // Every update request is strict. The sender reads only before a send whose Enter moved typing an earlier request
  // already took (the server then holds the moved text); without strict it reads before every send (below).
  expect(made.filter(({ kind }) => kind === "updates").every(({ strict }) => strict)).toBe(true);
  expect(report.senderReads).toBeLessThan(report.updates - 1);
  expect(ipad.drafts.sender.strictCounts().refusals).toBe(0);
  expect(report.busiest).toBeLessThanOrEqual(30);
});

it("strict, an Enter in the middle of a paragraph the server holds every three seconds for two minutes: a read before each send", async () => {
  const { report, ipad } = await measure((pane, step) => {
    expect(applied(pane.splitAt(`Paragraph ${step} of`))).toBe(true);
  });
  if (process.env.MOVES_BUDGET_REPORT) console.log("strict, Enter mid-paragraph, two minutes:", report);
  expect(report.senderReads).toBeGreaterThanOrEqual(report.updates - 1);
  expect(ipad.drafts.sender.strictCounts().refusals).toBe(0);
  expect(report.busiest).toBeLessThanOrEqual(30);
});

it("without strict, an Enter inside own typing: a read before each send, for comparison", async () => {
  const { report } = await measure(
    (pane, step) => {
      expect(applied(pane.typeEnd(step, ` k${step}z tail`))).toBe(true);
      expect(applied(pane.splitAt(`k${step}z`))).toBe(true);
    },
    { strict: false },
  );
  if (process.env.MOVES_BUDGET_REPORT) console.log("plain, Enter after typing, two minutes:", report);
  expect(report.senderReads).toBeGreaterThanOrEqual(report.updates - 1);
  expect(report.busiest).toBeLessThanOrEqual(30);
});

it("without strict, an Enter in the middle of a paragraph the server holds: the same reads, for comparison", async () => {
  const { report } = await measure(
    (pane, step) => {
      expect(applied(pane.splitAt(`Paragraph ${step} of`))).toBe(true);
    },
    { strict: false },
  );
  if (process.env.MOVES_BUDGET_REPORT) console.log("plain, Enter mid-paragraph, two minutes:", report);
  expect(report.senderReads).toBeGreaterThanOrEqual(report.updates - 1);
  expect(report.busiest).toBeLessThanOrEqual(30);
});
