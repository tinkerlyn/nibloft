import { expect, it } from "vitest";
import { compactDocument } from "../../../src/storage";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { accessReturns, expectLocked, expectNothingSent, expectSentOnce, unsent } from "./locked.mjs";
import { count } from "./model.mjs";
import { expectOnceInOrder } from "./expect.mjs";
import { keptAnywhere, replicaTokens, updateTexts } from "./scan.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");
const updatesSince = (w, mark) => w.requests.slice(mark).filter((entry) => entry.kind === "updates");

function okJson(response) {
  expect(response.status, response.body).toBe(200);
  return JSON.parse(response.body);
}

const tables = [
  "download_pages",
  "document_updates",
  "document_snapshots",
  "document_heads",
  "document_edits",
  "document_trash",
  "replica_search_entries",
  "search_pages",
];
/** How many rows of each table hold the page. */
async function held(ipad, pageId) {
  const counts = {};
  for (const table of tables) counts[table] = (await ipad.replica.read(`SELECT count(*) AS n FROM ${table} WHERE page_id = ?`, [pageId]))[0].n;
  return counts;
}
const none = Object.fromEntries(tables.map((table) => [table, 0]));

/** The owner's text, the browser's typing and the iPad's own sent edit: all server data once access ends. */
const FOREIGN = ["qzxownertoken", "wbrowsertoken", "iackedtoken", "Owner wrote"];
const OWN = ["iunsentone", "iunsenttwo"];

/**
 * An open session on a page holding the owner's text, the browser's typing (remote rows), the iPad's sent edit
 * (acknowledged rows) and two unsent edits; with `enter`, also an unsent Enter in the middle of the owner's line,
 * whose row copies the shorter half of the line, the owner's words and the iPad's sent edit with it (the longer half
 * stays in place).
 */
async function revokeWithUnsent({ enter }) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Owner wrote qzxownertoken here")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.typeAt("here", " wbrowsertoken");
  await w.waitStored(pageId, ["wbrowsertoken"]);
  await ipad.poll();
  expect(applied(pane.typeAt("Owner", " iackedtoken"))).toBe(true);
  await ipad.flush();
  await ipad.poll();
  expect(applied(pane.typeAt("wbrowsertoken", " iunsentone"))).toBe(true);
  expect(applied(pane.typeAt("qzxownertoken", " iunsenttwo"))).toBe(true);
  if (enter) expect(applied(pane.splitAt("wrote"))).toBe(true);
  await ipad.drafts.journal.settled();
  expect(await unsent(ipad, pageId)).toHaveLength(enter ? 3 : 2);
  const before = await held(ipad, pageId);
  for (const table of ["download_pages", "document_updates", "document_heads", "document_edits", "replica_search_entries", "search_pages"]) {
    expect(before[table], `${table} before the revoke: ${JSON.stringify(before)}`).toBeGreaterThan(0);
  }
  // Each token the assertions below expect gone is there, found on its own: "gone" means something.
  const found = await replicaTokens(ipad.replica, [...FOREIGN, ...OWN]);
  for (const token of [...FOREIGN, ...OWN]) expect(found[token], `${token} before the revoke`).not.toEqual([]);
  if (enter) {
    // The Enter's unsent row carries other people's text (it is no typing of the iPad's).
    const rows = await unsent(ipad, pageId);
    expect(rows.some(({ bytes }) => updateTexts(bytes).some((text) => text.includes("Owner") && text.includes("iackedtoken")))).toBe(true);
  }

  const edits = await unsent(ipad, pageId);

  // Where a view that has not drawn the end yet would still send keys.
  const target = pane.target("Owner", { before: true });
  okJson(await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  return { w, ipad, pageId, pane, target, edits };
}

/**
 * After the revoke: the session ended and shows nothing, and the iPad keeps its unsent edits alone, locked
 * (`expectLocked`). Once access returns they are sent, and every word is there once.
 */
async function expectLockedThenSent(world) {
  const { w, ipad, pageId, pane, target, edits } = world;
  expect(ipad.state(pageId)).toEqual({ status: "ended" });
  expect(pane.text()).toEqual([]);
  expect(pane.typeInto(target, "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
  await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });
  await expectNothingSent(w, ipad, pageId, OWN);

  await accessReturns(world);
  await expectSentOnce(w, ipad, pageId, [...OWN, "qzxownertoken", "wbrowsertoken", "iackedtoken"]);
}

it("when the owner revokes the iPad's access during an open session with unsent edits, keeps those edits alone, locked, and sends them once when access returns", async () => {
  await expectLockedThenSent(await revokeWithUnsent({ enter: false }));
});

it("when access ends with an unsent Enter in the middle of another person's line, keeps the unsent edits alone, locked, and sends them once when access returns", async () => {
  const world = await revokeWithUnsent({ enter: true });
  await expectLockedThenSent(world);
  // The Enter is where it was made, once.
  expect(world.w.serverText(world.pageId)).toBe("Owner iackedtoken wrote\n qzxownertoken iunsenttwo here wbrowsertoken iunsentone\n");
});

it("after a revoke, neither the replica's database file nor its write-ahead log holds another person's text", async () => {
  const { ipad } = await revokeWithUnsent({ enter: false });
  expect(await keptAnywhere(ipad, FOREIGN)).toEqual(Object.fromEntries(FOREIGN.map((token) => [token, []])));
});

it("after a revoke with an unsent Enter, only its locked row holds other text: the half of the line it moved", async () => {
  const { ipad, pageId, edits } = await revokeWithUnsent({ enter: true });
  await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });
  const kept = await keptAnywhere(ipad, FOREIGN);
  expect(FOREIGN.filter((token) => kept[token].length)).toEqual(["iackedtoken"]);
});

/**
 * A Backspace join and own typing, both unsent, then the browser's typing in the paragraph the join removed, which the
 * iPad's next read rescues into the joined paragraph as an unsent repair row (the iPad editor's README, "Edits that move
 * text"); then `end` ends access. The iPad keeps the unsent rows alone, locked: the browser's rescued typing only in the
 * repair's row, and in no other place, decoded or raw, the write-ahead log included.
 */
async function endWithRepair(end) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha qzxownermove"), paragraph("Beta qzxsecondline")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  w.network.holdUpdates = true;
  expect(applied(pane.typeAt("qzxownermove", " iunsentmove"))).toBe(true);
  expect(applied(pane.joinBackward("Beta"))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, " wrescuetoken");
  await w.waitStored(pageId, ["wrescuetoken"]);
  await ipad.poll();
  expect(pane.text()).toEqual(["Alpha qzxownermove iunsentmoveBeta qzxsecondline wrescuetoken"]);
  await ipad.drafts.journal.settled();
  // The repair's unsent row carries the browser's typing (it is no typing of the iPad's).
  const rows = await unsent(ipad, pageId);
  expect(rows.some(({ bytes }) => updateTexts(bytes).some((text) => text.includes("wrescuetoken")))).toBe(true);
  await end({ w, tab, ipad, pageId });
  expect(ipad.state(pageId)).toEqual({ status: "ended" });
  expect(pane.text()).toEqual([]);
  await expectLocked(ipad, pageId, { edits: rows, own: ["iunsentmove"], foreign: ["wrescuetoken", "qzxownermove", "qzxsecondline"] });
  w.network.holdUpdates = false;
  return { w, ipad, pageId };
}

it("when access ends with an unsent repair that rescued the browser's typing, keeps the unsent rows alone, locked, and sends them once when access returns", async () => {
  const world = await endWithRepair(async ({ w, tab, ipad }) => {
    okJson(await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`));
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
  });
  const { w, ipad, pageId } = world;
  await expectNothingSent(w, ipad, pageId, ["iunsentmove"]);
  await accessReturns(world);
  await expectSentOnce(w, ipad, pageId, ["iunsentmove", "wrescuetoken", "qzxownermove", "qzxsecondline"]);
});

it("when access ends with an unsent Backspace join and the browser then types in the line it took, keeps that typing when access returns, the page closed on the iPad all along", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Alpha qzxownermove"), paragraph("Beta qzxsecondline")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  w.network.holdUpdates = true;
  expect(applied(pane.joinBackward("Beta"))).toBe(true);
  await ipad.drafts.journal.settled();
  pane.close();
  const edits = await unsent(ipad, pageId);
  expect(edits).toHaveLength(1);
  okJson(await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await expectLocked(ipad, pageId, { edits, own: [], foreign: ["qzxownermove", "qzxsecondline"] });
  w.network.holdUpdates = false;
  await tab.typeEnd(1, " wlatetoken");
  await w.waitStored(pageId, ["wlatetoken"]);
  await expectNothingSent(w, ipad, pageId, []);

  // The lock took the stored copy of the page with it: the sender reads the page again to repair the join before it goes.
  await accessReturns({ w, ipad });
  await expectSentOnce(w, ipad, pageId, ["qzxownermove", "qzxsecondline", "wlatetoken"]);
  expect(w.serverText(pageId)).toBe("Alpha qzxownermoveBeta qzxsecondline wlatetoken\n");
});

it("when a page with an unsent repair is deleted for good from the trash, keeps the unsent rows alone, locked, and sends nothing", async () => {
  const { w, ipad } = await endWithRepair(async ({ tab, ipad, pageId }) => {
    okJson(await tab.api("DELETE", `/pages/${pageId}`));
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
    // In the trash, the rows are held with their IDs and bytes (README, "Trash"); deleted for good, access ends.
    expect(await ipad.replica.read("SELECT page_id FROM document_trash")).toEqual([{ page_id: pageId }]);
    okJson(await tab.api("DELETE", `/pages/${pageId}/permanent`));
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
  });
  const requests = w.requests.length;
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests)).toEqual([]);
});

it("when access to several pages ends at once, one of them with a snapshot row, keeps nothing of any of them", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const ids = [];
  for (const n of [1, 2, 3]) ids.push(await w.page([paragraph(`Page ${n} qzxmultitoken${n} here`)], ipad, `Journal ${n}`));
  const tab = await w.web.open(ids[1]);
  await tab.typeAt("here", " wsnaptoken");
  await w.waitStored(ids[1], ["wsnaptoken"]);
  for (const [index, id] of ids.entries()) {
    const pane = ipad.open(id);
    await ipad.settle();
    await ipad.poll();
    expect(applied(pane.typeAt("here", ` isentmulti${index + 1}`))).toBe(true);
    await ipad.flush();
    pane.close();
    await ipad.settle();
  }
  // No screen or session writes a snapshot row today; the storage layer's compaction does, folding the page's rows
  // (the browser's typing and the iPad's sent edit) into one. A replica may hold one: access must end for it too.
  await ipad.replica.write((tx) => compactDocument(tx, ids[1]));
  expect((await held(ipad, ids[1])).document_snapshots).toBe(1);
  const tokens = ["qzxmultitoken1", "qzxmultitoken2", "qzxmultitoken3", "wsnaptoken", "isentmulti1", "isentmulti2", "isentmulti3"];
  const found = await replicaTokens(ipad.replica, tokens);
  for (const token of tokens) expect(found[token], `${token} before the revoke`).not.toEqual([]);
  // The snapshot holds page text the server wrote (which rows were left to fold depends on when a newer body came).
  expect(tokens.filter((token) => found[token].includes("document_snapshots.snapshot (decoded)"))).not.toEqual([]);
  for (const id of ids) expect((await held(ipad, id)).replica_search_entries, id).toBeGreaterThan(0);

  okJson(await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  for (const id of ids) expect(await held(ipad, id), id).toEqual(none);
  expect(await keptAnywhere(ipad, tokens)).toEqual(Object.fromEntries(tokens.map((token) => [token, []])));
  for (const id of ids) expect(await ipad.recovered(id)).toBeFalsy();
});

for (const [when, applies] of [
  ["before the server takes its request", false],
  ["after the server applied its request and before the reply", true],
]) {
  it(`when access ends while a request is in flight (${when}), keeps only what never reached the server, locked`, async () => {
    const w = await mixedWorld();
    const ipad = await w.device();
    const pageId = await w.page([paragraph("Owner wrote qzxflighttoken here")], ipad);
    const pane = ipad.open(pageId);
    await ipad.settle();
    expect(applied(pane.typeAt("here", " iflightword"))).toBe(true);
    await ipad.drafts.journal.settled();
    const revoke = async () => {
      const response = await w.owner.delete(`/api/workspaces/${w.workspaceId}/members/${w.writerId}`);
      expect(response.statusCode, response.body).toBe(200);
    };
    let first;
    w.network.onUpdate = async (entry) => {
      w.network.onUpdate = undefined;
      first = entry;
      if (!applies) return revoke();
      return revoke;
    };
    await w.advance(2_000);
    await ipad.settle();
    if (applies) expect(first.status).toBe(200);
    else expect(first.status).toBeGreaterThanOrEqual(400);
    expect(count(w.storedText(pageId), "iflightword")).toBe(applies ? 1 : 0);
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
    expect(ipad.state(pageId)).toEqual({ status: "ended" });
    const foreign = ["qzxflighttoken", "Owner wrote"];
    if (applies) {
      // Applied, the row is the server's: nothing of the page is left.
      expect(await held(ipad, pageId)).toEqual(none);
      expect(await ipad.recovered(pageId)).toBeUndefined();
      const tokens = [...foreign, "iflightword"];
      expect(await keptAnywhere(ipad, tokens)).toEqual(Object.fromEntries(tokens.map((token) => [token, []])));
      return;
    }
    // Never applied, it is the iPad's unsent typing: locked, and sent once when access returns.
    const edits = await unsent(ipad, pageId);
    expect(edits.map(({ id, typed }) => [id, typed])).toEqual(first.updates.map(({ id }) => [id, " iflightword"]));
    await expectLocked(ipad, pageId, { edits, own: ["iflightword"], foreign });
    await expectNothingSent(w, ipad, pageId, ["iflightword"]);
    await accessReturns({ w, ipad });
    await expectSentOnce(w, ipad, pageId, ["iflightword", "qzxflighttoken"]);
  });
}

it("merges with a history restore made in the browser while the iPad edited offline", async () => {
  const w = await mixedWorld();
  // Without live rooms (MIXED_LIVE): the server keeps a version when the page's room closes, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
  const pageId = await w.page([paragraph("Hist alpha"), paragraph("Hist beta")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  // A first browser visit edits the page; when its room closes, the server keeps that content as a version.
  let tab = await w.web.open(pageId);
  await tab.typeAt("alpha", " wfirstword");
  await w.waitStored(pageId, ["wfirstword"]);
  await tab.close();
  await expect.poll(() => w.roomDoc(pageId), { timeout: 15_000 }).toBeUndefined();
  // A second visit changes it again; the iPad receives both.
  tab = await w.web.open(pageId);
  await tab.typeAt("wfirstword", " wlaterword");
  await w.waitStored(pageId, ["wlaterword"]);
  await ipad.poll();
  expect(pane.text()).toEqual(["Hist alpha wfirstword wlaterword", "Hist beta"]);

  w.network.online = false;
  // Typed inside a paragraph the restore replaces, unseen by the browser: it follows the restored copy of the
  // paragraph's text instead of being hidden with it (the iPad editor's README, "Edits that move text").
  expect(applied(pane.typeAt("wlaterword", " ihiddenword"))).toBe(true);
  // A new paragraph at the top level, whose parent survives the restore.
  expect(applied(pane.splitAt("beta"))).toBe(true);
  expect(applied(pane.typeEnd(2, "isurviveword"))).toBe(true);
  await ipad.drafts.journal.settled();

  const { versions } = okJson(await tab.api("GET", `/pages/${pageId}/history`));
  let target;
  for (const version of versions) {
    const content = JSON.stringify(okJson(await tab.api("GET", `/pages/${pageId}/history/${version.id}`)).content);
    if (content.includes("wfirstword") && !content.includes("wlaterword")) target = version;
  }
  expect(target, JSON.stringify(versions)).toBeDefined();
  okJson(await tab.api("POST", `/pages/${pageId}/history/${target.id}/restore`));
  await tab.waitFor("wlaterword", false);

  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  for (const [side, text] of Object.entries(texts)) {
    expect(count(text, "isurviveword"), `isurviveword in ${side}`).toBe(1);
    expect(count(text, "wfirstword"), `wfirstword in ${side}`).toBe(1);
    expect(count(text, "Hist alpha"), `Hist alpha in ${side}`).toBe(1);
    expect(count(text, "Hist beta"), `Hist beta in ${side}`).toBe(1);
    expect(count(text, "wlaterword"), `wlaterword in ${side}`).toBe(0);
    expect(count(text, "ihiddenword"), `ihiddenword in ${side}`).toBe(1);
  }
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(texts.replica).toBe(texts.server);
  expect(await tab.xml()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(w.web.errors).toEqual([]);
});

it("follows a history restore made in the browser while the iPad is online with the page open", async () => {
  const w = await mixedWorld();
  // Without live rooms (MIXED_LIVE): the server keeps a version when the page's room closes, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
  const pageId = await w.page([paragraph("Live alpha"), paragraph("Live beta")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  // A first browser visit edits the page; when its room closes, the server keeps that content as a version.
  let tab = await w.web.open(pageId);
  await tab.typeAt("alpha", " wfirstword");
  await w.waitStored(pageId, ["wfirstword"]);
  await tab.close();
  await expect.poll(() => w.roomDoc(pageId), { timeout: 15_000 }).toBeUndefined();
  // Later the browser and the iPad both add text, and the iPad's is sent.
  tab = await w.web.open(pageId);
  await tab.typeAt("wfirstword", " wlaterword");
  await w.waitStored(pageId, ["wlaterword"]);
  await ipad.poll();
  expect(applied(pane.typeAt("beta", " isentword"))).toBe(true);
  await ipad.flush();
  await w.waitStored(pageId, ["isentword"]);
  // The browser shows the sent word, and restores over it before the iPad reads again: the acknowledgment holds it.
  await tab.waitFor("isentword", true);
  expect(pane.text()).toEqual(["Live alpha wfirstword wlaterword", "Live beta isentword"]);

  // The browser restores the version from before both; the iPad, online with the page open, follows.
  const { versions } = okJson(await tab.api("GET", `/pages/${pageId}/history`));
  let target;
  for (const version of versions) {
    const content = JSON.stringify(okJson(await tab.api("GET", `/pages/${pageId}/history/${version.id}`)).content);
    if (content.includes("wfirstword") && !content.includes("wlaterword")) target = version;
  }
  expect(target, JSON.stringify(versions)).toBeDefined();
  okJson(await tab.api("POST", `/pages/${pageId}/history/${target.id}/restore`));
  await tab.waitFor("wlaterword", false);
  await ipad.poll();
  expect(pane.text()).toEqual(["Live alpha wfirstword", "Live beta"]);
  // What the iPad types after the restore is kept; what the restore removed does not come back from the iPad's copy.
  expect(applied(pane.typeAt("beta", " iafterrestore"))).toBe(true);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["wfirstword"], ["iafterrestore"]]);
  for (const [side, text] of Object.entries(texts)) {
    expect(count(text, "wlaterword"), `wlaterword in ${side}`).toBe(0);
    expect(count(text, "isentword"), `isentword in ${side}`).toBe(0);
  }
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(texts.replica).toBe(texts.server);
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(w.web.errors).toEqual([]);
});

it("after a restore to a new generation, sends the rows that integrate once under new IDs and keeps the others as recovery text", async () => {
  const w = await mixedWorld();
  // Without live rooms (MIXED_LIVE): the backup is put back while the page's room is closed, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
  const pageId = await w.page([paragraph("Gen first"), paragraph("Gen second")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  const backup = Buffer.from(w.contentState(pageId));
  // The browser writes after the backup; the iPad receives it.
  await tab.typeAt("second", " wpostbackup");
  await w.waitStored(pageId, ["wpostbackup"]);
  await ipad.poll();
  // Two unsent rows: one placed on what the backup holds, one on the browser's later text.
  expect(applied(pane.typeAt("first", " ikeepword"))).toBe(true);
  expect(applied(pane.typeAt("wpostbackup", " iloseword"))).toBe(true);
  await ipad.drafts.journal.settled();
  const old = (await unsent(ipad, pageId)).map(({ id, generation }) => ({ id, generation }));
  expect(old).toHaveLength(2);
  const oldGeneration = old[0].generation;

  // The server is restored from the backup: the browser leaves first, so that no open room carries newer state.
  await tab.close();
  await expect.poll(() => w.roomDoc(pageId), { timeout: 15_000 }).toBeUndefined();
  w.rollback(pageId, backup);
  w.rotate();
  const mark = w.requests.length;
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  await w.advance(61_000);
  await ipad.flush();
  await w.advance(PROBE_INTERVAL);
  await ipad.settle();
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });

  const sent = updatesSince(w, mark).filter((entry) => entry.status === 200);
  const sentIds = sent.flatMap((entry) => entry.updates.map(({ id }) => id));
  expect(sent.length).toBeGreaterThanOrEqual(1);
  for (const entry of sent) expect(entry.incarnation).not.toBe(oldGeneration);
  // New IDs only: no ID made before the restore is sent again, and none is sent twice.
  for (const { id } of old) expect(sentIds).not.toContain(id);
  expect(new Set(sentIds).size).toBe(sentIds.length);
  for (const entry of updatesSince(w, mark)) for (const { id } of entry.updates) expect(old.map((row) => row.id)).not.toContain(id);
  expect(count(w.storedText(pageId), "ikeepword")).toBe(1);
  expect(count(w.storedText(pageId), "iloseword")).toBe(0);
  expect(count(w.storedText(pageId), "wpostbackup")).toBe(0);
  expect(await ipad.recovered(pageId)).toBe(" iloseword");
  expect(await unsent(ipad, pageId)).toEqual([]);

  // A browser opening the restored page afresh (the first one's IndexedDB holds the lost state) sees what the server holds.
  const other = await w.freshWeb();
  const fresh = await other.open(pageId);
  await w.converge(pageId, ipad, fresh);
  const texts = await w.observe(pageId, ipad, pane, fresh);
  expectOnceInOrder(texts, [["ikeepword"]]);
  for (const text of Object.values(texts)) expect(count(text, "iloseword")).toBe(0);
  expect(await fresh.wrote()).toBe(false);
  expect(other.errors).toEqual([]);
  expect(w.web.errors).toEqual([]);
});

it("turns read-only when the page is locked or moved to the trash, and resumes with the same IDs when unlocked or restored", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Lock start")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  let tab = await w.web.open(pageId);

  // Locked while a row waits: the server refuses it, the editor turns read-only and keeps the row.
  expect(applied(pane.typeAt("Lock", " ilockedword"))).toBe(true);
  await ipad.drafts.journal.settled();
  okJson(await tab.api("PATCH", `/pages/${pageId}`, { locked: true }));
  let mark = w.requests.length;
  await w.advance(2_000);
  await ipad.settle();
  const refused = updatesSince(w, mark);
  expect(refused.map(({ status, code }) => [status, code])).toEqual([[423, "locked"]]);
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: "locked" });
  expect(pane.typeAt("Lock", "x", { before: true })).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  expect(ipad.state(pageId)).toMatchObject({ status: "open", readOnly: expect.any(String) });
  expect((await unsent(ipad, pageId)).map(({ id }) => id)).toEqual(refused[0].updates.map(({ id }) => id));

  okJson(await tab.api("PATCH", `/pages/${pageId}`, { locked: false }));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  mark = w.requests.length;
  await ipad.settle();
  await ipad.flush();
  const resumed = updatesSince(w, mark);
  expect(resumed.map(({ status }) => status)).toEqual([200]);
  expect(resumed[0].updates).toEqual(refused[0].updates);
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });

  // Moved to the trash while a row waits: the row keeps its ID and bytes, the page is read-only.
  expect(applied(pane.typeAt("ilockedword", " itrashword"))).toBe(true);
  await ipad.drafts.journal.settled();
  const waiting = await unsent(ipad, pageId);
  expect(waiting).toHaveLength(1);
  const target = pane.target("Lock", { before: true });
  okJson(await tab.api("DELETE", `/pages/${pageId}`));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  mark = w.requests.length;
  await w.advance(2_000);
  await ipad.settle();
  expect(updatesSince(w, mark).filter(({ status }) => status === 200)).toEqual([]);
  // The page left the catalog for the trash: the editor ends, its rows are held with their IDs and bytes (README, "Trash").
  expect(ipad.state(pageId)).toEqual({ status: "ended" });
  expect(await ipad.replica.read("SELECT page_id, root FROM document_trash")).toEqual([{ page_id: pageId, root: pageId }]);
  expect(await ipad.replica.read("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId])).toEqual([{ blocked: "gone" }]);
  expect(await ipad.recovered(pageId)).toBeFalsy();
  expect(pane.typeInto(target, "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
  expect((await unsent(ipad, pageId)).map(({ id, bytes }) => [id, Buffer.from(bytes).toString("hex")])).toEqual(
    waiting.map(({ id, bytes }) => [id, Buffer.from(bytes).toString("hex")]),
  );

  okJson(await tab.api("POST", `/pages/${pageId}/restore`, {}));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  mark = w.requests.length;
  await ipad.settle();
  await ipad.flush();
  const restored = updatesSince(w, mark).filter(({ status }) => status === 200);
  expect(updatesSince(w, mark).map(({ status }) => status)).toEqual([200]);
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  expect(await ipad.replica.read("SELECT page_id FROM document_trash")).toEqual([]);
  // The same IDs and the same bytes as before the trash.
  expect(restored.flatMap(({ updates }) => updates.map(({ id, update }) => [id, Buffer.from(update, "base64url").toString("hex")]))).toEqual(
    waiting.map(({ id, bytes }) => [id, Buffer.from(bytes).toString("hex")]),
  );

  await tab.close();
  tab = await w.web.open(pageId);
  const reopened = ipad.sessions.session(pageId) ? pane : ipad.open(pageId);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, reopened, tab);
  expectOnceInOrder(texts, [["ilockedword", "itrashword"]]);
  expect(await unsent(ipad, pageId)).toEqual([]);
});
