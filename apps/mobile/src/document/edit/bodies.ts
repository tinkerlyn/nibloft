import * as Y from "yjs";
import { readableDocument } from "../../downloads/store";
import { DOCUMENT_FIELD, DOCUMENT_REPAIR_ORIGIN, writtenBy, type Written } from "../../reuse/document";
import { confirmsPersonalOrigin } from "../../policy/document-access";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import { knownServerState, moveTypedToRecovery } from "./access";
import { appendDocumentEdit, readPendingRows, readRecords, UPDATE_LIMIT, type PendingRow } from "./journal";
import { covers, openInOrder, openTracked, pending, serverSnapshot, setAside, type StoredRow, readStoredRows } from "./moves";
import { recordOf, recordsAfterNaming, type RowRecord } from "./record";
import { namingGuard, namingUpdate, type StrictRange } from "./strict";
import { readable } from "./typed";

/**
 * What a newer body of a Document does to the page's unsent editor rows when no editing session has the page open (the
 * README, "A body stored under unsent rows"). The server collects what is deleted: a paragraph the browser joined away
 * reaches the iPad in a body as a placeholder that holds nothing, and typing replayed onto it lands nowhere.
 */

type Target = { session: string; generation: string };

/**
 * The catalog's session and generation, when every editor row of the page is of them and the page has no draft that
 * has not retired: the rows this file may add to. Otherwise undefined, and the rows wait for their reconciliation or
 * keep the drafts' lifecycle.
 */
function* editorTarget(tx: ReadTransaction, pageId: string, rows: readonly PendingRow[]): Task<Target | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
  const target = { session: catalog.session, generation: catalog.watermark.incarnation };
  if ((yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length) return;
  if (rows.some((row) => !row.edit || row.session !== target.session || row.generation !== target.generation)) return;
  return target;
}

/** The page's editor rows a request has left with, for `followBody`: read before the body is asked for. */
export const dispatchedRows = "SELECT operation_id FROM document_edits WHERE page_id = ? AND dispatched = 1";

/** Every item and deletion of a whole-state update. */
function stateOf(update: Uint8Array): Y.Snapshot {
  return serverSnapshot(update, Y.encodeStateVectorFromUpdate(update));
}

function union(a: Y.Snapshot, b: Y.Snapshot): Y.Snapshot {
  const sv = new Map(a.sv);
  for (const [client, clock] of b.sv) sv.set(client, Math.max(clock, sv.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([a.ds, b.ds]), sv);
}

/**
 * The repair a newer body calls for, as an open session makes it when it applies the body (`applyBody`): the
 * page as a build opens it from the body before and the stored rows, with the newer body applied as another replica's
 * change. Undefined when there is nothing to repair, when the build is broken or waits for something, when it set rows
 * aside (half of a move can wait in one: nothing is repaired on such a document, as in the session and the sender), or
 * when the repair is larger than a row. `meanwhile` are the page's unacknowledged rows that left after the body was asked for.
 */
function bodyRepair(
  previous: Uint8Array,
  rows: readonly StoredRow[],
  body: Uint8Array,
  meanwhile: readonly Uint8Array[],
): { update: Uint8Array; record: RowRecord } | undefined {
  const { doc, tracker, known, broken, aside } = openTracked(previous, rows);
  try {
    if (broken || !known || pending(doc) || aside.length) return;
    const server = stateOf(body);
    tracker.serverHolds(server.sv);
    Y.applyUpdate(doc, Y.diffUpdate(body, Y.encodeStateVector(doc)));
    if (pending(doc)) return;
    const repaired: Uint8Array[] = [];
    const writes: (Written | undefined)[] = [];
    const updated = (update: Uint8Array, origin: unknown) => {
      if (origin === DOCUMENT_REPAIR_ORIGIN) repaired.push(update);
    };
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    const told = (transaction: Y.Transaction) => {
      if (transaction.origin === DOCUMENT_REPAIR_ORIGIN) writes.push(writtenBy(fragment, transaction));
    };
    doc.on("afterTransaction", told);
    doc.on("update", updated);
    try {
      // Own copies go only for what the newest known state deleted (`MoveTracker.repair`): the body's, unless a stored
      // read is newer than it. Or an own row can be: it left while the body was on its way, and the body lacks it. The
      // server can have taken it after it made this body, and a browser can have deleted its own copy for the iPad's since.
      const newest = covers(server, known) && meanwhile.every((row) => Y.snapshotContainsUpdate(server, row));
      tracker.repair(union(known, server), newest ? server : null);
    } finally {
      doc.off("afterTransaction", told);
      doc.off("update", updated);
    }
    const update = repaired.length ? Y.mergeUpdates(repaired) : undefined;
    return update && update.length <= UPDATE_LIMIT ? { update, record: recordOf(doc, writes, "", "repair") } : undefined;
  } catch {
    return undefined;
  } finally {
    tracker.destroy();
    doc.destroy();
  }
}

/**
 * In the download queue's write that stores `body`, a newer body of the page, before it replaces the one before: for a
 * page with unsent editor rows of the catalog's session and generation, the rebuild an open session would make. With
 * the body before still stored, the newer body is applied to the page built from it and the rows, as another replica's
 * change, and the tracker's repair is journaled: typing a browser joined away follows the browser's copy, and a settle
 * the newer body calls for is made. Then typing whose place is gone becomes recovery text (`recoverPlaceless`). A page
 * without unsent editor rows is only read: its body is stored as it would be without this. `left` are the rows that had
 * left when the body was asked for (`dispatchedRows`).
 */
export function* followBody(
  tx: WriteTransaction, replica: Replica, pageId: string, body: Uint8Array, newId: () => string, left: ReadonlySet<string>,
): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM document_edits WHERE page_id = ? LIMIT 1", [pageId])).length) return;
  const rows = yield* readPendingRows(tx, pageId);
  if (!rows.some((row) => row.edit && !row.server)) return;
  const target = yield* editorTarget(tx, pageId, rows);
  if (!target) return;
  const [previous] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
  if (previous) {
    const meanwhile = rows.flatMap((row) => (row.dispatched && !row.server && !left.has(row.operationId) ? [row.bytes] : []));
    const repair = bodyRepair(previous.body, yield* readStoredRows(tx, pageId), body, meanwhile);
    if (repair) yield* appendDocumentEdit(tx, { pageId, ...target, ...repair, typed: "", operationId: newId() });
  }
  yield* recoverPlaceless(tx, replica, pageId, body, newId, target, previous?.body);
}

/**
 * Which unsent row typed a unit, for the units those rows inserted: an own copy (a split, a join, an undo) is followed
 * back to the typing it copied, as the strict plan follows it (`planNames`), on the page built from `before`, the body
 * the rows were made on. Undefined when the text is not this iPad's typing: a copy of what the server held. When a row
 * inserted more text than it typed, a copy was not inferred (its source may be collected): none of it is told
 * from typing, and none is returned.
 */
function typists(before: Uint8Array | undefined, stored: readonly StoredRow[], rows: readonly PendingRow[]): (id: Y.ID) => PendingRow | undefined {
  const own = rows.filter((row) => row.edit && !row.server);
  const units = new Map<string, PendingRow>();
  // The line breaks of code, which typed text does not tell from those Enter made between blocks: neither is counted.
  const breaks = new Set<string>();
  for (const row of own)
    for (const struct of Y.decodeUpdate(row.bytes).structs)
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentString)
        for (let offset = 0; offset < struct.length; offset++) {
          const unit = `${struct.id.client}:${struct.id.clock + offset}`;
          units.set(unit, row);
          if (struct.content.str[offset] === "\n") breaks.add(unit);
        }
  // A row that only deletes names recovered typing, already out of its row's typed text.
  const named = Y.mergeDeleteSets(own.map(({ bytes }) => Y.decodeUpdate(bytes)).flatMap(({ structs, ds }) => (structs.length ? [] : [ds])));
  const { doc, tracker } = openInOrder(before, stored);
  try {
    const roots = new Map<string, Y.ID>();
    const written = new Map<PendingRow, number>();
    for (const [unit, row] of units) {
      const [client, clock] = unit.split(":").map(Number) as [number, number];
      let root = Y.createID(client, clock);
      for (let step = 0, source = tracker.copiedFrom(root); source && step < 32; step++, source = tracker.copiedFrom(root)) root = source;
      roots.set(unit, root);
      if (root.client === client && root.clock === clock && !breaks.has(unit) && !Y.isDeleted(named, root)) written.set(row, (written.get(row) ?? 0) + 1);
    }
    const unsure = new Set(own.filter((row) => (written.get(row) ?? 0) > readable(row.typed).replaceAll("\n", "").length));
    return (id) => {
      const root = roots.get(`${id.client}:${id.clock}`);
      const row = root && units.get(`${root.client}:${root.clock}`);
      return row && !unsure.has(row) ? row : undefined;
    };
  } finally {
    tracker.destroy();
    doc.destroy();
  }
}

/** One piece of typing whose place is gone: units with consecutive clocks one row typed, and their text. */
type Piece = { row: PendingRow; ids: Y.ID[]; text: string };

/**
 * The iPad's own typing whose place is gone, in the page as a build opens it from `body` (what the server holds) and
 * the stored rows: units of text an unsent editor row inserted that the build holds only as collected placeholders,
 * which no stored row deletes and the server never held. The server collected what they were typed into, so they show
 * nowhere, on the iPad or on the server. A unit the server holds (sent, its reply lost) was there for whoever deleted or
 * moved it: delete wins, and that device's copy may show it. Pieces in sequence order, then clock order.
 */
function placeless(body: Uint8Array, stored: readonly StoredRow[], rows: readonly PendingRow[], before?: Uint8Array): Piece[] | undefined {
  const doc = new Y.Doc({ gc: false });
  try {
    const holds = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(body));
    doc.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(doc, body);
    for (const row of stored) if (row.acknowledged) Y.applyUpdate(doc, row.bytes);
    for (const row of stored) if (!row.acknowledged) Y.applyUpdate(doc, row.bytes);
    // Rows set aside wait for text no copy holds: the page is read without them, as a build shows it.
    if (pending(doc) && !setAside(doc, body, stored).length) return;
    const deleted = Y.mergeDeleteSets(stored.map(({ bytes }) => Y.decodeUpdate(bytes).ds));
    const pieces: Piece[] = [];
    let typist: ((id: Y.ID) => PendingRow | undefined) | undefined;
    for (const row of rows) {
      if (!row.edit || row.server) continue;
      let piece: Piece | undefined;
      for (const struct of Y.decodeUpdate(row.bytes).structs) {
        if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) {
          piece = undefined;
          continue;
        }
        for (let offset = 0; offset < struct.length; offset++) {
          const id = Y.createID(struct.id.client, struct.id.clock + offset);
          const structs = doc.store.clients.get(id.client);
          const held = structs && id.clock < Y.getState(doc.store, id.client) ? structs[Y.findIndexSS(structs as never, id.clock)] : undefined;
          if (id.clock < (holds.get(id.client) ?? 0) || Y.isDeleted(deleted, id) || !(held instanceof Y.GC)) {
            piece = undefined;
            continue;
          }
          typist ??= typists(before, stored, rows);
          const typedBy = typist(id);
          if (!typedBy) {
            piece = undefined;
            continue;
          }
          const last = piece?.ids[piece.ids.length - 1];
          if (!piece || !last || piece.row !== typedBy || last.client !== id.client || last.clock + 1 !== id.clock)
            pieces.push((piece = { row: typedBy, ids: [], text: "" }));
          piece.ids.push(id);
          piece.text += struct.content.str[offset];
        }
      }
    }
    return pieces;
  } catch {
    return undefined;
  } finally {
    doc.destroy();
  }
}

/**
 * Typing whose place is gone (`placeless`) becomes recovery text, in the caller's write, with `server`, what the server
 * holds of the page (a newer body, a reconciliation's base): each piece is taken out of the typed text of the row that
 * typed it, as a strict round takes typing it recovers (`moveTypedToRecovery`), and a naming row deletes its units, so
 * the text shows once and a strict send of the rows is taken. A piece whose text is not in its row's typed text stays as
 * it is. The naming row passes the strict round's guard (`namingGuard`) or nothing is written: it names only units the
 * page's own unsent rows inserted, each deleted in `server` with the rows applied. Run again, it finds nothing more.
 * The text counts as the account's own only as the rows it came from do (`confirmsPersonalOrigin`). Locked rows are not
 * read here, so nothing of a locked page changes. Returns whether it wrote.
 */
export function* recoverPlaceless(
  tx: WriteTransaction,
  replica: Replica,
  pageId: string,
  server: Uint8Array,
  newId: () => string,
  known?: Target,
  before?: Uint8Array,
): Task<boolean> {
  const rows = yield* readPendingRows(tx, pageId);
  if (!rows.some((row) => row.edit && !row.server)) return false;
  const target = known ?? (yield* editorTarget(tx, pageId, rows));
  if (!target) return false;
  const pieces = placeless(server, yield* readStoredRows(tx, pageId), rows, before);
  if (!pieces?.length) return false;
  const typed = new Map<string, string>();
  const moved = new Map<string, StrictRange[]>();
  const named: Y.ID[] = [];
  let recovered = "";
  let last: Y.ID | undefined;
  for (const { row, ids, text } of pieces) {
    const current = typed.get(row.operationId) ?? row.typed;
    const at = current.lastIndexOf(text);
    if (at < 0) {
      last = undefined;
      continue;
    }
    typed.set(row.operationId, current.slice(0, at) + current.slice(at + text.length));
    // Typing that goes on from the piece before, in a later row, is one piece of recovery text.
    const joined = !!last && last.client === ids[0]!.client && last.clock + 1 === ids[0]!.clock;
    recovered += recovered && !joined ? `\n${text}` : text;
    named.push(...ids);
    moved.set(row.operationId, [...(moved.get(row.operationId) ?? []), ...rangesOf(ids)]);
    last = ids[ids.length - 1];
  }
  if (!named.length) return false;
  const ranges = rangesOf(named);
  if (namingGuard({ server, rows: rows.map(({ bytes, edit, server: carries }) => ({ bytes, own: edit && !carries })), named: ranges })) return false;
  const personal = yield* confirmsPersonalOrigin(tx, replica, pageId, target);
  const deletions = Y.decodeUpdate(server).ds;
  const records = recordsAfterNaming(yield* readRecords(tx, pageId), { typed, moved, named: ranges }, ({ client, clock }) =>
    Y.isDeleted(deletions, Y.createID(client, clock)),
  );
  yield* moveTypedToRecovery(tx, pageId, records.rows, recovered, { personal });
  yield* appendDocumentEdit(tx, { pageId, ...target, update: namingUpdate(ranges), typed: "", record: records.naming, operationId: newId() });
  return true;
}

/** Sorted ranges of consecutive clocks per client. */
function rangesOf(ids: readonly Y.ID[]): StrictRange[] {
  const sorted = [...ids].sort((a, b) => a.client - b.client || a.clock - b.clock);
  const ranges: StrictRange[] = [];
  for (const { client, clock } of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last.client === client && last.clock + last.len === clock) last.len++;
    else if (!last || last.client !== client || last.clock + last.len < clock) ranges.push({ client, clock, len: 1 });
  }
  return ranges;
}

/**
 * The page holds typing whose place is gone as a build opened it (`doc`, from the stored body and rows, with no
 * collection): a cheap look at the units of its unsent rows, for the editing session's build to call
 * `recoverPlaceless` only when there is some.
 */
export function holdsPlaceless(doc: Y.Doc, rows: readonly StoredRow[]): boolean {
  const deleted = Y.mergeDeleteSets(rows.map(({ bytes }) => Y.decodeUpdate(bytes).ds));
  for (const row of rows) {
    if (row.origin !== "local" || row.acknowledged || row.server) continue;
    for (const struct of Y.decodeUpdate(row.bytes).structs) {
      if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
      const structs = doc.store.clients.get(struct.id.client);
      if (!structs || struct.id.clock >= Y.getState(doc.store, struct.id.client)) continue;
      for (let index = Y.findIndexSS(structs as never, struct.id.clock); index < structs.length; index++) {
        const held = structs[index]!;
        if (held.id.clock >= struct.id.clock + struct.length) break;
        if (!(held instanceof Y.GC)) continue;
        const from = Math.max(held.id.clock, struct.id.clock);
        const to = Math.min(held.id.clock + held.length, struct.id.clock + struct.length);
        for (let clock = from; clock < to; clock++) if (!Y.isDeleted(deleted, Y.createID(struct.id.client, clock))) return true;
      }
    }
  }
  return false;
}

/**
 * What the server holds of the page as the iPad stored it: the body and the acknowledged rows (`knownServerState`), or the
 * body alone while a row is set aside. What such a row deletes can be half of a move the server lost: only what the
 * body itself no longer has is gone there.
 */
export function* storedServerState(tx: ReadTransaction, pageId: string, target: Target): Task<Uint8Array | undefined> {
  const [stored] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
  return stored && ((yield* knownServerState(tx, pageId, stored.body, target)) ?? stored.body);
}
