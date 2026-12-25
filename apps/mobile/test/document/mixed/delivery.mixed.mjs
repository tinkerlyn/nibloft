import { expect, it } from "vitest";
import { ConnectionError } from "../../../src/connection/errors";
import { mixedWorld, paragraph } from "./harness.mjs";
import { expectOnceInOrder, seesOpen, waitsFor124 } from "./expect.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");

const updatesSince = (w, mark) => w.requests.slice(mark).filter((entry) => entry.kind === "updates");

/**
 * Notes the rows the iPad's replica holds as sent (local rows the server acknowledged) in `ledger`, by ID. Called
 * after each send, before a probe may fold acknowledged rows into a newer body.
 */
async function noteSent(ipad, pageId, ledger) {
  for (const row of await ipad.rows(pageId)) if (row.origin === "local" && row.acknowledged === 1) ledger.set(row.id, row);
}

/**
 * Each row the replica recorded as sent has exactly one receipt on the server, under its ID and for its bytes; the
 * server holds no other Document receipt, and no two receipts are for the same bytes (nothing was accepted twice).
 */
function expectOneReceiptPerRow(w, pageId, ledger) {
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const receipts = w.receipts();
  expect(receipts.map(({ id, hash }) => ({ id, hash })).sort(byId)).toEqual([...ledger.values()].map((row) => w.receiptOf(pageId, row)).sort(byId));
  expect(new Set(receipts.map(({ hash }) => hash)).size).toBe(receipts.length);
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
  const ledger = new Map();
  await ipad.reconnected();
  expect(await unsent(ipad, pageId)).toEqual([]);
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ioffone", "ioffthree"], ["iofftwo"], ["wonlineone"], ["wonlinetwo"]]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(await unsent(ipad, pageId)).toEqual([]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});

/**
 * The iPad is killed with offline edits and relaunched, `online` or `offline`; then it is killed again after a request
 * left and before its reply.
 */
async function killedTwice(relaunch, see = seesOpen) {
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
  if (relaunch === "online") {
    w.network.online = true;
    // No send leaves before the page is seen with what the iPad had stored.
    w.network.holdUpdates = true;
  }
  ipad = await w.device();
  if (relaunch === "online") await ipad.launched();
  pane = ipad.open(pageId);
  await ipad.settle();
  see(ipad.state(pageId));
  const [killed, other] = pane.text();
  expect(killed).toBe("Kill ikillone start");
  expect(other.replace(relaunch === "online" ? " wwhiledead" : "", "")).toBe("Other ikilltwo line");
  expect((await unsent(ipad, pageId)).length).toBeGreaterThan(0);
  w.network.holdUpdates = false;
  w.network.online = true;
  const ledger = new Map();
  await ipad.reconnected();
  expect(await unsent(ipad, pageId)).toEqual([]);
  await noteSent(ipad, pageId, ledger);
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
  await noteSent(ipad, pageId, ledger);

  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ikillone", "idispatched"], ["ikilltwo"], ["wwhiledead"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
}

const KILLED = "relaunches with every committed edit and sends each once; a row killed after dispatch is replayed with its saved outcome";
it(`after a kill, ${KILLED}`, () => killedTwice("online"));
it.fails(
  `FAULT: after a kill, relaunched without a connection, ${KILLED}: the page is closed at the relaunch (waits for the fix of issue 124)`,
  waitsFor124((see) => killedTwice("offline", see)),
);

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
  const ledger = new Map();
  await noteSent(ipad, pageId, ledger);

  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ilostreply"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
});

it("keeps what the iPad types while a send is in flight and sends it after the reply, once", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Flight start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Flight", " iflightone"))).toBe(true);
  await ipad.drafts.journal.settled();
  let first;
  let during;
  // The server has applied the request; before its reply reaches the iPad, the person types on.
  w.network.onUpdate = (entry) => {
    w.network.onUpdate = undefined;
    first = entry;
    return async () => {
      expect(applied(pane.typeAt("iflightone", " iflighttwo"))).toBe(true);
      await ipad.drafts.journal.settled();
      during = (await unsent(ipad, pageId)).map(({ id }) => id);
    };
  };
  await w.advance(2_000);
  await ipad.settle();
  expect(first.status).toBe(200);
  // The reply acknowledged the request's rows only: the row typed meanwhile was never sent and still waits.
  const sentIds = first.updates.map(({ id }) => id);
  const typedMeanwhile = during.filter((id) => !sentIds.includes(id));
  expect(typedMeanwhile).toHaveLength(1);
  expect((await unsent(ipad, pageId)).map(({ id }) => id)).toEqual(typedMeanwhile);
  expect(w.storedText(pageId)).not.toContain("iflighttwo");

  const ledger = new Map();
  await ipad.flush();
  expect(await unsent(ipad, pageId)).toEqual([]);
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["iflightone", "iflighttwo"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});

it("after a lost reply, keeps what the iPad types during the back-off and retries the dispatched row first, unchanged", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Backoff start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Backoff", " ibackone"))).toBe(true);
  await ipad.drafts.journal.settled();
  // The reply is lost, and so is the reply to the retry the sender makes at once (README, Passes): the sender backs
  // off with the dispatched row still unacknowledged.
  const dropped = [];
  w.network.onUpdate = (entry) => {
    dropped.push(entry);
    if (dropped.length === 2) w.network.onUpdate = undefined;
    return "drop";
  };
  await w.advance(2_000);
  await ipad.settle();
  expect(dropped.map(({ status }) => status)).toEqual([200, 200]);
  const [first] = dropped;
  expect(dropped[1].updates).toEqual(first.updates);
  expect((await unsent(ipad, pageId)).map(({ id }) => id)).toEqual(first.updates.map(({ id }) => id));
  // Typing while the sender backs off.
  expect(applied(pane.typeAt("ibackone", " ibacktwo"))).toBe(true);
  await ipad.drafts.journal.settled();
  const mark = w.requests.length;
  await w.advance(60_000);
  await ipad.settle();
  await ipad.flush();
  const sent = updatesSince(w, mark)
    .filter((entry) => entry.status === 200)
    .flatMap((entry) => entry.updates);
  // The dispatched row goes first with its ID and bytes; what was typed after it goes under an ID of its own.
  expect(sent[0]).toEqual(first.updates[0]);
  expect(sent.slice(1).map(({ id }) => id)).not.toContain(first.updates[0].id);
  expect(sent.length).toBeGreaterThanOrEqual(2);
  expect(await unsent(ipad, pageId)).toEqual([]);
  const ledger = new Map();
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ibackone", "ibacktwo"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});

it("after a kill after dispatch, a relaunch typed into before the replay replays the dispatched row unchanged and sends the new typing under its own ID", async () => {
  const w = await mixedWorld();
  let ipad = await w.device();
  const pageId = await w.page([paragraph("Replay start")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Replay", " idispatched"))).toBe(true);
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
  const afterApply = { state: Buffer.from(w.contentState(pageId)), history: w.history(pageId), stamp: w.stamp(pageId) };

  // The relaunch cannot send yet, and the person types before the dispatched row is replayed.
  w.network.holdUpdates = true;
  ipad = await w.device();
  pane = ipad.open(pageId);
  await ipad.settle();
  expect(pane.text()).toEqual(["Replay idispatched start"]);
  expect(applied(pane.typeAt("idispatched", " iafterlaunch"))).toBe(true);
  await ipad.drafts.journal.settled();
  const waiting = await unsent(ipad, pageId);
  expect(waiting.map(({ id }) => id)).toContain(first.updates[0].id);
  expect(waiting).toHaveLength(2);

  w.network.holdUpdates = false;
  const mark = w.requests.length;
  await ipad.sendHeld();
  const accepted = updatesSince(w, mark).filter((entry) => entry.status === 200);
  const sent = accepted.flatMap((entry) => entry.updates);
  const outcomes = accepted.flatMap((entry) => entry.outcomes);
  // The replay: the dispatched row's ID and bytes, answered with the outcome saved for them. The typing after the
  // relaunch is a row of its own, under a new ID.
  expect(sent[0]).toEqual(first.updates[0]);
  expect(outcomes[0]).toEqual(first.outcomes[0]);
  expect(sent).toHaveLength(2);
  expect(sent[1].id).not.toBe(first.updates[0].id);
  expect(await unsent(ipad, pageId)).toEqual([]);
  // The replay itself changed nothing: the history kept no second version of the dispatched row.
  expect(w.history(pageId)).toEqual(afterApply.history);
  const ledger = new Map();
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["idispatched", "iafterlaunch"]]);
  // The first launch's row has its receipt from before the kill; the relaunch noted the replayed row and the new one.
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});

it("after a request lost before it reached the server, sends it again with the same ID and bytes, and the server applies it once", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Lost start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Lost", " ineverarrived"))).toBe(true);
  await ipad.drafts.journal.settled();
  let first;
  w.network.onUpdate = (entry) => {
    w.network.onUpdate = undefined;
    first = entry;
    return "lose";
  };
  const mark = w.requests.length;
  await w.advance(2_000);
  await ipad.settle();
  await w.advance(60_000);
  await ipad.settle();
  expect(first.status).toBe("lost");
  // The sender cannot tell a lost request from a lost reply: it sends the same ID and bytes again (at once, then
  // with backoff) until a reply comes.
  const retries = updatesSince(w, mark).filter((entry) => entry !== first);
  expect(retries.length).toBeGreaterThanOrEqual(1);
  for (const retry of retries) expect(retry.updates).toEqual(first.updates);
  expect(retries.at(-1).status).toBe(200);
  expect(await unsent(ipad, pageId)).toEqual([]);
  const ledger = new Map();
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ineverarrived"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});

it("after six lost requests in a row, keeps the row and sends it with the same ID and bytes until a reply comes", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Streak start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  expect(applied(pane.typeAt("Streak", " ilongoutage"))).toBe(true);
  await ipad.drafts.journal.settled();
  // Six requests in a row never reach the server, as on a link that times out for a minute; the seventh gets through.
  const lost = [];
  w.network.onUpdate = (entry) => {
    if (lost.length === 6) {
      w.network.onUpdate = undefined;
      return undefined;
    }
    lost.push(entry);
    return "lose";
  };
  const mark = w.requests.length;
  // The back-off waits 0, 2, 4, 8, 16 and 32 s between attempts. The clock moves in steps of five seconds (a timer
  // set while a step runs is due from that step on), for at most five minutes, then one more minute: no further send.
  for (let step = 0; step < 60 && updatesSince(w, mark).length < 7; step++) {
    await w.advance(5_000);
    await ipad.settle();
  }
  await w.advance(60_000);
  await ipad.settle();
  expect(lost.length).toBe(6);
  const attempts = updatesSince(w, mark);
  expect(attempts.map(({ status }) => status)).toEqual([...Array(6).fill("lost"), 200]);
  for (const attempt of attempts) expect(attempt.updates).toEqual(lost[0].updates);
  expect(await unsent(ipad, pageId)).toEqual([]);
  const ledger = new Map();
  await noteSent(ipad, pageId, ledger);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ilongoutage"]]);
  expectOneReceiptPerRow(w, pageId, ledger);
  expect(w.web.errors).toEqual([]);
});
