import { expect, it } from "vitest";
import * as Y from "yjs";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { count, plainText } from "./model.mjs";

/**
 * What the editor screen drives through `DocumentEditing`, with the slot's gates (`sync/native.ts`): a replica restored
 * from a device backup, the app in the background, the sender's Retry, Discard and Copy under a block, a server that
 * stops advertising Document updates, a batch the view computed against an older revision, and reads that fail.
 */

const applied = (acks) => acks.every(({ status }) => status === "applied");
const unsent = async (ipad, pageId) => (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);
const since = (w, mark, kind) => w.requests.slice(mark).filter((entry) => entry.kind === kind);
/** The IDs of the rows the server applied since `mark`, one per row per successful request. */
const appliedSince = (w, mark) =>
  since(w, mark, "updates")
    .filter((entry) => entry.status === 200)
    .flatMap((entry) => entry.updates.map(({ id }) => id));

/** Each side holds `needle` exactly once: the browser, the stored body and the iPad's editing document. */
async function onceEverywhere(w, ipad, pageId, tab, needle) {
  await w.converge(pageId, ipad, tab);
  expect(count(await tab.plain(), needle), `the browser: ${await tab.plain()}`).toBe(1);
  expect(count(w.storedText(pageId), needle), `stored: ${w.storedText(pageId)}`).toBe(1);
  expect(count(ipad.modelText(pageId), needle), `the iPad: ${ipad.modelText(pageId)}`).toBe(1);
}

/** `see` takes the state in which the page is open before the first sync. */
async function restoredFromDeviceBackup(see) {
  const w = await mixedWorld();
  let ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  // Typing the server never got before the backup was taken.
  w.network.holdUpdates = true;
  expect(applied(pane.typeAt("Alpha", " ibackup"))).toBe(true);
  await ipad.flush();
  expect(await unsent(ipad, pageId)).toHaveLength(1);
  ipad.kill();
  w.network.holdUpdates = false;

  // The backup comes back on a new install, which has no connection yet.
  w.restoreFromBackup();
  w.network.online = false;
  ipad = await w.device();
  expect(ipad.replica.restoredFromBackup).toBe(true);
  pane = ipad.open(pageId);
  await ipad.settle();
  if (see) {
    see(ipad.state(pageId));
    expect(pane.text().join("\n")).toContain("Alpha ibackup line");
    expect(pane.typeAt("Beta", "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
  }
  // Nothing is sent while it is restored, however long it waits and whatever the browser does meanwhile, nor when the
  // connection returns and the sender asks before the sync.
  const mark = w.requests.length;
  await tab.typeAt("Beta", " wduring");
  await w.waitStored(pageId, ["wduring"]);
  await ipad.flush();
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  w.network.online = true;
  ipad.drafts.sender.resume();
  await ipad.drafts.sender.flush(ipad.context);
  expect(ipad.replica.restoredFromBackup).toBe(true);
  expect(since(w, mark, "updates")).toEqual([]);

  // Sync acknowledges the restore: the session reopens by itself (DocumentEditing) and the row is sent once.
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  expect(ipad.replica.restoredFromBackup).toBe(false);
  await ipad.settle();
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  await ipad.flush();
  const rows = (await ipad.rows(pageId)).filter((row) => row.origin === "local");
  expect(rows.every((row) => row.acknowledged === 1)).toBe(true);
  expect(appliedSince(w, mark)).toEqual(rows.map((row) => row.id));
  await onceEverywhere(w, ipad, pageId, tab, "ibackup");
  expect(count(w.storedText(pageId), "wduring")).toBe(1);
}

it("sends nothing from a replica restored from a device backup until sync acknowledges it, then its typing once", () => restoredFromDeviceBackup());
it("a replica restored from a device backup shows its page read-only until sync acknowledges it, then sends its typing once", () =>
  restoredFromDeviceBackup((state) => expect(state).toEqual({ status: "open", readOnly: "restored" })));

it("sends the typing once when the app moves to the background, probes nothing while there, and catches up in the foreground", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  expect(applied(pane.typeAt("Alpha", " iaway"))).toBe(true);
  const mark = w.requests.length;
  // `startAccountSync`: the editor's queued updates commit and are sent while the app still runs.
  await ipad.background();
  expect(appliedSince(w, mark)).toHaveLength(1);
  await w.waitStored(pageId, ["iaway"]);
  // In the background: no probe, no snapshot, no send, while the browser types.
  const quiet = w.requests.length;
  await tab.typeAt("Beta", " wwhile");
  await w.waitStored(pageId, ["wwhile"]);
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(quiet)).toEqual([]);
  expect(ipad.modelText(pageId)).not.toContain("wwhile");
  // Back in the foreground: the session probes at once and the browser's typing shows.
  await ipad.foreground();
  expect(ipad.modelText(pageId)).toContain("wwhile");
  await onceEverywhere(w, ipad, pageId, tab, "iaway");
  expect(count(ipad.modelText(pageId), "wwhile")).toBe(1);
  expect(appliedSince(w, mark)).toHaveLength(1);
});

it("sends nothing while the server stops advertising Document updates, and the typing once when it advertises them again", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await w.advertiseUpdates(false);
  const mark = w.requests.length;
  expect(applied(pane.typeAt("Alpha", " inoupdates"))).toBe(true);
  await ipad.flush();
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.flush();
  expect(since(w, mark, "updates")).toEqual([]);
  expect(await unsent(ipad, pageId)).toHaveLength(1);
  await w.advertiseUpdates(true);
  await ipad.flush();
  expect(appliedSince(w, mark)).toHaveLength(1);
  await onceEverywhere(w, ipad, pageId, tab, "inoupdates");
});

it("refuses a batch computed against an older revision as stale, applies nothing of it, and places the rebased batch where it was meant", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  // The view computes keys after "Beta" at its revision; before they arrive, the browser's typing before them lands.
  const before = pane.view.revision;
  const target = pane.target("Beta");
  await tab.typeAt("Beta", "wfirst ", { before: true });
  await w.waitStored(pageId, ["wfirst"]);
  await ipad.poll();
  expect(pane.view.revision).toBeGreaterThan(before);
  const at = pane.deliveries.length;
  pane.pane.receive({
    type: "edits",
    revision: before,
    edits: [{ sequence: 900, edit: { type: "insert", at: { block: target.ref, offset: target.offset }, text: "!" } }],
  });
  const acks = pane.deliveries.slice(at).find((delivery) => delivery.type === "acks").acks;
  expect(acks).toEqual([expect.objectContaining({ status: "refused", reason: "stale" })]);
  await ipad.settle();
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(ipad.modelText(pageId)).not.toContain("!");
  // Swift queues it again against the revision it now shows: the keys land right after "Beta", where they were typed.
  expect(applied(pane.typeAt("Beta", " irebased"))).toBe(true);
  await ipad.flush();
  await w.converge(pageId, ipad, tab);
  expect(await tab.plain()).toContain("wfirst Beta irebased line");
  await onceEverywhere(w, ipad, pageId, tab, "irebased");
});

const LIMIT = 16 * 1024 * 1024;
/**
 * Fills the page, with no room open, to `slack` bytes under the server's limit on a Document's state (16 MiB): another
 * client's long paragraph, stored as a web save stores it. Returns a function that deletes that paragraph again.
 */
function fillToLimit(w, pageId, slack) {
  const build = (length) => {
    const doc = new Y.Doc();
    // One client ID for every attempt: its encoded length is part of the state's size.
    doc.clientID = 123_456_789;
    Y.applyUpdate(doc, w.contentState(pageId));
    const vector = Y.encodeStateVector(doc);
    const filler = new Y.XmlElement("paragraph");
    doc.getXmlFragment("default").push([filler]);
    const text = new Y.XmlText();
    filler.push([text]);
    text.insert(0, "f".repeat(length));
    const result = { update: Y.encodeStateAsUpdate(doc, vector), size: Y.encodeStateAsUpdate(doc).length };
    doc.destroy();
    return result;
  };
  const first = build(LIMIT - 4096);
  const fill = build(LIMIT - 4096 + (LIMIT - slack - first.size));
  expect(fill.size).toBe(LIMIT - slack);
  w.installBody(pageId, fill.update);
  expect(w.contentState(pageId).length).toBe(LIMIT - slack);
  return () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, w.contentState(pageId));
    const vector = Y.encodeStateVector(doc);
    const fragment = doc.getXmlFragment("default");
    const index = fragment.toArray().findIndex((node) => node instanceof Y.XmlElement && plainText(node).startsWith("fff"));
    fragment.delete(index, 1);
    w.installBody(pageId, Y.encodeStateAsUpdate(doc, vector));
    doc.destroy();
  };
}

/** Unsent typing, then a page grown to the server's limit by someone else: the send is refused as too large. */
async function blockedTooLarge() {
  const w = await mixedWorld();
  // Without live rooms (MIXED_LIVE): the body is filled while the page's room is closed, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
  const pageId = await w.page([paragraph("Alpha line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  w.network.holdUpdates = true;
  expect(applied(pane.typeAt("Alpha", " itoolarge"))).toBe(true);
  await ipad.flush();
  const shrink = fillToLimit(w, pageId, 8);
  w.network.holdUpdates = false;
  const mark = w.requests.length;
  await ipad.sendHeld();
  expect(since(w, mark, "updates").map(({ status, code }) => [status, code])).toEqual([[413, "document_too_large"]]);
  // What the screen reads for its banner (`DocumentEditor`): the session read-only and the sender's too-large block,
  // which `editorBanner` shows with Retry, Discard and Copy (editor-screen.test.tsx).
  expect(await ipad.drafts.editorBlock(pageId)).toEqual(expect.objectContaining({ blocked: "too-large", draft: false }));
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: "too-large" });
  // Copy offers the typing.
  expect(await ipad.drafts.editorTyped(pageId)).toBe(" itoolarge");
  return { w, ipad, pageId, pane, mark, shrink };
}

/**
 * The server's write budget charges a request on a page this size its device session's whole minute (`budget.ts` in the
 * server's mobile Document routes): a Retry within it is told to wait (429), which is not what these tests look at.
 */
const BUDGET_WINDOW = 60_000;

it("under the sender's too-large block, offers the typing for Copy, keeps it through a refused Retry, and sends it once on a Retry after the page shrinks", async () => {
  const { w, ipad, pageId, mark, shrink } = await blockedTooLarge();
  // Retry, as the screen runs it (`sender.retry`, then a flush): refused again, nothing applied, the typing kept.
  await w.advance(BUDGET_WINDOW);
  await ipad.settle();
  await ipad.drafts.sender.retry(pageId);
  await ipad.flush();
  expect(since(w, mark, "updates").map(({ status }) => status)).toEqual([413, 413]);
  expect(await unsent(ipad, pageId)).toHaveLength(1);
  expect(w.storedText(pageId)).not.toContain("itoolarge");
  // The other client deletes its paragraph; the next Retry is applied once.
  shrink();
  expect(w.contentState(pageId).length).toBeLessThan(LIMIT / 2);
  await w.advance(BUDGET_WINDOW);
  await ipad.settle();
  await ipad.drafts.sender.retry(pageId);
  await ipad.flush();
  expect(appliedSince(w, mark)).toHaveLength(1);
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(await ipad.drafts.editorBlock(pageId)).toEqual(expect.objectContaining({ blocked: null }));
  expect(count(w.storedText(pageId), "itoolarge")).toBe(1);
  expect(w.storedText(pageId)).toContain("Alpha itoolarge line");
});

it("under the sender's too-large block, Discard drops the typing everywhere and sends nothing", async () => {
  const { w, ipad, pageId, mark } = await blockedTooLarge();
  // Discard, as the screen runs it once the person confirms: the rows go, then the session builds the page again.
  expect(await ipad.drafts.editorServerRows(pageId)).toBe(false);
  await ipad.drafts.discardEdits(pageId);
  ipad.sessions.session(pageId).retry();
  await ipad.settle();
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(await ipad.drafts.editorTyped(pageId)).toBe("");
  expect(await ipad.drafts.editorBlock(pageId)).toEqual(expect.objectContaining({ blocked: null }));
  expect(ipad.modelText(pageId)).not.toContain("itoolarge");
  expect(await ipad.recovered(pageId)).toBeUndefined();
  await ipad.flush();
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.flush();
  expect(since(w, mark, "updates")).toHaveLength(1);
  expect(w.storedText(pageId)).not.toContain("itoolarge");
});

/**
 * A read that fails while the iPad holds an unsent Backspace join and the browser has typed in the paragraph the join
 * removes. The next probe's reads are, in order, the session's read for moves (a `snapshot` with a state vector), the
 * `changes` check and the snapshot it pulls; `which` of them fails as `fault`: "lose" (never reaches the server) or
 * "drop" (the server answers, the reply is lost). The send follows the faulted probe at once.
 */
const readFaults = [
  { fault: "lose", which: 1, read: "the read for moves" },
  { fault: "drop", which: 1, read: "the read for moves" },
  { fault: "lose", which: 2, read: "the changes check" },
  { fault: "drop", which: 3, read: "the snapshot the changes check pulls" },
];
for (const { fault, which, read } of readFaults) {
  it(`keeps the browser's typing in a paragraph an unsent join removes when ${read} is ${fault === "lose" ? "lost" : "answered and its reply lost"}`, async () => {
    const w = await mixedWorld();
    // Without live rooms (MIXED_LIVE): this is about the ten-second check, whose requests a live read replaces.
    const ipad = await w.device(undefined, { live: false });
    const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
    const pane = ipad.open(pageId);
    await ipad.settle();
    const tab = await w.web.open(pageId);
    w.network.holdUpdates = true;
    expect(applied(pane.joinBackward("Beta"))).toBe(true);
    await ipad.flush();
    await tab.typeAt("Beta", " wlate");
    await w.waitStored(pageId, ["wlate"]);
    let reads = 0;
    w.network.onRead = () => (++reads === which ? fault : undefined);
    const mark = w.requests.length;
    await ipad.poll();
    w.network.onRead = undefined;
    // The fault was injected where it was meant: the probe's reads, in order, with the faulted one marked.
    const probe = w.requests.slice(mark).map((entry) => (entry.status === "lost" ? "lost" : entry.dropped ? "dropped" : entry.kind));
    const expected = ["snapshot", "changes", "snapshot"].slice(0, which);
    expected[which - 1] = fault === "lose" ? "lost" : "dropped";
    expect(probe.slice(0, which)).toEqual(expected);
    w.network.holdUpdates = false;
    await ipad.sendHeld();
    await w.converge(pageId, ipad, tab);
    expect(w.serverText(pageId)).toBe("Alpha lineBeta wlate line\n");
    await onceEverywhere(w, ipad, pageId, tab, "wlate");
    expect(await ipad.recovered(pageId)).toBeUndefined();
  });
}
