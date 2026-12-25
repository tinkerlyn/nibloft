import { expect } from "vitest";
import { PROBE_INTERVAL } from "./harness.mjs";
import { count } from "./model.mjs";
import { keptAnywhere, updateTexts } from "./scan.mjs";

/**
 * What an iPad keeps of a page whose access ended while it held unsent edits (docs/CLIENT-POLICY.md, "Offline
 * authorization deadline"; the iPad editor's README, "Access lost, edits locked"): the unsent rows as they were stored,
 * locked. They are not shown, not offered as recovery text and not sent, until the server confirms the access again or
 * the person erases a deleted account.
 */

/** The page's rows the server has not acknowledged, as they are stored. */
export const unsent = async (ipad, pageId) => (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);

/** The pages whose unsent edits are locked. */
export const lockedPages = async (ipad) => (await ipad.replica.read("SELECT page_id FROM document_edit_holds ORDER BY page_id")).map(({ page_id }) => page_id);

const cached = ["download_pages", "document_snapshots", "document_heads", "replica_search_entries", "search_pages", "sync_detached_updates"];

/**
 * The page is locked with `edits`, the unsent rows from before its access ended (`unsent`), and nothing else is left:
 *
 * - the rows are the same rows, byte for byte, with what was typed into them, and no other row of the page is stored;
 * - no cached copy, head, search entry or recovery text of the page is left;
 * - each of `own`, the iPad's unsent typing, is in those rows, and nowhere outside them;
 * - each of `foreign`, text the server holds (other people's words and what the iPad had sent), is nowhere, decoded or
 *   raw, the write-ahead log included. A row that moves text (an Enter, a join, a repair) holds a copy of what it
 *   moves: such a token may be in the locked rows that already held it, and nowhere else.
 */
export async function expectLocked(ipad, pageId, { edits, own, foreign }) {
  expect(await lockedPages(ipad)).toEqual([pageId]);
  expect(await ipad.rows(pageId)).toEqual(edits);
  const left = {};
  for (const table of cached) left[table] = (await ipad.replica.read(`SELECT count(*) AS n FROM ${table} WHERE page_id = ?`, [pageId]))[0].n;
  expect(left).toEqual(Object.fromEntries(cached.map((table) => [table, 0])));
  expect(await ipad.recovered(pageId)).toBeUndefined();

  const kept = await keptAnywhere(ipad, [...own, ...foreign]);
  const inRows = (place) => /^(.*-wal: )?(document_updates\.bytes|document_edits\.typed)( \(decoded\))?$/.test(place) || place.startsWith("file ");
  const moved = foreign.filter((token) => edits.some(({ bytes }) => updateTexts(bytes).some((text) => text.includes(token))));
  for (const token of foreign.filter((token) => !moved.includes(token))) expect(kept[token], token).toEqual([]);
  for (const token of [...own, ...moved]) {
    expect(kept[token], `${token}, locked`).not.toEqual([]);
    expect(
      kept[token].filter((place) => !inRows(place)),
      `${token} outside the locked rows`,
    ).toEqual([]);
  }
}

/** While it is locked: the server has none of the iPad's unsent typing, and nothing more is asked of it or sent. */
export async function expectNothingSent(w, ipad, pageId, own) {
  const requests = w.requests.length;
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests)).toEqual([]);
  for (const token of own) expect(count(w.storedText(pageId), token), `${token} on the server`).toBe(0);
}

/** The owner lets the iPad's person edit the space again, and the iPad learns of it. */
export async function accessReturns({ w, ipad }) {
  const added = await w.owner.put(`/api/workspaces/${w.workspaceId}/members`, { userId: w.writerId, role: "editor" });
  expect(added.statusCode, added.body).toBe(200);
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
}

/**
 * The server confirmed the access again: the page is unlocked, its edits are sent, and each of `tokens` (the iPad's typing
 * and everything that was on the page) is once on the server and once on the iPad.
 */
export async function expectSentOnce(w, ipad, pageId, tokens) {
  const mark = w.sentRows().length;
  await ipad.flush();
  await ipad.poll();
  expect(await lockedPages(ipad)).toEqual([]);
  expect(await unsent(ipad, pageId)).toEqual([]);
  const sent = w.sentRows().slice(mark);
  expect(new Set(sent.map(({ id }) => id)).size).toBe(sent.length);
  expect(await ipad.recovered(pageId)).toBeUndefined();
  if (!ipad.state(pageId)) ipad.open(pageId);
  await ipad.settle();
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  for (const token of tokens) {
    expect(count(w.serverText(pageId), token), `${token} on the server: ${w.serverText(pageId)}`).toBe(1);
    expect(count(ipad.modelText(pageId), token), `${token} on the iPad: ${ipad.modelText(pageId)}`).toBe(1);
  }
}
