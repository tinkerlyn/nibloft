import { expect, it } from "vitest";
import { scanReplica } from "../edit/replica-scan";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { count } from "./model.mjs";
import { expectOnceInOrder } from "./expect.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");
const unsent = async (ipad, pageId) => (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);
const updatesSince = (w, mark) => w.requests.slice(mark).filter((entry) => entry.kind === "updates");

function okJson(response) {
  expect(response.status, response.body).toBe(200);
  return JSON.parse(response.body);
}

it("when the owner revokes the iPad's access during an open session with unsent edits, keeps only the iPad's typed text", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Owner wrote qzxownertoken here")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  // The browser's typing reaches the iPad as remote rows; the iPad's own sent edit is acknowledged.
  await tab.typeAt("here", " wbrowsertoken");
  await w.waitStored(pageId, ["wbrowsertoken"]);
  await ipad.poll();
  expect(applied(pane.typeAt("Owner", " iackedtoken"))).toBe(true);
  await ipad.flush();
  await ipad.poll();
  // Then edits that are not sent yet.
  expect(applied(pane.typeAt("wbrowsertoken", " iunsentone"))).toBe(true);
  expect(applied(pane.typeAt("qzxownertoken", " iunsenttwo"))).toBe(true);
  await ipad.drafts.journal.settled();
  expect(await unsent(ipad, pageId)).toHaveLength(2);
  const tables = ["download_pages", "document_updates", "document_heads", "document_edits", "replica_search_entries", "search_pages"];
  const held = async () =>
    Object.fromEntries(
      await Promise.all(tables.map(async (table) => [table, (await ipad.replica.read(`SELECT count(*) AS n FROM ${table} WHERE page_id = ?`, [pageId]))[0].n])),
    );
  const before = await held();
  // Everything the assertions below expect gone was there.
  expect(
    Object.values(before).every((n) => n > 0),
    JSON.stringify(before),
  ).toBe(true);
  expect(await scanReplica(ipad.replica, ["qzxownertoken", "wbrowsertoken"])).not.toEqual([]);

  okJson(await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`));
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();

  expect(ipad.state(pageId)).toEqual({ status: "ended" });
  expect(pane.typeAt("Owner", "x", { before: true }).length).toBeGreaterThanOrEqual(0);
  expect(await held()).toEqual(Object.fromEntries(tables.map((table) => [table, 0])));
  // No server-authored text anywhere in the replica: not the owner's, not the browser's, not the iPad's acknowledged edit.
  expect(await scanReplica(ipad.replica, ["qzxownertoken", "wbrowsertoken", "iackedtoken", "Owner wrote"])).toEqual([]);
  expect(await ipad.recovered(pageId)).toBe(" iunsentone iunsenttwo");
  // The session asks nothing more of the server for the page.
  const mark = w.requests.length;
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(mark)).toEqual([]);
});

it("merges with a history restore made in the browser while the iPad edited offline", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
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
  // Typed inside a paragraph the restore replaces: hidden with it (server README, "Submit updates").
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
  await ipad.flush();
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  for (const [side, text] of Object.entries(texts)) {
    expect(count(text, "isurviveword"), `isurviveword in ${side}`).toBe(1);
    expect(count(text, "wfirstword"), `wfirstword in ${side}`).toBe(1);
    expect(count(text, "Hist alpha"), `Hist alpha in ${side}`).toBe(1);
    expect(count(text, "Hist beta"), `Hist beta in ${side}`).toBe(1);
    expect(count(text, "wlaterword"), `wlaterword in ${side}`).toBe(0);
    expect(count(text, "ihiddenword"), `ihiddenword in ${side}`).toBe(0);
  }
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(texts.replica).toBe(texts.server);
  expect(await tab.xml()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  expect(await unsent(ipad, pageId)).toEqual([]);
  expect(w.web.errors).toEqual([]);
});

it("after a restore to a new generation, sends the rows that integrate once under new IDs and keeps the others as recovery text", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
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
  expect(pane.typeAt("Lock", "x", { before: true })).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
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
