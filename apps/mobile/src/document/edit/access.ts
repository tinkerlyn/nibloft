import { ConnectionError } from "../../connection/errors";
import { confirmsPersonalDocument, documentEditsHeld, supportsDocumentHolds, visibleDocumentEdits } from "../../policy/document-access";
import { applyUpdate, createSnapshot, decodeUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, encodeStateVector, snapshot, snapshotContainsUpdate } from "yjs";
import { readableDocument } from "../../downloads/store";
import { acknowledgeDocumentUpdate, type ReadTransaction, type Task, type UnsentWorkRegistration, type WriteTransaction } from "../../storage";
import { storageTransaction } from "../../storage/transaction";
import { documentDraftMigration, documentDraftTypedMigration } from "../migration";
import { draftParagraphs, draftText, editDraft } from "../draftText";
import { documentEditMigration } from "./migration";
import { encodeRecord, type RowRecord } from "./record";
import { deletesOthersText, insertsText, onlyOwnText, ownRowTexts, readable } from "./typed";

/**
 * What happens to a page's unsent editor rows when its restore generation or catalog session changes, when it moves
 * to the trash, and when access to it ends. Editor rows are local rows with a `document_edits` row; draft rows (pages
 * created on this iPad) have none and keep the drafts' lifecycle until access ends, when they become recovery text
 * too. This module reads and writes storage only, so the catalog's purge, the account recovery flow and the sender can
 * all call it in their own writes.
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
  /** The row carries server state, not typing (`JournalEntry.server`). */
  server?: boolean;
};

/**
 * False on a replica opened with an older migration list, as upgrade tests do: it has no editor tables, so no editor
 * rows and no trash holds. Migration 603 comes after 602, which created the journal.
 */
function* editorTables(tx: ReadTransaction): Task<boolean> {
  return yield* hasTable(tx, "document_trash");
}

function* hasTable(tx: ReadTransaction, name: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", [name])).length > 0;
}

/**
 * Whether the replica has migration 605's mark of editor rows that carry server state. One opened with an older
 * migration list, as upgrade tests do, has not: its rows are written and read without the mark.
 */
export function* serverColumn(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM pragma_table_info('document_edits') WHERE name = 'server'")).length > 0;
}

/** The operation IDs of the page's editor rows that carry server state (`JournalEntry.server`). */
export function* serverStateRows(tx: ReadTransaction, pageId: string): Task<Set<string>> {
  if (!(yield* serverColumn(tx))) return new Set();
  const rows = yield* tx.all<{ operation_id: string }>("SELECT operation_id FROM document_edits WHERE page_id = ? AND server = 1", [pageId]);
  return new Set(rows.map(({ operation_id }) => operation_id));
}

/** Records the text a draft save typed for its row, in the save's write. Replicas older than migration 604 skip it. */
export function* recordDraftText(tx: WriteTransaction, pageId: string, operationId: string, typed: string): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  yield* tx.run(
    { table: "document_draft_edits", key: pageId },
    "INSERT INTO document_draft_edits(operation_id, page_id, typed) VALUES (?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET page_id = excluded.page_id, typed = excluded.typed",
    [operationId, pageId, typed],
  );
}

/** Adds what a save typed into the draft's plain-text buffer to the text earlier saves typed into it. */
export function* appendDraftText(tx: WriteTransaction, pageId: string, operationId: string, typed: string): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  yield* tx.run(
    { table: "document_draft_edits", key: pageId },
    "INSERT INTO document_draft_edits(operation_id, page_id, typed) VALUES (?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET page_id = excluded.page_id, typed = typed || excluded.typed",
    [operationId, pageId, typed],
  );
}

/** Deletes the typed text of the page's draft rows, or of the rows given. */
export function* deleteDraftText(tx: WriteTransaction, pageId: string, operationIds?: readonly string[]): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  if (!operationIds) {
    yield* tx.run({ table: "document_draft_edits", key: pageId }, "DELETE FROM document_draft_edits WHERE page_id = ?", [pageId]);
    return;
  }
  if (!operationIds.length) return;
  yield* tx.run(
    { table: "document_draft_edits", key: pageId },
    "DELETE FROM document_draft_edits WHERE page_id = ? AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, JSON.stringify(operationIds)],
  );
}

/** A draft row got a new ID: its typed text follows it. */
export function* renumberDraftText(tx: WriteTransaction, pageId: string, from: string, to: string): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  yield* tx.run({ table: "document_draft_edits", key: pageId }, "UPDATE document_draft_edits SET operation_id = ? WHERE page_id = ? AND operation_id = ?", [
    to,
    pageId,
    from,
  ]);
}

/** Typed text whose draft row is gone: acknowledged, discarded, or deleted by another feature's purge. */
export const orphanedDraftText = `SELECT 1 FROM document_draft_edits t WHERE NOT EXISTS (
  SELECT 1 FROM document_updates u WHERE u.page_id = t.page_id AND u.operation_id = t.operation_id AND u.origin = 'local' AND u.acknowledged = 0
) AND NOT EXISTS (SELECT 1 FROM sync_detached_updates x WHERE x.page_id = t.page_id AND x.operation_id = t.operation_id)`;

/**
 * The text each of the page's draft rows typed, by operation ID: its unacknowledged local rows without a journal row,
 * and rows an earlier build set aside in `sync_detached_updates` when access ended. A row a save recorded gives its
 * recorded text (migration 604). A row written before that gives the text it inserted when it changed nobody else's
 * text, and "" otherwise (`ownRowTexts`). The draft's plain-text buffer, kept when a formatted body arrived during an
 * edit, gives its recorded text, or "" from an earlier build: that buffer holds the whole text as the person saw it,
 * other people's included, and nothing tells which part they typed. Without a draft row nothing tells which row of
 * `sync_detached_updates` was a buffer, so none of them gives text without a recorded one. None gives any while the
 * page's edits are locked.
 */
export function* draftTexts(tx: ReadTransaction, pageId: string): Task<Map<string, string>> {
  if (yield* documentEditsHeld(tx, pageId)) return new Map();
  const { rows, typed, buffers } = yield* draftRows(tx, pageId);
  return textsOf(rows, typed, buffers);
}

/** What `textsOf` takes, for one page: its own rows in the order written, what each save recorded, and its buffer's ID. */
function* draftRows(tx: ReadTransaction, pageId: string) {
  const journal = yield* hasTable(tx, "document_edits");
  const recorded = (yield* hasTable(tx, "document_draft_edits"))
    ? yield* tx.all<{ operation_id: string; typed: string }>("SELECT operation_id, typed FROM document_draft_edits WHERE page_id = ?", [pageId])
    : [];
  const [draft] = yield* tx.all<{ create_id: string }>("SELECT create_id FROM document_drafts WHERE page_id = ?", [pageId]);
  const rows = [
    ...(yield* tx.all<{ operation_id: string; bytes: Uint8Array; pending: number }>(
      "SELECT operation_id, bytes, 1 AS pending FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? ORDER BY sequence",
      [pageId, RECOVERED_TEXT],
    )).map((row) => ({ ...row, detached: true })),
    ...(yield* tx.all<{ operation_id: string; bytes: Uint8Array; pending: number }>(
      `SELECT u.operation_id, u.bytes, u.acknowledged = 0 ${journal ? "AND NOT EXISTS (SELECT 1 FROM document_edits e WHERE e.page_id = u.page_id AND e.operation_id = u.operation_id)" : ""} AS pending
       FROM document_updates u WHERE u.page_id = ? AND u.origin = 'local' ORDER BY u.sequence`,
      [pageId],
    )),
  ];
  return { rows, typed: new Map(recorded.map(({ operation_id, typed }) => [operation_id, typed])), buffers: draft && [draft.create_id] };
}

/**
 * `draftTexts` of one page's rows: `pending` marks the draft rows wanted, the other rows are the page's own rows that
 * tell whose items the draft rows delete. `buffers`, the operation IDs of plain-text buffers, or undefined when they
 * are not known: then every row set aside in `sync_detached_updates` could be one, and none gives text. The rule for
 * rows written before migration 604 reads every row of the page, and its cost grows with their number squared, so it
 * runs only when a wanted row has no recorded text.
 */
function textsOf(
  rows: readonly { operation_id: string; bytes: Uint8Array; pending: number | boolean; detached?: boolean }[],
  typed: ReadonlyMap<string, string>,
  buffers: readonly string[] | undefined,
): Map<string, string> {
  const buffer = ({ operation_id, detached }: (typeof rows)[number]) => (buffers ? buffers.includes(operation_id) : !!detached);
  const unrecorded = rows.some((row) => row.pending && !typed.has(row.operation_id) && !buffer(row));
  const legacy = unrecorded ? ownRowTexts(rows.map(({ bytes }) => bytes)) : [];
  const texts = new Map<string, string>();
  rows.forEach((row, index) => {
    if (!row.pending) return;
    texts.set(row.operation_id, typed.get(row.operation_id) ?? (buffer(row) ? "" : legacy[index]!));
  });
  return texts;
}

/** The typed text of every draft row of the replica, for the account recovery export (`exportedDocumentUpdates`). */
export function* exportedDraftTexts(tx: ReadTransaction): Task<{ page_id: string; operation_id: string; typed: string }[]> {
  const pages = yield* tx.all<{ page_id: string }>(
    `SELECT page_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0
     UNION SELECT page_id FROM sync_detached_updates WHERE operation_id <> ? ORDER BY 1`,
    [RECOVERED_TEXT],
  );
  const texts: { page_id: string; operation_id: string; typed: string }[] = [];
  for (const { page_id } of pages) {
    for (const [operation_id, typed] of yield* draftTexts(tx, page_id)) texts.push({ page_id, operation_id, typed });
  }
  return texts;
}

/**
 * `exportedDraftTexts` for the export of a damaged replica, from what salvage read: its unacknowledged local rows,
 * the rows of `sync_detached_updates`, and the Document tables `pendingDocumentEdits` salvages. `drafts` is undefined
 * when `document_drafts` could not be read in full: then no row of `sync_detached_updates` gives text, since any could
 * be a plain-text buffer. Only rows salvage read tell whose items a draft row deletes, so fewer rows written before
 * migration 604 give text than on a readable replica.
 */
export function salvagedDraftTexts(
  updates: readonly { page_id: string; operation_id: string; bytes: Uint8Array }[],
  detached: readonly { page_id: string; operation_id: string; bytes: Uint8Array }[],
  edits: readonly { page_id: string; operation_id: string }[],
  typed: readonly { page_id: string; operation_id: string; typed: string }[],
  drafts: readonly { page_id: string; create_id: string }[] | undefined,
): { page_id: string; operation_id: string; typed: string }[] {
  const key = (row: { page_id: string; operation_id: string }) => `${row.page_id}\n${row.operation_id}`;
  const edited = new Set(edits.map(key));
  const pages = new Map<string, { operation_id: string; bytes: Uint8Array; pending: boolean; detached: boolean }[]>();
  const add = (row: { page_id: string; operation_id: string; bytes: Uint8Array }, isDetached: boolean) => {
    if (row.operation_id === RECOVERED_TEXT) return;
    const rows = pages.get(row.page_id) ?? [];
    rows.push({ operation_id: row.operation_id, bytes: row.bytes, pending: isDetached || !edited.has(key(row)), detached: isDetached });
    pages.set(row.page_id, rows);
  };
  for (const row of detached) add(row, true);
  for (const row of updates) add(row, false);
  const texts: { page_id: string; operation_id: string; typed: string }[] = [];
  for (const [page_id, rows] of pages) {
    const recorded = new Map(typed.filter((row) => row.page_id === page_id).map((row) => [row.operation_id, row.typed]));
    const buffers = drafts && drafts.filter((draft) => draft.page_id === page_id).map(({ create_id }) => create_id);
    for (const [operation_id, text] of textsOf(rows, recorded, buffers)) texts.push({ page_id, operation_id, typed: text });
  }
  return texts;
}

/** Every unacknowledged local row of a page in sequence order; `edit` is 0 for a draft row. */
function* pendingRows(tx: ReadTransaction, pageId: string) {
  const rows = yield* tx.all<Omit<EditorRow, "server"> & { edit: number; dispatched: number }>(
    `SELECT u.sequence, u.operation_id, u.bytes, e.operation_id IS NOT NULL AS edit, e.session, e.generation, coalesce(e.typed, '') AS typed,
       coalesce(e.dispatched, 0) AS dispatched
     FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
     WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
    [pageId],
  );
  const server = yield* serverStateRows(tx, pageId);
  return rows.map((row) => ({ ...row, server: server.has(row.operation_id) }));
}

/**
 * Whether unsent rows of the page give back text the server lost, which the sender tries to send once the page can be
 * read again: rows of server state that insert text, of the catalog's restore generation. One of an earlier generation
 * is never sent (`reconcileDocumentRows`), and one that only deletes or formats holds no text.
 */
export function* givesBackText(tx: ReadTransaction, pageId: string, generation: string | undefined): Task<boolean> {
  return (yield* pendingRows(tx, pageId)).some((row) => row.server && row.generation === generation && insertsText(row.bytes));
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
  if (yield* documentEditsHeld(tx, pageId)) return;
  const [row] = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM sync_detached_updates WHERE page_id = ? AND operation_id = ?", [
    pageId,
    RECOVERED_TEXT,
  ]);
  return row && textOf(row.bytes);
}

/**
 * `text` after the text recovered before, on a new line. Line breaks at the start of `text` are dropped, unless `exact`:
 * rows that pressed Enter at the end of a line give text that starts with one, which reads as an empty first line.
 * Breaks between rows stay. Text a strict round moves out of its rows' typed text (`exact`) is kept as it was, each
 * character once. Undefined when there is no text at all.
 */
function withRecovered(earlier: string | undefined, text: string, exact = false): string | undefined {
  const added = exact ? text : text.replace(/^\n+/, "");
  if (!added) return earlier;
  return earlier === undefined ? added : `${earlier}\n${added}`;
}

/**
 * Stores text apart from the page's rows, replacing what the same ID held. `personal`: all of it was typed in one of
 * the account's own workspaces. An ID that ever held text of unknown origin stays unknown.
 */
export function* storeDetachedText(tx: WriteTransaction, pageId: string, operationId: string, bytes: Uint8Array, personal: boolean): Task<void> {
  const tracksPersonal = yield* supportsDocumentHolds(tx);
  const column = tracksPersonal ? ", personal_recovery" : "";
  yield* tx.run(
    { table: "sync_detached_updates", key: pageId },
    `INSERT INTO sync_detached_updates(page_id, operation_id, bytes${column}) VALUES (?, ?, ?${tracksPersonal ? ", ?" : ""})
     ON CONFLICT(page_id, operation_id) DO UPDATE SET bytes = excluded.bytes${tracksPersonal ? ", personal_recovery = min(personal_recovery, excluded.personal_recovery)" : ""}`,
    [pageId, operationId, bytes, ...(tracksPersonal ? [Number(personal)] : [])],
  );
}

/**
 * Adds text to the page's one recovery update, after any text recovered before, as new paragraphs. `exact` says how the
 * text is joined (`withRecovered`), `personal` that all of it was typed in one of the account's own workspaces. Neither
 * says anything about the other.
 */
function* addRecoveredText(
  tx: WriteTransaction, pageId: string, text: string, { exact = false, personal: knownPersonal = false }: { exact?: boolean; personal?: boolean } = {},
): Task<boolean> {
  const earlier = yield* readRecoveredText(tx, pageId);
  const combined = withRecovered(earlier, text, exact);
  if (combined === earlier) return false;
  const personal = knownPersonal || (yield* confirmsPersonalDocument(tx, pageId));
  yield* storeDetachedText(tx, pageId, RECOVERED_TEXT, recoveryUpdate(combined!), personal);
  return true;
}

/**
 * Moves typing out of editor rows into the page's recovery update, for a strict send whose batch hid it
 * (strict.ts, `planNames`): each row's typed text becomes `typed`'s, without the text that now is recovery text, so that
 * the text is there once whatever happens to the rows later (sent, merged, or recovered when access ends). The row's
 * record changes with it (`recordsAfterNaming`): it adds up to the typed text. Refused under an access hold, before
 * anything changes: held rows keep their typed text, and the text recovered before cannot be read then, so adding to it
 * would replace it. `personal`: every pending edit of the page is known to have begun in one of the account's own
 * workspaces (`confirmsPersonalOrigin`), which the caller asks before it changes the rows.
 */
export function* moveTypedToRecovery(
  tx: WriteTransaction,
  pageId: string,
  typed: ReadonlyMap<string, { text: string; record: RowRecord }>,
  text: string,
  { personal = false }: { personal?: boolean } = {},
): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) throw new ConnectionError("forbidden");
  for (const [operationId, row] of typed) {
    yield* tx.run({ table: "document_edits", key: pageId }, "UPDATE document_edits SET typed = ? WHERE page_id = ? AND operation_id = ?", [
      row.text,
      pageId,
      operationId,
    ]);
    yield* storageTransaction(tx).runInternal(
      { table: "document_updates", key: pageId },
      "UPDATE document_updates SET written = ? WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0",
      [encodeRecord(row.record) ?? null, pageId, operationId],
    );
  }
  if (text) yield* addRecoveredText(tx, pageId, text, { exact: true, personal });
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
  yield* deleteDraftText(tx, pageId, operationIds);
}

/**
 * Replaces editor rows by the text typed into them, joined in sequence order as merging joins it, in the page's
 * recovery update. Their bytes are kept nowhere: a structural edit's update can carry copies of other people's text.
 * Without `rows`, every unacknowledged editor row of the page. Draft rows stay. Rows that typed no text leave none.
 */
export function* recoverEditorRows(
  tx: WriteTransaction, pageId: string, rows?: readonly Pick<EditorRow, "operation_id" | "typed">[], knownPersonal = false,
): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const recovered = rows ?? (yield* pendingRows(tx, pageId)).filter(({ edit }) => edit);
  if (!recovered.length) return;
  const personal = knownPersonal || (yield* confirmsPersonalDocument(tx, pageId));
  yield* deleteRows(
    tx,
    pageId,
    recovered.map(({ operation_id }) => operation_id),
  );
  const text = readable(recovered.map(({ typed }) => typed).join(""));
  if (text) yield* addRecoveredText(tx, pageId, text, { personal });
}

/**
 * Access to the page ended. In the same write as the purge of the page's server state, its editor rows become
 * recovery text and its head, journal rows and trash hold are deleted. The caller deletes the body, remote and
 * acknowledged rows and search entries, and ends access for draft rows (`endDraftAccess`).
 */
export function* endDocumentAccess(tx: WriteTransaction, pageId: string, knownPersonal = false): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  if (!(yield* editorTables(tx))) return;
  yield* recoverEditorRows(tx, pageId, undefined, knownPersonal);
  yield* tx.run({ table: "document_edits", key: pageId }, "DELETE FROM document_edits WHERE page_id = ?", [pageId]);
  yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  yield* tx.run({ table: "document_trash", key: pageId }, "DELETE FROM document_trash WHERE page_id = ?", [pageId]);
}

/**
 * The page is no longer a Document: access ends for its editor rows, and its snapshot and acknowledged rows go.
 * Returns true when the caller should also remove the downloaded body. A page created on this iPad keeps the drafts'
 * rules, so only its editor rows change. `knownPersonal` as for `recoverUnplaceableRows`.
 */
export function* endDocumentBody(tx: WriteTransaction, pageId: string, knownPersonal = false): Task<boolean> {
  yield* endDocumentAccess(tx, pageId, knownPersonal);
  if (!(yield* documentEditsHeld(tx, pageId)) && (yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length) return false;
  const writer = storageTransaction(tx);
  yield* writer.runInternal({ table: "document_snapshots", key: pageId }, "DELETE FROM document_snapshots WHERE page_id = ?", [pageId]);
  yield* writer.runInternal({ table: "document_updates", key: pageId }, "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1", [pageId]);
  return true;
}

/**
 * What ending access to a page created on this iPad keeps (`endDraftAccess`): the text each of its draft rows typed
 * (`draftTexts`), in the order the rows were written, after any text an earlier build set aside, and the text typed
 * into its plain-text buffer last. Each of the three starts on a line of its own.
 */
function* endingDraft(tx: ReadTransaction, pageId: string) {
  const journal = yield* hasTable(tx, "document_edits");
  const [draft] = yield* tx.all<{ create_id: string; retired: number }>("SELECT create_id, retired FROM document_drafts WHERE page_id = ?", [pageId]);
  const detached = yield* tx.all<{ operation_id: string }>(
    "SELECT operation_id FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? ORDER BY sequence",
    [pageId, RECOVERED_TEXT],
  );
  const rows = yield* tx.all<{ operation_id: string }>(
    `SELECT u.operation_id FROM document_updates u WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0
     ${journal ? "AND NOT EXISTS (SELECT 1 FROM document_edits e WHERE e.page_id = u.page_id AND e.operation_id = u.operation_id)" : ""} ORDER BY u.sequence`,
    [pageId],
  );
  if (!rows.length && !detached.length && (!draft || draft.retired)) return;
  const texts = yield* draftTexts(tx, pageId);
  const buffer = (operationId: string) => operationId === draft?.create_id;
  const own = [...detached, ...rows].map(({ operation_id }) => operation_id).filter((id) => !buffer(id));
  const text = joinLines(
    [detached.filter(({ operation_id }) => !buffer(operation_id)), rows, detached.filter(({ operation_id }) => buffer(operation_id))].map((group) =>
      group.map(({ operation_id }) => texts.get(operation_id) ?? "").join(""),
    ),
  );
  return {
    rows: rows.map(({ operation_id }) => operation_id),
    text,
    /** The rows that give no text. */
    silent: own.filter((id) => !texts.get(id)),
    buffer: detached.some(({ operation_id }) => buffer(operation_id)),
  };
}

type DraftTyping = { text: string; missing: boolean };

/**
 * What an end of access would keep of a draft's typing (`endingDraft`), after `earlier`, and whether something the person
 * typed may not be in it. A save's record holds all that the save added, or nothing when that is not clear
 * (`addedText`: "Call Anton tomorrow" typed over "Call Anna at 5" leaves the old line), and a row of an earlier build
 * gives all the text it inserted, or none when some of it may be a copy (`ownRowTexts`). So something may be missing when
 * - a row that gives no text inserted some, which can also be only a copy;
 * - a save deleted text of someone else's: a letter typed over the same letter of theirs is in no record
 *   (`deletesOthersText`), and nothing tells it from a deletion;
 * - the draft has a buffer: what was typed into it is recorded for all its saves together.
 * The rows and the buffer still hold what the draft added until it ends, and Discard deletes it with them. A page whose
 * edits are locked gives nothing, not even that something may be missing.
 */
function* endedTyping(tx: ReadTransaction, pageId: string, earlier: string | undefined): Task<{ text?: string; missing: boolean }> {
  if (yield* documentEditsHeld(tx, pageId)) return { missing: false };
  const ending = yield* endingDraft(tx, pageId);
  if (!ending) return { text: earlier, missing: false };
  const { rows, typed } = yield* draftRows(tx, pageId);
  const silent = new Set(ending.silent);
  const missing =
    ending.buffer ||
    rows.some(({ operation_id, bytes }) => silent.has(operation_id) && insertsText(bytes)) ||
    deletesOthersText(rows.map(({ operation_id, bytes, pending }) => ({ bytes, unsent: !!pending, typed: typed.get(operation_id) })));
  return { text: withRecovered(earlier, ending.text), missing };
}

/** What the reader offers of a draft it cannot show in place though its page is in view: `endedDraftText`. */
export function* draftTyping(tx: ReadTransaction, pageId: string): Task<DraftTyping> {
  const { text, missing } = yield* endedTyping(tx, pageId, yield* readRecoveredText(tx, pageId));
  return { text: text ?? "", missing };
}

/**
 * Access to a page created on this iPad ended, or (`reason` "dependencies") one of its rows cannot be placed on what
 * the server holds after signing in again. In the caller's write, what `endingDraft` keeps is added to the page's
 * recovery update: the rows' bytes, and the plain-text buffer kept when a formatted body arrived, are kept nowhere.
 * The draft retires, keeping the reason in `refusal` (null when access ended), and `access_ended` notes that the
 * recovery update holds text typed before access ended, so the reader offers it with Copy and Discard and says why.
 * The page, if the catalog lists it again, opens from the server's body like any page. Unacknowledged rows without a
 * journal row that no draft owns are treated the same way. Editor rows are `endDocumentAccess`'s.
 */
export function* endDraftAccess(tx: WriteTransaction, pageId: string, reason: "access" | "dependencies" = "access", knownPersonal = false): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const ending = yield* endingDraft(tx, pageId);
  if (!ending) return;
  const personal = knownPersonal || (yield* confirmsPersonalDocument(tx, pageId));
  if (yield* hasTable(tx, "document_edits")) yield* deleteRows(tx, pageId, ending.rows);
  else if (ending.rows.length) {
    yield* storageTransaction(tx).runInternal(
      { table: "document_updates", key: pageId },
      "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0",
      [pageId],
    );
  }
  yield* deleteDraftText(tx, pageId);
  yield* tx.run({ table: "sync_detached_updates", key: pageId }, "DELETE FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ?", [
    pageId,
    RECOVERED_TEXT,
  ]);
  yield* tx.run(
    { table: "document_drafts", key: pageId },
    "UPDATE document_drafts SET retired = 1, blocked = 0, refusal = ?, refused_catalog = NULL, recovery_text = NULL WHERE page_id = ?",
    [reason === "dependencies" ? reason : null, pageId],
  );
  if ((yield* addRecoveredText(tx, pageId, ending.text, { personal })) && reason === "access") yield* markAccessEnded(tx, pageId, true);
}

/** Whether the page's recovery update holds text typed into its draft before access to the page ended (migration 604). */
function* markAccessEnded(tx: WriteTransaction, pageId: string, ended: boolean): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  yield* tx.run({ table: "document_drafts", key: pageId }, "UPDATE document_drafts SET access_ended = ? WHERE page_id = ?", [ended ? 1 : 0, pageId]);
}

/** The page's recovery update was discarded: nothing of it is left to say why. */
export function* forgetAccessEnded(tx: WriteTransaction, pageId: string): Task<void> {
  yield* markAccessEnded(tx, pageId, false);
}

/**
 * Texts of groups of rows, each group's rows joined as typed, on lines of their own: a line break between two groups
 * unless one already ends or starts with one. Groups without text leave none.
 */
function joinLines(parts: readonly string[]): string {
  return parts
    .filter((part) => part.trim())
    .reduce((text, part) => (!text ? part : text.endsWith("\n") || part.startsWith("\n") ? text + part : `${text}\n${part}`), "");
}

/**
 * Rows an earlier build set aside in `sync_detached_updates` when access to a page created on this iPad ended: in the
 * caller's write, their text (`draftTexts`) is added to the page's recovery update, and their bytes are deleted. The
 * draft's own rows, its plain-text buffer while the draft lasts, and the draft itself are left as they are, but for
 * `access_ended`, which only says why the recovery update holds text: a draft the catalog lists again was edited and
 * sent by that build, and its rows are sent as that build would send them.
 */
function* recoverSetAsideRows(tx: WriteTransaction, pageId: string): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const [draft] = yield* tx.all<{ create_id: string; retired: number }>("SELECT create_id, retired FROM document_drafts WHERE page_id = ?", [pageId]);
  const rows = (yield* tx.all<{ operation_id: string }>(
    "SELECT operation_id FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? ORDER BY sequence",
    [pageId, RECOVERED_TEXT],
  )).filter(({ operation_id }) => !draft || draft.retired || operation_id !== draft.create_id);
  if (!rows.length) return;
  const texts = yield* draftTexts(tx, pageId);
  const ids = rows.map(({ operation_id }) => operation_id);
  const text = joinLines([ids.map((id) => texts.get(id) ?? "").join("")]);
  yield* deleteDraftText(tx, pageId, ids);
  yield* tx.run(
    { table: "sync_detached_updates", key: pageId },
    "DELETE FROM sync_detached_updates WHERE page_id = ? AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, JSON.stringify(ids)],
  );
  if (yield* addRecoveredText(tx, pageId, text)) yield* markAccessEnded(tx, pageId, true);
}

/**
 * The creation ID of this page's draft when the draft is out of reach while it keeps a plain-text buffer or rows an
 * earlier build set aside: a page of the catalog (not a database row, whose access the catalog does not decide), with
 * rows set aside or a buffer, which only a downloaded body leads to, so the catalog listed it once; and now the catalog
 * does not list it and the trash does not hold it. A page never listed has neither.
 */
function* outOfReach(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  const [draft] = yield* tx.all<{ create_id: string; database_id: string | null; recovery_text: string | null }>(
    "SELECT create_id, database_id, recovery_text FROM document_drafts WHERE page_id = ? AND retired = 0",
    [pageId],
  );
  if (!draft || draft.database_id !== null) return;
  const kept = yield* tx.all("SELECT 1 FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? LIMIT 1", [pageId, RECOVERED_TEXT]);
  if (!kept.length && draft.recovery_text === null) return;
  const reachable = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || ?)
       OR EXISTS (SELECT 1 FROM document_trash WHERE page_id = ?)`,
    [pageId, pageId],
  );
  return reachable.length ? undefined : draft.create_id;
}

/**
 * Whether access to this page, created on this iPad, ended on an earlier build (11 or before). Such a build's purge
 * copied the draft's unsent rows into `sync_detached_updates`, deleted its rows, body and acknowledged create command,
 * and kept the draft and its plain-text buffer, which hold other people's text. This build retires a draft in the
 * purge's write, so a draft found in that state now is one: out of reach (`outOfReach`), and no create command of it
 * is in the outbox in any state. A page created offline, one whose create command is queued, dispatched, refused and
 * retried, or acknowledged before the catalog lists it, has its command in the outbox or was never listed, so it has
 * neither rows set aside nor a buffer; none of them is touched. A command still in the outbox keeps the draft: the
 * page may still be created or listed again, and its rows sent.
 */
export function* accessEndedEarlier(tx: ReadTransaction, pageId: string): Task<boolean> {
  const createId = yield* outOfReach(tx, pageId);
  if (createId === undefined) return false;
  const waiting = yield* tx.all("SELECT 1 FROM sync_outbox WHERE id = ? LIMIT 1", [createId]);
  return !waiting.length;
}

/**
 * The plain-text buffer as the reader shows it. A buffer holds the whole text the person saw, other people's included,
 * so for a draft out of reach (`outOfReach`), whatever its create command's state, and for one whose page the reader
 * cannot show (`hidden`, `draftOutOfView` in rows.ts), it is shown only as the text an end of access would keep
 * (`endedDraftText`). Nothing stored changes here: either keeps its buffer until the draft ends or is discarded, and a
 * row that can be read again shows its buffer whole again.
 */
export function* shownBuffer(tx: ReadTransaction, pageId: string, buffer: string | null, hidden = false): Task<string | null> {
  if (buffer === null || (!hidden && (yield* outOfReach(tx, pageId)) === undefined)) return buffer;
  return (yield* endedDraftText(tx, pageId)) ?? "";
}

/**
 * What the reader offers for a draft whose access ended on an earlier build (`accessEndedEarlier`) before the catalog
 * write that ends it: the text `endDraftAccess` will keep, after any text recovered before. Never the bytes of the
 * rows that build set aside, nor its buffer.
 */
export function* endedDraftText(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  return (yield* endedTyping(tx, pageId, yield* readRecoveredText(tx, pageId))).text;
}

/**
 * What the reader offers of a page it cannot show (`outOfView` in rows.ts): the text that ending access to the page now
 * would leave (`endDocumentAccess`, then `endDraftAccess`), read without changing anything. Only typed text, each row's
 * once: never the rows' bytes, which can carry copies of other people's.
 */
export function* endedAccessText(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  return (yield* endedTyping(tx, pageId, yield* editorTyping(tx, pageId))).text;
}

/** The text typed into a page's unsent editor rows, after any text recovered before. None while its edits are locked. */
function* editorTyping(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const rows = (yield* unsentEditorRows(tx, pageId)) ? (yield* pendingRows(tx, pageId)).filter(({ edit }) => edit) : [];
  return withRecovered(yield* readRecoveredText(tx, pageId), readable(rows.map(({ typed }) => typed).join("")));
}

/**
 * What the reader shows of a draft whose page it cannot show, or lists but the account cannot edit now (locked, or of
 * another restore generation). Unsent rows can carry copies of other people's text (Enter in the middle of their line),
 * and a buffer holds the whole page: the draft shows as it was only when it is known to carry none (`ownDraftText`),
 * otherwise its typing, as an end of access would leave it. `missing` as in `draftTyping`. `listed`: the page is in view.
 */
export function* hiddenDraftText(tx: ReadTransaction, pageId: string, listed = false): Task<DraftTyping> {
  const own = yield* ownDraftText(tx, pageId, listed);
  if (own !== undefined) return { text: own, missing: false };
  const { text, missing } = yield* endedTyping(tx, pageId, yield* editorTyping(tx, pageId));
  return { text: text ?? "", missing };
}

/**
 * The text of a draft the reader cannot show the page of, as the person left it, when its unsent rows are known to hold
 * nobody else's text (`onlyOwnText`) and stand on nothing the iPad no longer holds: the unsent rows, or those with the
 * draft's acknowledged ones. After any text recovered before. What the saves recorded (`endedAccessText`) is only the
 * next best: it brings deleted text back, puts text typed in the middle at the end, and lacks what a save replaced
 * without recording it (`addedText`). Undefined when the rows may hold a copy of someone else's text or build on text
 * that is not here, for a page with editor rows, a plain-text buffer or rows an earlier build set aside, and while the
 * page's edits are locked.
 *
 * `listed`, for a page in view: from the unsent rows alone. What was sent shows in the page itself, and an acknowledged
 * row that gave back someone else's text keeps no mark that would tell it from the person's own.
 */
export function* ownDraftText(tx: ReadTransaction, pageId: string, listed = false): Task<string | undefined> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  if (yield* unsentEditorRows(tx, pageId)) return;
  if ((yield* tx.all("SELECT 1 FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ? LIMIT 1", [pageId, RECOVERED_TEXT])).length) return;
  const rows = yield* tx.all<{ bytes: Uint8Array; acknowledged: number }>(
    "SELECT bytes, acknowledged FROM document_updates WHERE page_id = ? AND origin = 'local' ORDER BY sequence",
    [pageId],
  );
  const own = onlyOwnText(rows.map(({ bytes }) => bytes));
  const unsent = rows.filter(({ acknowledged }) => !acknowledged);
  if (!unsent.length || rows.some(({ acknowledged }, index) => !acknowledged && !own[index])) return;
  for (const read of !listed && own.every(Boolean) ? [unsent, rows] : [unsent]) {
    const doc = new Doc();
    try {
      for (const { bytes } of read) applyUpdate(doc, bytes);
      const paragraphs = draftParagraphs(doc);
      if (!paragraphs || doc.store.pendingStructs || doc.store.pendingDs) continue;
      const earlier = yield* readRecoveredText(tx, pageId);
      return earlier === undefined ? draftText(paragraphs) : withRecovered(earlier, draftText(paragraphs), true);
    } finally {
      doc.destroy();
    }
  }
}

/** Whether the page has unsent editor rows: unacknowledged local rows with a journal row. None on an older replica. */
export function* unsentEditorRows(tx: ReadTransaction, pageId: string): Task<boolean> {
  if (!(yield* editorTables(tx))) return false;
  const rows = yield* tx.all(
    `SELECT 1 FROM document_edits e JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id
     WHERE e.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 LIMIT 1`,
    [pageId],
  );
  return rows.length > 0;
}

/**
 * Scrubs the account's recovery replica. Eligible editor and draft rows become recovery text. Access holds keep
 * their original journal entries and payloads.
 */
export function* endAccountDocumentAccess(tx: WriteTransaction): Task<void> {
  if (!(yield* editorTables(tx))) return;
  const pages = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM document_edits ORDER BY page_id");
  for (const { page_id } of pages) yield* recoverEditorRows(tx, page_id);
  const holds = yield* supportsDocumentHolds(tx);
  for (const table of ["document_edits", "document_trash"]) {
    yield* tx.run({ table }, `DELETE FROM ${table}${holds ? " WHERE " + visibleDocumentEdits(table + ".page_id") : ""}`);
  }
  yield* tx.run({ table: "document_heads" }, "DELETE FROM document_heads");
  const drafts = yield* tx.all<{ page_id: string }>(
    `SELECT page_id FROM document_drafts WHERE retired = 0
     UNION SELECT page_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0
     UNION SELECT page_id FROM sync_detached_updates WHERE operation_id <> ? ORDER BY 1`,
    [RECOVERED_TEXT],
  );
  for (const { page_id } of drafts) yield* endDraftAccess(tx, page_id);
}

/**
 * In each catalog write, after the purge, with the catalog's frames written. A draft whose access ended on an earlier
 * build (`accessEndedEarlier`) ends now, as this build's purge would have ended it (`endDraftAccess`). Rows an earlier
 * build set aside for a draft the catalog lists, holds in the trash or still creates become recovery text
 * (`recoverSetAsideRows`), and nothing else of that draft changes: it keeps its rows and stays a draft. And a draft of
 * an earlier catalog session joins `session` when it has no unsent row, or when it is of another restore generation
 * than `generation`, whose rows are never sent: the reader then offers its text. A draft with unsent rows of this
 * generation joins it when the sender reconciles them (`reconcileDocumentRows`); until then it is not offered.
 */
export function* settleDrafts(tx: WriteTransaction, session: string, generation: string): Task<void> {
  if (!(yield* hasTable(tx, "document_draft_edits"))) return;
  const candidates = yield* tx.all<{ page_id: string }>(
    `SELECT d.page_id FROM document_drafts d WHERE d.retired = 0 AND d.database_id IS NULL
       AND (d.recovery_text IS NOT NULL OR EXISTS (SELECT 1 FROM sync_detached_updates x WHERE x.page_id = d.page_id AND x.operation_id <> ?))
     ORDER BY 1`,
    [RECOVERED_TEXT],
  );
  for (const { page_id } of candidates) if (yield* accessEndedEarlier(tx, page_id)) yield* endDraftAccess(tx, page_id);
  const pages = yield* tx.all<{ page_id: string }>(
    `SELECT DISTINCT x.page_id FROM sync_detached_updates x LEFT JOIN document_drafts d ON d.page_id = x.page_id
     WHERE x.operation_id <> ? AND (d.page_id IS NULL OR d.retired = 1 OR x.operation_id <> d.create_id) ORDER BY 1`,
    [RECOVERED_TEXT],
  );
  for (const { page_id } of pages) yield* recoverSetAsideRows(tx, page_id);
  const visible = (yield* supportsDocumentHolds(tx)) ? visibleDocumentEdits("document_drafts.page_id") : "1";
  yield* tx.run(
    { table: "document_drafts" },
    `UPDATE document_drafts SET session = ? WHERE retired = 0 AND session <> ? AND ${visible} AND (generation <> ? OR NOT EXISTS (
       SELECT 1 FROM document_updates u WHERE u.page_id = document_drafts.page_id AND u.origin = 'local' AND u.acknowledged = 0
     ))`,
    [session, session, generation],
  );
}

/** Whether the page has unsent work, what a hold keeps (`holdTrashedDocument`): unsent local rows, or an unretired draft. */
export function* unsentWork(tx: ReadTransaction, pageId: string): Task<boolean> {
  if (!(yield* editorTables(tx))) return false;
  const rows = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0)`,
    [pageId, pageId],
  );
  return rows.length > 0;
}

/**
 * The page moved to the trash, by itself or with the trashed page `root`. Its unacknowledged rows stay with their IDs,
 * an editor page is blocked as `gone` until a newer catalog lists it again, and the hold records `root`, and for a
 * database row's body its database (`database`, migration 606). A page created on this iPad keeps its draft, with or
 * without rows, and its acknowledged rows, which the draft is edited on: `"local"`. Returns false when there is
 * nothing to keep.
 */
export function* holdTrashedDocument(
  tx: WriteTransaction,
  pageId: string,
  hold: { root: string; generation: string; stamp: string; database?: string; workspace?: string },
): Task<false | "unsent" | "local"> {
  if (yield* documentEditsHeld(tx, pageId)) return false;
  if (!(yield* editorTables(tx))) return false;
  const rows = yield* pendingRows(tx, pageId);
  const draft = (yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length > 0;
  if (!rows.length && !draft) return false;
  if (yield* supportsDocumentHolds(tx)) {
    yield* tx.run({ table: "document_trash", key: pageId },
      "INSERT OR REPLACE INTO document_trash(page_id, root, database_id, workspace_id) VALUES (?, ?, ?, ?)",
      [pageId, hold.root, hold.database ?? null, hold.workspace ?? null]);
  } else if (hold.database === undefined) {
    yield* tx.run({ table: "document_trash", key: pageId }, "INSERT OR REPLACE INTO document_trash(page_id, root) VALUES (?, ?)", [pageId, hold.root]);
  } else {
    yield* tx.run({ table: "document_trash", key: pageId }, "INSERT OR REPLACE INTO document_trash(page_id, root, database_id) VALUES (?, ?, ?)", [
      pageId,
      hold.root,
      hold.database,
    ]);
  }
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

/**
 * Pages whose rows the trash holds, with the trashed page that holds them, and for a database row's body its database
 * (migration 606; null for a catalog page, and on replicas before it).
 */
export function* readTrashHolds(tx: ReadTransaction): Task<{ page_id: string; root: string; database_id: string | null }[]> {
  if (!(yield* editorTables(tx))) return [];
  // Every column: replicas older than migration 606 have no database_id.
  const holds = yield* tx.all<{ page_id: string; root: string; database_id?: string | null }>("SELECT * FROM document_trash ORDER BY page_id");
  return holds.map(({ page_id, root, database_id }) => ({ page_id, root, database_id: database_id ?? null }));
}

/** The page is back from the trash; its `gone` block clears once the sender sees it writable in the newer catalog. */
export function* releaseTrashHold(tx: WriteTransaction, pageId: string): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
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
 * hold, which keeps an edited page's unacknowledged rows only); for a database row's Document body, the same write
 * deletes them (`endRowBodyGeneration`). When a row is of an earlier generation, the body alone: what the server took
 * in the old generation is not known to be in the body it was restored to.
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

/**
 * `update` without the deletions of items below `held`, the state vector of who gets it. A deletion of text the server
 * has can be half of a move whose insertion waits, and must not go without it. What the update deletes of its own items
 * stays: that text would show again.
 */
export function withoutHeldDeletions(update: Uint8Array, held: Map<number, number>): Uint8Array {
  const { ds } = decodeUpdate(update);
  // An update ends with its delete set. A snapshot is a delete set and a state vector, which is one byte when empty.
  const encoded = () => encodeSnapshot(createSnapshot(ds, new Map())).subarray(0, -1);
  const items = update.subarray(0, update.length - encoded().length);
  for (const [client, ranges] of [...ds.clients]) {
    const from = held.get(client) ?? 0;
    const own = ranges
      .filter(({ clock, len }) => clock + len > from)
      .map(({ clock, len }) => ({ clock: Math.max(clock, from), len: Math.min(len, clock + len - from) }));
    if (own.length) ds.clients.set(client, own);
    else ds.clients.delete(client);
  }
  const deletions = encoded();
  const result = new Uint8Array(items.length + deletions.length);
  result.set(items);
  result.set(deletions, items.length);
  return result;
}

const waits = ({ store }: Doc) => !!(store.pendingStructs || store.pendingDs);

/**
 * What the server state this iPad stored of a page holds beyond `server`, as one update, or undefined when it adds
 * nothing: the readable downloaded body, when there is one, and the remote and acknowledged rows, with `kept` (bodies
 * that only an editing session still holds, its `replaced`). Only what integrates on `server` goes, and a part that
 * cannot be read adds nothing. Read from the replica, never from an editing document, so it carries no
 * unsent local item. The editing session's repair and, with the editor closed, the sender's refusal round both take
 * this, so an open editor changes nothing but `kept`.
 */
export function* storedBeyond(tx: ReadTransaction, pageId: string, server: Uint8Array, kept: readonly Uint8Array[] = []): Task<Uint8Array | undefined> {
  const [body] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
  const rows = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence", [pageId]);
  const doc = new Doc();
  const serverDoc = new Doc();
  try {
    // A part that cannot be read is left out, not the whole copy: the rest can still hold what the server lacks.
    for (const update of [...kept, ...(body ? [body.body] : []), ...rows.map(({ bytes }) => bytes)]) {
      try {
        applyUpdate(doc, update);
      } catch {
        // Not decodable: it adds nothing.
      }
    }
    applyUpdate(serverDoc, server);
    const known = snapshot(serverDoc);
    const vector = encodeStateVector(serverDoc);
    const missing = encodeStateAsUpdate(doc, vector);
    if (snapshotContainsUpdate(known, missing)) return undefined;
    // Only what integrates on `server`: a part that builds on what neither the server nor the stored copy holds would
    // be refused in every round and journaled again in the next.
    applyUpdate(serverDoc, missing);
    // While any part waits, a deletion can be half of a move: what the server shows stays.
    const torn = waits(doc) || waits(serverDoc);
    serverDoc.store.pendingStructs = null;
    serverDoc.store.pendingDs = null;
    const whole = encodeStateAsUpdate(serverDoc, vector);
    const placeable = torn ? withoutHeldDeletions(whole, known.sv) : whole;
    return snapshotContainsUpdate(known, placeable) ? undefined : placeable;
  } catch {
    return undefined;
  } finally {
    doc.destroy();
    serverDoc.destroy();
  }
}

type Target = { session: string; generation: string };

/**
 * The sequences of the page's remote and acknowledged rows that its downloaded body of `generation` holds: applying one
 * to the body changes nothing and leaves nothing pending. A row of an earlier generation is never among the page's
 * rows: the catalog's write that saw the new generation deleted them, for a catalog page in its purge and for a
 * database row's body in `endRowBodyGeneration`, and the sender acknowledges a row only in its own session and
 * generation. So a row the body lacks is one the server took in this generation, stored after the body was
 * downloaded, and stays.
 */
function* coveredRows(tx: ReadTransaction, pageId: string, generation: string): Task<number[]> {
  const [stored] = yield* tx.all<{ body: Uint8Array }>(
    `SELECT body FROM download_pages WHERE page_id = ? AND kind = 'document' AND generation = ? AND body IS NOT NULL
       AND reason IS NOT 'body_unavailable'`,
    [pageId, generation],
  );
  if (!stored) return [];
  const rows = yield* tx.all<{ sequence: number; bytes: Uint8Array }>(
    "SELECT sequence, bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence",
    [pageId],
  );
  if (!rows.length) return [];
  const doc = new Doc();
  try {
    applyUpdate(doc, stored.body);
    let changed = false;
    doc.on("update", () => {
      changed = true;
    });
    const covered: number[] = [];
    for (const row of rows) {
      if (doc.store.pendingStructs || doc.store.pendingDs) break;
      changed = false;
      try {
        applyUpdate(doc, row.bytes);
      } catch {
        break;
      }
      if (!changed && !doc.store.pendingStructs && !doc.store.pendingDs) covered.push(row.sequence);
    }
    return covered;
  } catch {
    return [];
  } finally {
    doc.destroy();
  }
}

/**
 * The page's unacknowledged draft of an earlier catalog session in the target's restore generation, after signing in
 * again: its rows are of the draft's session.
 */
function* earlierDraft(tx: ReadTransaction, pageId: string, target: Target): Task<Target | undefined> {
  const [draft] = yield* tx.all<Target>("SELECT session, generation FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId]);
  return draft && draft.session !== target.session && draft.generation === target.generation ? draft : undefined;
}

/**
 * The page's unacknowledged rows when some are of another session or generation, a draft row taking its draft's
 * (`earlierDraft`). Undefined when there is a draft row of a draft of the current session, or of no draft.
 */
function* staleRows(tx: ReadTransaction, pageId: string, target: Target, draft: Target | undefined): Task<(EditorRow & { edit: number })[] | undefined> {
  const rows = (yield* pendingRows(tx, pageId)).map((row) => (row.edit || !draft ? row : { ...row, session: draft.session, generation: draft.generation }));
  const current = (row: EditorRow) => row.session === target.session && row.generation === target.generation;
  if (!rows.length || (!draft && rows.some(({ edit }) => !edit)) || rows.every(current)) return;
  return rows;
}

/** A draft of an earlier catalog session joins `session`, once `reconcileDocumentRows` has placed its rows. */
function* adoptDraft(tx: WriteTransaction, pageId: string, session: string): Task<void> {
  yield* tx.run({ table: "document_drafts", key: pageId }, "UPDATE document_drafts SET session = ? WHERE page_id = ? AND retired = 0", [session, pageId]);
}

/**
 * Applies the rows in sequence order to a scratch document built from `base`, as `reconcileDocumentRows` describes.
 * `own`: the base is what the iPad stored, not the server's own copy.
 */
function placeRows<T extends EditorRow>(rows: readonly T[], base: Uint8Array, target: Target, own = false) {
  const current = (row: EditorRow) => row.session === target.session && row.generation === target.generation;
  const contained: string[] = [];
  const renumbered: T[] = [];
  const recovered: T[] = [];
  const dropped: string[] = [];
  // Server state of the target's generation this base cannot place: a fuller copy of the server's might.
  let unplaced = 0;
  const placed: Uint8Array[] = [];
  let changed = false;
  const build = () => {
    const doc = new Doc();
    applyUpdate(doc, base);
    for (const bytes of placed) applyUpdate(doc, bytes);
    doc.on("update", () => {
      changed = true;
    });
    return doc;
  };
  let doc = new Doc();
  try {
    applyUpdate(doc, base);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("The Document body is incomplete.");
    doc.destroy();
    doc = build();
    for (const row of rows) {
      // Server state of an earlier restore generation is never placed: the server was restored to before it.
      if (row.server && row.generation !== target.generation) {
        dropped.push(row.operation_id);
        continue;
      }
      if (recovered.length) {
        if (row.server) dropped.push(row.operation_id);
        else recovered.push(row);
        continue;
      }
      changed = false;
      let integrated = true;
      try {
        applyUpdate(doc, row.bytes);
      } catch {
        integrated = false;
      }
      if (!integrated || doc.store.pendingStructs || doc.store.pendingDs) {
        if (!row.server) {
          recovered.push(row);
          continue;
        }
        // Server state that cannot be placed is dropped, not turned into recovery text: the person typed none of it.
        dropped.push(row.operation_id);
        if (row.generation === target.generation) unplaced++;
        doc.destroy();
        doc = build();
        continue;
      }
      placed.push(row.bytes);
      if (current(row)) continue;
      else if (changed || (own && row.server)) renumbered.push(row);
      else contained.push(row.operation_id);
    }
  } finally {
    doc.destroy();
  }
  return { contained, renumbered, recovered, dropped, unplaced };
}

/**
 * Whether reconciling with `base` would turn some of the page's rows into recovery text, or drop server state of the
 * target's generation it cannot place. What the iPad stored can lack server content its editing session received
 * since (a snapshot it opened from, a repair), so the sender asks the server for its copy before any row becomes
 * recovery text or such a row is dropped.
 */
export function* reconcilingRecovers(tx: ReadTransaction, pageId: string, base: Uint8Array, target: Target): Task<boolean> {
  const rows = yield* staleRows(tx, pageId, target, yield* earlierDraft(tx, pageId, target));
  if (!rows) return false;
  const { recovered, unplaced } = placeRows(rows, base, target);
  return recovered.length > 0 || unplaced > 0;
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
 * A row that carries server state (`JournalEntry.server`: what the server lost, or the sender's repair) is no typing:
 *
 * - of an earlier restore generation, it is deleted without being placed. It holds server state of that generation,
 *   which the restore went back from, and sending it into this one would bring that state back: text the server lost
 *   before the backup, deletions the backup undid. The rows after it are placed without it, on their merits;
 * - of this generation (only the catalog session changed, after signing in again), it is placed like the person's rows:
 *   deleted when the base holds it, otherwise renumbered and sent, as the server state of this generation it is. Only
 *   the server's own copy can show that it holds the row: `own` says that the base is what the iPad stored, and such a
 *   row is a copy of that, journaled because the server lost it. It is renumbered and sent whatever that base holds; a
 *   server that has the text again takes it once and changes nothing;
 * - it never becomes recovery text and never makes the rows after it recovery text: one that cannot be placed, or
 *   that comes after a row that cannot, is deleted. Before one of this generation is deleted for not being placed on
 *   what the iPad stored, the sender places it on the server's copy (`reconcilingRecovers`).
 *
 * Rows of the target before that point keep their IDs. Remote and acknowledged rows stay when every row is of the
 * target's generation, as the server's copy they are, until a body covers them; when a row is of an earlier
 * generation, those the page's downloaded body of the target's generation holds are deleted (`coveredRows`), and the
 * others, which the server took in the target's generation, stay. The head is deleted. Returns undefined, changing
 * nothing, when the page has no row of another session or generation, or has draft rows of a draft of the current
 * session, which keep the drafts' lifecycle. Throws when the base itself is incomplete.
 *
 * A draft of an earlier catalog session in the target's generation (signing in again with unsent draft rows) is
 * reconciled the same way, its rows taking the draft's session, and joins the target's session in the same write.
 * Its rows the server already holds are acknowledged rather than deleted: the draft is edited on its acknowledged
 * rows until a body covers them. When one of its rows cannot be placed, the draft's rows that are not on the server
 * become recovery text (`endDraftAccess`) and the draft retires: a draft row is sent only with its draft.
 */
export function* reconcileDocumentRows(
  tx: WriteTransaction,
  pageId: string,
  base: Uint8Array,
  target: Target,
  newId: () => string,
  own = false,
): Task<Reconciled | undefined> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  const draft = yield* earlierDraft(tx, pageId, target);
  const rows = yield* staleRows(tx, pageId, target, draft);
  if (!rows) {
    if (draft) yield* adoptDraft(tx, pageId, target.session);
    return draft && { renumbered: [], contained: 0, recovered: 0 };
  }
  const { contained, renumbered, recovered, dropped } = placeRows(rows, base, target, own);
  const drafted = new Set(rows.flatMap(({ edit, operation_id }) => (edit ? [] : [operation_id])));
  const writer = storageTransaction(tx);
  if (rows.some(({ generation }) => generation !== target.generation)) {
    const covered = yield* coveredRows(tx, pageId, target.generation);
    if (covered.length) {
      yield* writer.runInternal(
        { table: "document_updates", key: pageId },
        "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1 AND sequence IN (SELECT value FROM json_each(?))",
        [pageId, JSON.stringify(covered)],
      );
    }
  }
  yield* deleteRows(tx, pageId, [...contained.filter((id) => !drafted.has(id)), ...dropped]);
  for (const id of contained) {
    if (!drafted.has(id)) continue;
    yield* acknowledgeDocumentUpdate(tx, pageId, id);
    yield* deleteDraftText(tx, pageId, [id]);
  }
  // A draft that cannot send every row retires, so none of its rows is sent.
  const retire = draft && recovered.length > 0;
  const ids: string[] = [];
  for (const row of renumbered) {
    if (retire && !row.edit) continue;
    const operationId = newId();
    ids.push(operationId);
    const moved = yield* writer.runInternal(
      { table: "document_updates", key: pageId },
      "UPDATE document_updates SET operation_id = ? WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0",
      [operationId, pageId, row.operation_id],
    );
    if (!moved.changes) throw new Error("The document operation is no longer pending.");
    if (row.edit) {
      yield* tx.run(
        { table: "document_edits", key: pageId },
        "UPDATE document_edits SET operation_id = ?, session = ?, generation = ?, dispatched = 0 WHERE page_id = ? AND operation_id = ?",
        [operationId, target.session, target.generation, pageId, row.operation_id],
      );
    } else yield* renumberDraftText(tx, pageId, row.operation_id, operationId);
  }
  yield* recoverEditorRows(
    tx,
    pageId,
    recovered.filter(({ edit }) => edit),
  );
  if (retire) yield* endDraftAccess(tx, pageId, "dependencies");
  else if (draft) yield* adoptDraft(tx, pageId, target.session);
  yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  return {
    renumbered: ids,
    contained: contained.length,
    recovered: retire ? recovered.length + renumbered.filter(({ edit }) => !edit).length : recovered.length,
  };
}

/**
 * Whether the page has a draft that has not retired. Its rows keep the drafts' path for `document_dependencies_missing`
 * (`plan.draft` in send.ts), also when they are editor rows: typing in the editor on a page created on this iPad
 * journals editor rows, and once the draft's own rows are acknowledged they can be the only rows the page has.
 */
function* unretiredDraft(tx: ReadTransaction, pageId: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length > 0;
}

/** The rows that integrate on `server` one after another, each without what a row before it left pending. */
function placedOn(server: Uint8Array, rows: readonly EditorRow[]): Set<string> {
  const placed: EditorRow[] = [];
  for (const row of rows) {
    const doc = new Doc();
    try {
      for (const update of [server, ...placed.map(({ bytes }) => bytes), row.bytes]) applyUpdate(doc, update);
      if (!doc.store.pendingStructs && !doc.store.pendingDs) placed.push(row);
    } catch {
      // Not decodable: not placed.
    } finally {
      doc.destroy();
    }
  }
  return new Set(placed.map(({ operation_id }) => operation_id));
}

/**
 * After `document_dependencies_missing` for an editor page, in the sender's write, before any row is placed
 * (`recoverUnplaceableRows`). `base` is the server's fresh snapshot with the repair of this round, if there is one:
 * `repair` names its row, which the same write journaled ahead of the others, and the snapshot alone (`server`).
 *
 * - The page's server-state rows of `target` (what the server lost, an earlier repair) that were never dispatched, and
 *   that `base` with the dispatched ones holds, are deleted: sending one too would have the server accept the same
 *   server state again under another ID. A dispatched one keeps its ID and is sent again, as every dispatched row is
 *   until the server acknowledges it; the sender computes its repair without what such a row carries.
 * - The other server-state rows move ahead of the person's rows, keeping their IDs, bytes and order: they hold only
 *   server state, which never depends on a row the server has not acknowledged, while a row typed into text the server
 *   lost depends on the row that brings that text back.
 * - Among them, the dispatched ones that the snapshot can place, one after another, go ahead of the repair, which was
 *   worked out without what they carry and can build on it. Every other one follows it: the repair holds what a
 *   dispatched one that the snapshot cannot place builds on.
 *
 * So the order after the write is: dispatched server-state rows the snapshot places, the repair, the other server-state
 * rows, the person's rows in the order they were journaled. The server applies a request's rows in this order and
 * refuses all of them when one needs a later one.
 *
 * Without `base` (no snapshot route) only the move happens. With a draft row on the page, or a draft that has not
 * retired, nothing changes. Returns whether a row was deleted or moved.
 */
export function* serverStateFirst(
  tx: WriteTransaction,
  pageId: string,
  target: Target,
  base?: Uint8Array,
  repair?: { operationId: string; server: Uint8Array },
): Task<boolean> {
  if (yield* documentEditsHeld(tx, pageId)) return false;
  if (yield* unretiredDraft(tx, pageId)) return false;
  const rows = yield* pendingRows(tx, pageId);
  const state = (row: (typeof rows)[number]) => !!row.edit && row.server && row.session === target.session && row.generation === target.generation;
  const held = new Set<string>();
  const ahead = repair ? placedOn(repair.server, rows.filter((row) => state(row) && row.dispatched)) : new Set<string>();
  if (base) {
    const doc = new Doc();
    try {
      applyUpdate(doc, base);
      for (const row of rows) {
        if (!state(row) || !row.dispatched) continue;
        try {
          applyUpdate(doc, row.bytes);
        } catch {
          // Not decodable: it holds nothing the other rows can count on.
        }
      }
      const known = snapshot(doc);
      for (const row of rows) {
        if (state(row) && !row.dispatched && row.operation_id !== repair?.operationId && snapshotContainsUpdate(known, row.bytes)) held.add(row.operation_id);
      }
    } finally {
      doc.destroy();
    }
  }
  const kept = rows.filter(({ operation_id }) => !held.has(operation_id));
  // 0: ahead of the repair; 1: the repair; 2: other server state; 3: the person's.
  const rank = (row: (typeof rows)[number]) => (!state(row) ? 3 : ahead.has(row.operation_id) ? 0 : row.operation_id === repair?.operationId ? 1 : 2);
  const order = kept.every(({ edit }) => edit) ? [...kept].sort((a, b) => rank(a) - rank(b)) : kept;
  const moved = order.findIndex((row, i) => row !== kept[i]);
  yield* deleteRows(tx, pageId, [...held]);
  if (moved >= 0) {
    // Inserted again in the new order from the first row that moved, as a prepended row is: sequences only grow.
    const written = new Map(
      (yield* tx.all<{ operation_id: string; written: Uint8Array | null }>(
        "SELECT operation_id, written FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0",
        [pageId],
      )).map((row) => [row.operation_id, row.written]),
    );
    const writer = storageTransaction(tx);
    const change = { table: "document_updates", key: pageId };
    for (const { operation_id, bytes } of order.slice(moved)) {
      yield* writer.runInternal(change, "DELETE FROM document_updates WHERE page_id = ? AND operation_id = ? AND origin = 'local' AND acknowledged = 0", [
        pageId,
        operation_id,
      ]);
      yield* writer.runInternal(change, "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged, written) VALUES (?, ?, ?, 'local', 0, ?)", [
        pageId,
        operation_id,
        bytes,
        written.get(operation_id) ?? null,
      ]);
    }
  }
  return held.size > 0 || moved >= 0;
}

/**
 * After the third `document_dependencies_missing` in a row for an editor page, in a round of the sender in which
 * nothing else changed (no row moved or deleted, no repair journaled), in the sender's write. Each row is tried in
 * sequence order on `base`, the server's fresh snapshot with what the iPad's stored copy holds beyond it, and on the
 * rows placed before it:
 *
 * - a row that integrates and leaves nothing pending is placed: it stays, and is sent again with its ID;
 * - a typed row that does not was typed into something neither the server nor this iPad holds any more: it becomes
 *   recovery text (`recoverEditorRows`). That happens when the only copy of what it was typed into is gone from the
 *   iPad's stored copy too: a trash hold purged the body and remote rows, or a newer body replaced the body and the
 *   build that kept the replaced one ended, before the server lost that text. While an editing build keeps it, its
 *   repair carries that text, and the round that journals it places nothing;
 * - a server-state row that does not is deleted: what it was built on is gone, and the iPad's stored copy still holds
 *   what it carries if it ever held it (the row is a copy of the stored body and rows, or of a body that only the
 *   editing session kept in memory). The person typed none of it.
 *
 * A row that depends on a row that was not placed cannot be placed either: what it depends on is not in the document.
 * Rows after one that cannot be placed are placed on their own merits (rows of two editing builds are never merged,
 * `mergeUndispatched`), unlike restore reconciliation (`placeRows`),
 * where every typed row after the first that cannot be placed becomes recovery text. Unplaced, such rows would never be
 * sent, and nothing would show them. When a row was recovered or deleted, the head is deleted, so the session opens
 * again on what is left. Returns false, changing nothing, when every row places (the refusal stays unexplained and the
 * page blocks as `dependencies`), when the page holds a draft row, a draft that has not retired or a row of another
 * session or generation, or when `base` is incomplete. `knownPersonal`: the rows were typed in one of the account's own
 * workspaces (`confirmsPersonalOrigin`), which the text can no longer show once they are gone.
 */
export function* recoverUnplaceableRows(
  tx: WriteTransaction, pageId: string, base: Uint8Array, target: Target, knownPersonal = false,
): Task<boolean> {
  if (yield* documentEditsHeld(tx, pageId)) return false;
  if (yield* unretiredDraft(tx, pageId)) return false;
  const rows = yield* pendingRows(tx, pageId);
  if (!rows.length || rows.some((row) => !row.edit || row.session !== target.session || row.generation !== target.generation)) return false;
  const recovered: typeof rows = [];
  const dropped: string[] = [];
  const placed: Uint8Array[] = [];
  const build = () => {
    const doc = new Doc();
    applyUpdate(doc, base);
    for (const bytes of placed) applyUpdate(doc, bytes);
    return doc;
  };
  let doc: Doc | undefined;
  try {
    doc = build();
    if (doc.store.pendingStructs || doc.store.pendingDs) return false;
    for (const row of rows) {
      let integrated = true;
      try {
        applyUpdate(doc, row.bytes);
      } catch {
        integrated = false;
      }
      if (integrated && !doc.store.pendingStructs && !doc.store.pendingDs) {
        placed.push(row.bytes);
        continue;
      }
      if (row.server) dropped.push(row.operation_id);
      else recovered.push(row);
      // What the row left behind is not part of the document the next row is tried on.
      doc.destroy();
      doc = build();
    }
  } catch {
    return false;
  } finally {
    doc?.destroy();
  }
  if (!recovered.length && !dropped.length) return false;
  yield* deleteRows(tx, pageId, dropped);
  yield* recoverEditorRows(tx, pageId, recovered, knownPersonal);
  yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  return true;
}

/**
 * Lets the account recovery export of a damaged replica offer the typed text of editor rows and draft rows instead of
 * their bytes, and tell a draft's plain-text buffer from other rows. The rows themselves count as unsent Document
 * updates already.
 */
export const pendingDocumentEdits: UnsentWorkRegistration = {
  owner: "Document",
  query: "SELECT 1 FROM document_edits LIMIT 1",
  salvage: [
    { table: "document_edits", columns: ["operation_id", "page_id", "typed"], migration: documentEditMigration.id },
    { table: "document_draft_edits", columns: ["operation_id", "page_id", "typed"], migration: documentDraftTypedMigration.id },
    { table: "document_drafts", columns: ["page_id", "create_id"], migration: documentDraftMigration.id },
  ],
};

/**
 * The unsent Document work an account recovery export offers: each page's unsent editor and draft rows as one update
 * holding only their typed text (`edits`: journal rows, with `exportedDraftTexts` or `salvagedDraftTexts`, which give
 * every other row a text, a damaged replica's editor row whose journal row was lost included). A row with no typed text
 * in `edits` is offered as stored: the recovered text, an update that holds only text.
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
  // As in the recovery update, the text does not start with an empty line (`withRecovered`).
  const offered = [...text].map(([page_id, value]) => [page_id, readable(value).replace(/^\n+/, "")] as const);
  return [...kept, ...offered.filter(([, value]) => value).map(([page_id, value]) => ({ page_id, operation_id: "unsent-text", bytes: recoveryUpdate(value) }))];
}
