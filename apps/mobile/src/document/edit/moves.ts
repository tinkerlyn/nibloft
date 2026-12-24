import * as Y from "yjs";
import { DOCUMENT_FIELD, MoveTracker } from "../../reuse/document";
import type { ReadTransaction, Task } from "../../storage";
import { serverStateRows } from "./access";
import { decodeRecord, recorded, stayedIn, type RowRecord } from "./record";

/**
 * A row of `document_updates` as a build applies it. `server` marks an editor row that carries server state; `typed` is
 * what the person typed in the row, and `record` what the row's edits said they wrote, when it is stored and can be read.
 */
export type StoredRow = { bytes: Uint8Array; acknowledged: number; sequence: number; origin: string; server: boolean; typed?: string; record?: RowRecord };

/** The page's stored rows in sequence order, each marked when it carries server state (`JournalEntry.server`). */
export function* readStoredRows(tx: ReadTransaction, pageId: string): Task<StoredRow[]> {
  const rows = yield* tx.all<Omit<StoredRow, "server" | "record" | "typed"> & { operation_id: string; written: Uint8Array | null; typed: string | null }>(
    `SELECT u.bytes, u.acknowledged, u.sequence, u.origin, u.operation_id, u.written, e.typed
     FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
     WHERE u.page_id = ? ORDER BY u.sequence`,
    [pageId],
  );
  const marked = yield* serverStateRows(tx, pageId);
  return rows.map(({ operation_id, written, typed, ...row }) => {
    const record = decodeRecord(written, typed ?? undefined);
    return { ...row, server: marked.has(operation_id), typed: typed ?? "", ...(record ? { record } : {}) };
  });
}

/** A page's document as a build opens it, with the tracker that saw its own rows applied. */
export type TrackedDocument = {
  doc: Y.Doc;
  tracker: MoveTracker;
  /** What the body alone holds. */
  body?: Y.Snapshot;
  /** What the server is known to hold: the body and the acknowledged rows. */
  known?: Y.Snapshot;
  /** A row failed to apply; the document holds what applied before it. */
  broken: boolean;
  /** Stored rows the server took that build on text no copy holds: the document leaves out what waits (`setAside`). */
  aside: StoredRow[];
};

/**
 * Finds the acknowledged rows that leave the document waiting, when the body and every unsent row are applied whole, and
 * takes what waits out of the document. What applied of them stays, and can be half of a move (`torn` in session.ts).
 * The server took them and lost what they build on, so they are server state the iPad holds a part of, and nothing the
 * person typed waits for them. Returns no row, and leaves the document waiting, when the body or an unsent row waits
 * too: that page stays incomplete.
 */
export function setAside(doc: Y.Doc, body: Uint8Array | undefined, rows: readonly StoredRow[]): StoredRow[] {
  if (!pending(doc)) return [];
  const applied = Y.snapshot(doc);
  const waits = (bytes: Uint8Array) => !Y.snapshotContainsUpdate(applied, bytes);
  if ((body && waits(body)) || rows.some((row) => !row.acknowledged && waits(row.bytes))) return [];
  dropWaiting(doc);
  return rows.filter(({ bytes }) => waits(bytes));
}

/**
 * Up to how many letters may stay in an equal one's place, by the records of a page's rows (`stayedIn`), for the page to be
 * opened by them. Each costs more the more rows there are, and ordinary writing leaves a few in thousands of rows (the
 * README, "The bound", has both measured).
 */
export const MAX_STAYED = 1_000;

/**
 * Whether the moves of a page's own rows come from their records: every one has a complete record, and together they leave
 * no more letters in another's place than `MAX_STAYED`. Asked once, before any row is applied, and answered from the stored
 * rows alone: for all of them or for none, and the same each time the same rows are opened.
 */
function byRecords(rows: readonly StoredRow[]): boolean {
  const own = rows.filter(({ origin }) => origin === "local");
  if (!recorded(own.map(({ record }) => record))) return false;
  let stayed = 0;
  return own.every(({ record, bytes }) => (stayed += stayedIn(record!, bytes)) <= MAX_STAYED);
}

/**
 * How a build applies a page's rows: a local one as one of this iPad's own transactions, so that the tracker knows the
 * moves it made, except an unacknowledged row that carries server state, which holds what other replicas wrote. The moves
 * of text come from the rows' records when they may decide (`byRecords`), and otherwise, for all of them, from comparing
 * text.
 */
function applying(doc: Y.Doc, tracker: MoveTracker, rows: readonly StoredRow[]): (row: StoredRow) => void {
  const told = byRecords(rows);
  return ({ bytes, origin, acknowledged, server, typed, record }) => {
    if (origin === "local" && !(server && !acknowledged)) tracker.replay(bytes, () => Y.applyUpdate(doc, bytes), typed, told ? record : undefined);
    else Y.applyUpdate(doc, bytes);
  };
}

/** What `update` deletes of the items `doc` holds. */
function deletedIn(doc: Y.Doc, update: Uint8Array): Y.Snapshot["ds"] {
  const { ds } = Y.decodeUpdate(update);
  for (const [client, ranges] of [...ds.clients]) {
    const end = Y.getState(doc.store, client);
    const held = ranges.filter(({ clock }) => clock < end).map(({ clock, len }) => ({ clock, len: Math.min(len, end - clock) }));
    if (held.length) ds.clients.set(client, held);
    else ds.clients.delete(client);
  }
  return ds;
}

/**
 * Builds a page's document from its body and stored rows, as the editing session and the sender's repair before a
 * send both do (the README, "Edits that move text"). The document keeps deleted content (`gc: false`): a move is a
 * deletion and an insertion, and what another replica typed into the deleted part is copied from there. What the server
 * holds comes first (the body, then the acknowledged rows in sequence order), then the rows it has not acknowledged.
 * Every local row is applied as one of this iPad's own transactions, so the tracker knows the moves it made
 * (`applying`). A fresh random client ID for every build: a rebuilt document never reuses the clocks of an earlier one.
 * Acknowledged rows that wait for text no copy holds are set aside (`setAside`).
 */
export function openTracked(body: Uint8Array | undefined, rows: readonly StoredRow[]): TrackedDocument {
  const doc = new Y.Doc({ gc: false });
  // Create the typed fragment before loading, as the model requires.
  doc.getXmlFragment(DOCUMENT_FIELD);
  const tracker = new MoveTracker(doc);
  const apply = applying(doc, tracker, rows);
  const opened: TrackedDocument = { doc, tracker, broken: false, aside: [] };
  try {
    if (body) Y.applyUpdate(doc, body);
    opened.body = Y.snapshot(doc);
    // What the server holds is held as it applies, as in a live session: an own acknowledged row from the moment of its
    // acknowledgment, so that a remote row after it sees its text as text other replicas could have had. A remote row
    // holds what it deletes too: own text the server took though its reply was lost, which a live read held by its
    // state vector, stays held after a rebuild.
    tracker.serverHolds(opened.body.sv, opened.body.ds);
    for (const row of rows) {
      if (!row.acknowledged) continue;
      tracker.acknowledged(row.bytes);
      apply(row);
    }
    opened.known = Y.snapshot(doc);
    tracker.serverHolds(opened.known.sv, opened.known.ds);
    for (const row of rows) if (!row.acknowledged) apply(row);
    opened.aside = setAside(doc, body, rows);
    // `known` was taken before the unsent rows: a set-aside row can delete text of theirs too, which the server had taken
    // without this iPad hearing of it. Known, so that the session sees half of a move there as well (`torn`).
    if (opened.aside.length) {
      const deleted = opened.aside.map(({ bytes }) => deletedIn(doc, bytes));
      opened.known = Y.createSnapshot(Y.mergeDeleteSets([opened.known.ds, ...deleted]), opened.known.sv);
    }
  } catch {
    opened.broken = true;
  }
  return opened;
}

/**
 * The page as a strict send's naming plan reads it (strict.ts, `planNames`): the body, then every stored row in sequence
 * order, the order in which this iPad wrote or stored them, this iPad's own rows applied as its own transactions as in
 * `openTracked`. Unlike there, a read stored after this iPad's rows comes after them, so the tracker sees the moves
 * those rows made on the document as it was when they were made: a read applied first can leave nothing to pair.
 */
export function openInOrder(body: Uint8Array | undefined, rows: readonly StoredRow[]): TrackedDocument {
  const doc = new Y.Doc({ gc: false });
  doc.getXmlFragment(DOCUMENT_FIELD);
  const tracker = new MoveTracker(doc);
  const opened: TrackedDocument = { doc, tracker, broken: false, aside: [] };
  try {
    if (body) Y.applyUpdate(doc, body);
    opened.body = Y.snapshot(doc);
    tracker.serverHolds(opened.body.sv, opened.body.ds);
    const apply = applying(doc, tracker, rows);
    for (const row of rows) {
      if (row.acknowledged) tracker.acknowledged(row.bytes);
      apply(row);
    }
  } catch {
    opened.broken = true;
  }
  return opened;
}

/** What the server holds after a snapshot reply: its state vector, and the full delete set every reply carries. */
export function serverSnapshot(update: Uint8Array, stateVector: Uint8Array): Y.Snapshot {
  return Y.createSnapshot(Y.decodeUpdate(update).ds, Y.decodeStateVector(stateVector));
}

/**
 * Whether an own row may hold a move or typing that needs a read before it leaves: it inserts a node (a split, a new
 * paragraph or text node), or it both deletes and inserts (a join, a replacement). A row that only types or only
 * deletes moves nothing. With `strict`, only a row that both deletes and inserts: before a strict send, the read is for
 * moves of text the server holds, and a row that inserts a node without deleting moves no text.
 */
export function mayMove(update: Uint8Array, strict = false): boolean {
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    if (!strict && structs.some((struct) => struct instanceof Y.Item && struct.content instanceof Y.ContentType)) return true;
    return structs.some((struct) => struct instanceof Y.Item) && ds.clients.size > 0;
  } catch {
    return true;
  }
}

/** Whether `outer` holds every item and every deletion of `inner`. */
export function covers(outer: Y.Snapshot, inner: Y.Snapshot): boolean {
  for (const [client, clock] of inner.sv) if ((outer.sv.get(client) ?? 0) < clock) return false;
  const deleted = Y.mergeDeleteSets([outer.ds]).clients;
  for (const [client, ranges] of Y.mergeDeleteSets([inner.ds]).clients) {
    const cover = deleted.get(client) ?? [];
    let index = 0;
    for (const { clock, len } of ranges) {
      let at = clock;
      while (index < cover.length && cover[index]!.clock + cover[index]!.len <= at) index++;
      for (let next = index; next < cover.length && cover[next]!.clock <= at && at < clock + len; next++) at = cover[next]!.clock + cover[next]!.len;
      if (at < clock + len) return false;
    }
  }
  return true;
}

/** Whether `update` holds an item or deletion that `doc` lacks. */
export function adds(doc: Y.Doc, update: Uint8Array): boolean {
  return !Y.snapshotContainsUpdate(Y.snapshot(doc), update);
}

/** Whether the document waits for an update it depends on: its items or deletions are not all applied. */
export const pending = (doc: Y.Doc) => !!doc.store.pendingStructs || !!doc.store.pendingDs;

/** Takes what waits for a missing update out of the document; what was applied stays. */
export function dropWaiting(doc: Y.Doc) {
  doc.store.pendingStructs = null;
  doc.store.pendingDs = null;
}
