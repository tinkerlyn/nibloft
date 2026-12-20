import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";
import type { ReadTransaction, Task, UnsentWorkRegistration, WriteTransaction } from "../../storage";
import { storageTransaction } from "../../storage/transaction";
import { draftParagraphs, draftText, editDraft } from "../draftText";
import { documentEditMigration } from "./migration";

/**
 * What happens to a page's unsent editor rows when its restore generation or catalog session changes, when it moves
 * to the trash, and when access to it ends. Editor rows are local rows with a `document_edits` row; draft rows (pages
 * created on this iPad) have none and keep the drafts' lifecycle. This module reads and writes storage only, so the
 * catalog's purge, the account recovery flow and the sender can all call it in their own writes.
 */

/** The operation ID of the one update in `sync_detached_updates` that holds a page's recovered typed text. */
export const RECOVERED_TEXT = "recovered-text";

type EditorRow = {
  sequence: number;
  operation_id: string;
  bytes: Uint8Array;
  session: string | null;
  generation: string | null;
  typed: string;
};

/**
 * False on a replica opened with an older migration list, as upgrade tests do: it has no editor tables, so no editor
 * rows and no trash holds. Migration 603 comes after 602, which created the journal.
 */
function* editorTables(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'document_trash'")).length > 0;
}

/** Every unacknowledged local row of a page in sequence order; `edit` is 0 for a draft row. */
function* pendingRows(tx: ReadTransaction, pageId: string) {
  return yield* tx.all<EditorRow & { edit: number }>(
    `SELECT u.sequence, u.operation_id, u.bytes, e.operation_id IS NOT NULL AS edit, e.session, e.generation, coalesce(e.typed, '') AS typed
     FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
     WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
    [pageId],
  );
}

/** A fresh Yjs document whose plain paragraphs hold only `text`: no item of it comes from anyone else. */
export function recoveryUpdate(text: string): Uint8Array {
  const doc = new Doc();
  try {
    editDraft(doc, [], text);
    return encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function textOf(update: Uint8Array): string {
  const doc = new Doc();
  try {
    applyUpdate(doc, update);
    return draftText(draftParagraphs(doc) ?? []);
  } finally {
    doc.destroy();
  }
}

/** The text recovered from a page's editor rows, or undefined when there is none. */
export function* readRecoveredText(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  const [row] = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM sync_detached_updates WHERE page_id = ? AND operation_id = ?", [
    pageId,
    RECOVERED_TEXT,
  ]);
  return row && textOf(row.bytes);
}

/** Adds text to the page's one recovery update, after any text recovered before, as new paragraphs. */
function* addRecoveredText(tx: WriteTransaction, pageId: string, text: string): Task<void> {
  const earlier = yield* readRecoveredText(tx, pageId);
  yield* tx.run(
    { table: "sync_detached_updates", key: pageId },
    `INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)
     ON CONFLICT(page_id, operation_id) DO UPDATE SET bytes = excluded.bytes`,
    [pageId, RECOVERED_TEXT, recoveryUpdate(earlier === undefined ? text : `${earlier}\n${text}`)],
  );
}

/** Deletes rows and their journal rows; for the caller's reconciliation or recovery. */
function* deleteRows(tx: WriteTransaction, pageId: string, operationIds: readonly string[]): Task<void> {
  if (!operationIds.length) return;
  const ids = JSON.stringify(operationIds);
  yield* storageTransaction(tx).runInternal(
    { table: "document_updates", key: pageId },
    "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, ids],
  );
  yield* tx.run({ table: "document_edits", key: pageId }, "DELETE FROM document_edits WHERE page_id = ? AND operation_id IN (SELECT value FROM json_each(?))", [
    pageId,
    ids,
  ]);
}

/**
 * Replaces editor rows by the text typed into them, joined in sequence order as merging joins it, in the page's
 * recovery update. Their bytes are kept nowhere: a structural edit's update can carry copies of other people's text.
 * Without `rows`, every unacknowledged editor row of the page. Draft rows stay. Rows that typed no text leave none.
 */
export function* recoverEditorRows(tx: WriteTransaction, pageId: string, rows?: readonly Pick<EditorRow, "operation_id" | "typed">[]): Task<void> {
  const recovered = rows ?? (yield* pendingRows(tx, pageId)).filter(({ edit }) => edit);
  if (!recovered.length) return;
  yield* deleteRows(
    tx,
    pageId,
    recovered.map(({ operation_id }) => operation_id),
  );
  const text = recovered.map(({ typed }) => typed).join("");
  if (text) yield* addRecoveredText(tx, pageId, text);
}

/**
 * Access to the page ended. In the same write as the purge of the page's server state, its editor rows become
 * recovery text and its head, journal rows and trash hold are deleted. The caller deletes the body, remote and
 * acknowledged rows and search entries, and decides what happens to draft rows.
 */
export function* endDocumentAccess(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* editorTables(tx))) return;
  yield* recoverEditorRows(tx, pageId);
  yield* tx.run({ table: "document_edits", key: pageId }, "DELETE FROM document_edits WHERE page_id = ?", [pageId]);
  yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  yield* tx.run({ table: "document_trash", key: pageId }, "DELETE FROM document_trash WHERE page_id = ?", [pageId]);
}

/**
 * The page is no longer a Document: access ends for its editor rows, and its snapshot and acknowledged rows go.
 * Returns true when the caller should also remove the downloaded body. A page created on this iPad keeps the drafts'
 * rules, so only its editor rows change.
 */
export function* endDocumentBody(tx: WriteTransaction, pageId: string): Task<boolean> {
  yield* endDocumentAccess(tx, pageId);
  if ((yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length) return false;
  const writer = storageTransaction(tx);
  yield* writer.runInternal({ table: "document_snapshots", key: pageId }, "DELETE FROM document_snapshots WHERE page_id = ?", [pageId]);
  yield* writer.runInternal({ table: "document_updates", key: pageId }, "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1", [pageId]);
  return true;
}

/** The account's session ended for good: every page's editor rows become recovery text, in the recovery flow's scrub. */
export function* endAccountDocumentAccess(tx: WriteTransaction): Task<void> {
  if (!(yield* editorTables(tx))) return;
  const pages = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM document_edits ORDER BY page_id");
  for (const { page_id } of pages) yield* recoverEditorRows(tx, page_id);
  yield* tx.run({ table: "document_edits" }, "DELETE FROM document_edits");
  yield* tx.run({ table: "document_heads" }, "DELETE FROM document_heads");
  yield* tx.run({ table: "document_trash" }, "DELETE FROM document_trash");
}

/**
 * The page moved to the trash, by itself or with the trashed page `root`. Its unacknowledged rows stay with their IDs,
 * an editor page is blocked as `gone` until a newer catalog lists it again, and the hold records `root`. A page created
 * on this iPad also keeps its acknowledged rows, which its draft is edited on: `"local"`. Returns false when there is
 * nothing to keep.
 */
export function* holdTrashedDocument(
  tx: WriteTransaction,
  pageId: string,
  hold: { root: string; generation: string; stamp: string },
): Task<false | "unsent" | "local"> {
  if (!(yield* editorTables(tx))) return false;
  const rows = yield* pendingRows(tx, pageId);
  const draft =
    (yield* tx.all(
      "SELECT 1 FROM document_drafts d WHERE d.page_id = ? AND d.retired = 0 AND EXISTS (SELECT 1 FROM document_updates u WHERE u.page_id = d.page_id AND u.origin = 'local')",
      [pageId],
    )).length > 0;
  if (!rows.length && !draft) return false;
  yield* tx.run({ table: "document_trash", key: pageId }, "INSERT OR REPLACE INTO document_trash(page_id, root) VALUES (?, ?)", [pageId, hold.root]);
  if (rows.some(({ edit }) => edit)) {
    yield* tx.run(
      { table: "document_heads", key: pageId },
      `INSERT INTO document_heads(page_id, generation, sequence, revision, blocked, blocked_catalog) VALUES (?, ?, '0', '', 'gone', ?)
       ON CONFLICT(page_id) DO UPDATE SET blocked = 'gone', blocked_catalog = excluded.blocked_catalog`,
      [pageId, hold.generation, hold.stamp],
    );
  }
  return draft ? "local" : "unsent";
}

/** Pages whose rows the trash holds, with the trashed page that holds them. */
export function* readTrashHolds(tx: ReadTransaction): Task<{ page_id: string; root: string }[]> {
  if (!(yield* editorTables(tx))) return [];
  return yield* tx.all<{ page_id: string; root: string }>("SELECT page_id, root FROM document_trash ORDER BY page_id");
}

/** The page is back from the trash; its `gone` block clears once the sender sees it writable in the newer catalog. */
export function* releaseTrashHold(tx: WriteTransaction, pageId: string): Task<void> {
  yield* tx.run({ table: "document_trash", key: pageId }, "DELETE FROM document_trash WHERE page_id = ?", [pageId]);
}

export type Reconciled = { renumbered: string[]; contained: number; recovered: number };

/**
 * What this iPad knows the server holds of a page in the catalog's restore generation, as one update built from
 * `body`, the page's downloaded body in that generation, or undefined when that is no complete copy and the caller
 * must take a snapshot instead.
 *
 * When every editor row is of that generation (only the catalog session changed, after signing in again), the page's
 * remote and acknowledged rows are added: a body downloaded before a row was acknowledged lacks that row, and an editor
 * row typed on top of it can only integrate on top of it. This takes those rows to be of this generation. For a
 * catalog page they are: a restore generation change deletes them from the replica (the catalog's purge, or a trash
 * hold, which keeps an edited page's unacknowledged rows only). A database row's Document body has no such purge yet:
 * its remote and acknowledged rows of an earlier generation stay, and would be added here (the editor README, "Not yet
 * supported"). When a row is of an earlier generation, the body alone: what the server took in the old generation is
 * not known to be in the body it was restored to.
 */
export function* knownServerState(tx: ReadTransaction, pageId: string, body: Uint8Array, target: { generation: string }): Task<Uint8Array | undefined> {
  const rows = yield* pendingRows(tx, pageId);
  const sameGeneration = rows.every(({ edit, generation }) => !edit || generation === target.generation);
  const known = sameGeneration
    ? yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence", [pageId])
    : [];
  const doc = new Doc();
  try {
    applyUpdate(doc, body);
    for (const { bytes } of known) applyUpdate(doc, bytes);
    if (doc.store.pendingStructs || doc.store.pendingDs) return;
    return known.length ? encodeStateAsUpdate(doc) : body;
  } catch {
    return;
  } finally {
    doc.destroy();
  }
}

type Target = { session: string; generation: string };

/** The page's unacknowledged rows when some are of another session or generation and none is a draft row. */
function* staleRows(tx: ReadTransaction, pageId: string, target: Target): Task<EditorRow[] | undefined> {
  const rows = yield* pendingRows(tx, pageId);
  const current = (row: EditorRow) => row.session === target.session && row.generation === target.generation;
  if (!rows.length || rows.some(({ edit }) => !edit) || rows.every(current)) return;
  return rows;
}

/** Applies the rows in sequence order to a scratch document built from `base`, as `reconcileDocumentRows` describes. */
function placeRows(rows: readonly EditorRow[], base: Uint8Array, target: Target) {
  const current = (row: EditorRow) => row.session === target.session && row.generation === target.generation;
  const contained: string[] = [];
  const renumbered: EditorRow[] = [];
  const recovered: EditorRow[] = [];
  const doc = new Doc();
  try {
    applyUpdate(doc, base);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("The Document body is incomplete.");
    let changed = false;
    doc.on("update", () => {
      changed = true;
    });
    for (const row of rows) {
      if (recovered.length) {
        recovered.push(row);
        continue;
      }
      changed = false;
      let integrated = true;
      try {
        applyUpdate(doc, row.bytes);
      } catch {
        integrated = false;
      }
      if (!integrated || doc.store.pendingStructs || doc.store.pendingDs) recovered.push(row);
      else if (current(row)) continue;
      else if (changed) renumbered.push(row);
      else contained.push(row.operation_id);
    }
  } finally {
    doc.destroy();
  }
  return { contained, renumbered, recovered };
}

/**
 * Whether reconciling with `base` would turn some of the page's rows into recovery text. What the iPad stored can lack
 * server content its editing session received since (a snapshot it opened from, a repair), so the sender asks the
 * server for its copy before any row becomes recovery text.
 */
export function* reconcilingRecovers(tx: ReadTransaction, pageId: string, base: Uint8Array, target: Target): Task<boolean> {
  const rows = yield* staleRows(tx, pageId, target);
  return !!rows && placeRows(rows, base, target).recovered.length > 0;
}

/**
 * Reconciles a page's unacknowledged editor rows with `base`, what the iPad knows the server holds of the page in the
 * catalog's current restore generation (`knownServerState`, or a snapshot from the server), in the caller's write
 * for the catalog's session and generation (`target`). The rows are applied in sequence order to a scratch document
 * built from the base:
 *
 * - a row that changes nothing and leaves nothing pending is already on the server: it is deleted, never sent again;
 * - a row that integrates and adds something gets a new UUIDv7 and the target's session and generation, and keeps its
 *   bytes and sequence, as a row never dispatched;
 * - from the first row that leaves pending structs or deletions, every row becomes recovery text, rows already of the
 *   target included: they come after a row that cannot be placed, so they were never dispatched.
 *
 * Rows of the target before that point keep their IDs. Remote and acknowledged rows stay when every row is of the
 * target's generation, as the server's copy they are, until a body covers them; when a row is of an earlier
 * generation they are deleted. The head is deleted. Returns undefined, changing nothing, when the page has no row of
 * another session or generation, or has draft rows, which keep the drafts' lifecycle. Throws when the base itself is
 * incomplete.
 */
export function* reconcileDocumentRows(
  tx: WriteTransaction,
  pageId: string,
  base: Uint8Array,
  target: Target,
  newId: () => string,
): Task<Reconciled | undefined> {
  const rows = yield* staleRows(tx, pageId, target);
  if (!rows) return;
  const { contained, renumbered, recovered } = placeRows(rows, base, target);
  const writer = storageTransaction(tx);
  if (rows.some(({ generation }) => generation !== target.generation)) {
    yield* writer.runInternal({ table: "document_updates", key: pageId }, "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1", [pageId]);
  }
  yield* deleteRows(tx, pageId, contained);
  const ids: string[] = [];
  for (const row of renumbered) {
    const operationId = newId();
    ids.push(operationId);
    const moved = yield* writer.runInternal(
      { table: "document_updates", key: pageId },
      "UPDATE document_updates SET operation_id = ? WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0",
      [operationId, pageId, row.operation_id],
    );
    if (!moved.changes) throw new Error("The document operation is no longer pending.");
    yield* tx.run(
      { table: "document_edits", key: pageId },
      "UPDATE document_edits SET operation_id = ?, session = ?, generation = ?, dispatched = 0 WHERE page_id = ? AND operation_id = ?",
      [operationId, target.session, target.generation, pageId, row.operation_id],
    );
  }
  yield* recoverEditorRows(tx, pageId, recovered);
  yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  return { renumbered: ids, contained: contained.length, recovered: recovered.length };
}

/**
 * Lets the account recovery export of a damaged replica tell editor rows from draft rows, so that it offers their
 * typed text instead of their bytes. The rows themselves count as unsent Document updates already.
 */
export const pendingDocumentEdits: UnsentWorkRegistration = {
  owner: "Document",
  query: "SELECT 1 FROM document_edits LIMIT 1",
  salvage: [{ table: "document_edits", columns: ["operation_id", "page_id", "typed"], migration: documentEditMigration.id }],
};

/**
 * The unsent Document work an account recovery export offers: draft rows and recovered text as updates, and each
 * page's unsent editor rows as one update holding only their typed text.
 */
export function exportedDocumentUpdates(
  updates: readonly { page_id: string; operation_id: string; bytes: Uint8Array }[],
  edits: readonly { page_id: string; operation_id: string; typed: string }[],
) {
  const typed = new Map(edits.map((edit) => [`${edit.page_id}\n${edit.operation_id}`, edit.typed]));
  const text = new Map<string, string>();
  const kept = updates.filter(({ page_id, operation_id }) => {
    const value = typed.get(`${page_id}\n${operation_id}`);
    if (value === undefined) return true;
    text.set(page_id, (text.get(page_id) ?? "") + value);
    return false;
  });
  return [
    ...kept,
    ...[...text].filter(([, value]) => value).map(([page_id, value]) => ({ page_id, operation_id: "unsent-text", bytes: recoveryUpdate(value) })),
  ];
}
