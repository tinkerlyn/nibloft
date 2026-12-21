import { expect, it } from "vitest";
import { ConnectionError } from "../../../src/connection/errors";
import { mixedWorld, paragraph } from "./harness.mjs";
import { expectOnceInOrder } from "./expect.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");

/** Every row the iPad sent reached the server once: one receipt each, under the ID it was sent with. */
function expectOneReceiptPerRow(w) {
  const sent = [...new Set(w.sentRows().map(({ id }) => id))].sort();
  const receipts = w.receipts();
  expect(receipts.map(({ id }) => id.replace(/^document:/, "")).sort()).toEqual(sent);
}

/** The local rows of the page that are not acknowledged yet. */
const unsent = async (ipad, pageId) => (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);

it("merges what the iPad typed offline with what the web typed meanwhile once it reconnects", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Shared start"), paragraph("Second line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  w.network.online = false;
  expect(applied(pane.typeAt("Shared", " ioffone"))).toBe(true);
  await tab.typeAt("Shared", " wonlineone");
  expect(applied(pane.typeAt("Second", " iofftwo"))).toBe(true);
  expect(applied(pane.typeAt("ioffone", " ioffthree"))).toBe(true);
  await tab.typeAt("Second", " wonlinetwo");
  // Time passes offline: the sender's schedule comes due and probes would, but nothing leaves the iPad.
  const before = w.requests.length;
  await w.advance(30_000);
  await ipad.settle();
  expect(w.requests.length).toBe(before);
  expect(await unsent(ipad, pageId)).toHaveLength(3);
  expect(pane.text()).toEqual(["Shared ioffone ioffthree start", "Second iofftwo line"]);
  expect(await tab.plain()).toBe("Shared wonlineone start\nSecond wonlinetwo line\n");

  w.network.online = true;
  ipad.sessions.resume();
  ipad.drafts.sender.resume();
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ioffone", "ioffthree"], ["iofftwo"], ["wonlineone"], ["wonlinetwo"]]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(await unsent(ipad, pageId)).toEqual([]);
  expectOneReceiptPerRow(w);
  expect(w.web.errors).toEqual([]);
});

it("after a kill, relaunches with every committed edit and sends each once; a row killed after dispatch is replayed with its saved outcome", async () => {
  const w = await mixedWorld();
  let ipad = await w.device();
  const pageId = await w.page([paragraph("Kill start"), paragraph("Other line")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  // Offline edits, committed, then the process dies without closing its replica.
  w.network.online = false;
  expect(applied(pane.typeAt("Kill", " ikillone"))).toBe(true);
  expect(applied(pane.typeAt("Other", " ikilltwo"))).toBe(true);
  await ipad.drafts.journal.settled();
  const committed = (await unsent(ipad, pageId)).map(({ id }) => id);
  expect(committed).toHaveLength(2);
  ipad.kill();
  await tab.typeAt("Other", " wwhiledead");

  // Relaunch from the same files: the edits are there, and go out once the connection is back.
  ipad = await w.device();
  pane = ipad.open(pageId);
  await ipad.settle();
  expect(pane.text()).toEqual(["Kill ikillone start", "Other ikilltwo line"]);
  w.network.online = true;
  ipad.sessions.resume();
  ipad.drafts.sender.resume();
  await w.converge(pageId, ipad, tab);
  // Rows never dispatched may be merged into one under a new ID before they leave (README, Journal: Merging).
  expect(w.sentRows()).toHaveLength(1);
  expect(committed).not.toContain(w.sentRows()[0].id);

  // Killed after the request left and before its reply: the server applied it, the iPad never learned.
  expect(applied(pane.typeAt("ikillone", " idispatched"))).toBe(true);
  await ipad.drafts.journal.settled();
  const dying = ipad;
  let first;
  w.network.onUpdate = (entry) => {
    w.network.onUpdate = undefined;
    first = entry;
    return async () => {
      dying.kill();
      throw new ConnectionError("cancelled");
    };
  };
  await w.advance(2_000);
  await dying.settle().catch(() => undefined);
  expect(first.status).toBe(200);
  await tab.waitFor("idispatched");
  const afterApply = { state: Buffer.from(w.contentState(pageId)), receipts: w.receipts(), history: w.history(pageId), stamp: w.stamp(pageId) };
  expect(afterApply.receipts.map(({ id }) => id)).toContain(`document:${first.updates[0].id}`);

  const mark = w.requests.length;
  ipad = await w.device();
  pane = ipad.open(pageId);
  await ipad.settle();
  await ipad.flush();
  const replays = w.requests.slice(mark).filter((entry) => entry.kind === "updates");
  expect(replays).toHaveLength(1);
  const [replay] = replays;
  // The same ID and bytes, answered with the outcome saved for them.
  expect(replay.updates).toEqual(first.updates);
  expect(replay.outcomes).toEqual(first.outcomes);
  // The replay wrote nothing: body, receipts, history and the edit stamp are as the first request left them.
  expect(Buffer.from(w.contentState(pageId)).equals(afterApply.state)).toBe(true);
  expect(w.receipts()).toEqual(afterApply.receipts);
  expect(w.history(pageId)).toEqual(afterApply.history);
  expect(w.stamp(pageId)).toEqual(afterApply.stamp);
  expect(await unsent(ipad, pageId)).toEqual([]);

  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ikillone", "idispatched"], ["ikilltwo"], ["wwhiledead"]]);
  expectOneReceiptPerRow(w);
  expect(w.web.errors).toEqual([]);
});

it("after a lost reply, retries with the same IDs and bytes and the replay changes nothing on the server", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Reply start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Reply", " ilostreply"))).toBe(true);
  await ipad.drafts.journal.settled();
  let first;
  let afterApply;
  let waiting;
  w.network.onUpdate = (entry) => {
    w.network.onUpdate = undefined;
    first = entry;
    // The server applied the request; its reply is lost on the way back.
    return async () => {
      afterApply = { state: Buffer.from(w.contentState(pageId)), receipts: w.receipts(), history: w.history(pageId), stamp: w.stamp(pageId) };
      waiting = (await unsent(ipad, pageId)).map(({ id }) => id);
      throw new ConnectionError("timeout", { delivery: "unknown" });
    };
  };
  await w.advance(2_000);
  await ipad.settle();
  expect(first.status).toBe(200);
  expect(waiting).toEqual(first.updates.map(({ id }) => id));
  await tab.waitFor("ilostreply");
  // The back-off ends and the sender tries again, as many times as it takes.
  await w.advance(60_000);
  await ipad.settle();
  const retries = w.requests.filter((entry) => entry.kind === "updates" && entry !== first);
  expect(retries.length).toBeGreaterThanOrEqual(1);
  for (const retry of retries) expect(retry.updates).toEqual(first.updates);
  expect(retries.at(-1).outcomes).toEqual(first.outcomes);
  expect(Buffer.from(w.contentState(pageId)).equals(afterApply.state)).toBe(true);
  expect(w.receipts()).toEqual(afterApply.receipts);
  expect(w.history(pageId)).toEqual(afterApply.history);
  expect(w.stamp(pageId)).toEqual(afterApply.stamp);
  expect(await unsent(ipad, pageId)).toEqual([]);

  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ilostreply"]]);
  expectOneReceiptPerRow(w);
});
