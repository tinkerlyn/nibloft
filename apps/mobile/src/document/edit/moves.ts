import * as Y from "yjs";
import { DOCUMENT_FIELD, MoveTracker } from "../../reuse/document";
import type { ReadTransaction, Task } from "../../storage";
import { serverStateRows } from "./access";

/** A row of `document_updates` as a build applies it. `server` marks an editor row that carries server state. */
export type StoredRow = { bytes: Uint8Array; acknowledged: number; sequence: number; origin: string; server: boolean };

/** The page's stored rows in sequence order, each marked when it carries server state (`JournalEntry.server`). */
export function* readStoredRows(tx: ReadTransaction, pageId: string): Task<StoredRow[]> {
  const rows = yield* tx.all<Omit<StoredRow, "server"> & { operation_id: string }>(
    "SELECT bytes, acknowledged, sequence, origin, operation_id FROM document_updates WHERE page_id = ? ORDER BY sequence",
    [pageId],
  );
  const marked = yield* serverStateRows(tx, pageId);
  return rows.map(({ operation_id, ...row }) => ({ ...row, server: marked.has(operation_id) }));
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
function setAside(doc: Y.Doc, body: Uint8Array | undefined, rows: readonly StoredRow[]): StoredRow[] {
  if (!pending(doc)) return [];
  const applied = Y.snapshot(doc);
  const waits = (bytes: Uint8Array) => !Y.snapshotContainsUpdate(applied, bytes);
  if ((body && waits(body)) || rows.some((row) => !row.acknowledged && waits(row.bytes))) return [];
  dropWaiting(doc);
  return rows.filter(({ bytes }) => waits(bytes));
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

/** Whether `doc` holds all that `update` builds on and deletes, so that it applies whole. One that cannot be read does not. */
function applies(doc: Y.Doc, update: Uint8Array): boolean {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return false;
  }
  // Where each client's items end, with those of the row itself.
  const ends = new Map<number, number>();
  const end = (client: number) => ends.get(client) ?? Y.getState(doc.store, client);
  for (const { id, length } of decoded.structs) {
    if (id.clock > end(id.client)) return false;
    ends.set(id.client, Math.max(end(id.client), id.clock + length));
  }
  const holds = (id: unknown) => !(id instanceof Y.ID) || id.clock < end(id.client);
  return (
    decoded.structs.every((struct) =>
      struct instanceof Y.Item ? holds(struct.origin) && holds(struct.rightOrigin) && holds(struct.parent) : struct instanceof Y.GC,
    ) && [...decoded.ds.clients].every(([client, ranges]) => ranges.every(({ clock, len }) => clock + len <= end(client)))
  );
}

/** What the body and the acknowledged rows hold, without the rows the server has not acknowledged. */
function heldBy(body: Uint8Array | undefined, rows: readonly StoredRow[]): Y.Snapshot {
  const doc = new Y.Doc({ gc: false });
  try {
    if (body) Y.applyUpdate(doc, body);
    for (const { acknowledged, bytes } of rows) if (acknowledged) Y.applyUpdate(doc, bytes);
    return Y.snapshot(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Builds a page's document from its body and stored rows, as the editing session and the sender's repair before a
 * send both do (the README, "Edits that move text"). The document keeps deleted content (`gc: false`): a move is a
 * deletion and an insertion, and what another replica typed into the deleted part is copied from there. The body comes
 * first, then the rows in sequence order, which is the order the iPad wrote and stored them in: the tracker sees a read
 * delete a line that an unsent row had moved, as it did while the page was open, and not a row that moves a line deleted
 * already. An unsent row that builds on what a later row brings waits for that one, and the unsent rows after it wait too.
 * Every local row is applied as one of this iPad's own transactions, so the tracker infers the moves it made, except an
 * unacknowledged row that carries server state: that one holds what other replicas wrote. A fresh random client ID for
 * every build: a rebuilt document never reuses the clocks of an earlier one. Acknowledged rows that wait for text no
 * copy holds are set aside (`setAside`).
 */
export function openTracked(body: Uint8Array | undefined, rows: readonly StoredRow[]): TrackedDocument {
  const doc = new Y.Doc({ gc: false });
  // Create the typed fragment before loading, as the model requires.
  doc.getXmlFragment(DOCUMENT_FIELD);
  const tracker = new MoveTracker(doc);
  const apply = ({ bytes, origin, acknowledged, server }: StoredRow) => {
    if (origin === "local" && !(server && !acknowledged)) tracker.replay(bytes, () => Y.applyUpdate(doc, bytes));
    else Y.applyUpdate(doc, bytes);
  };
  const opened: TrackedDocument = { doc, tracker, broken: false, aside: [] };
  try {
    if (body) Y.applyUpdate(doc, body);
    opened.body = Y.snapshot(doc);
    // What the server holds is held as it applies, as in a live session: an own acknowledged row from the moment of its
    // acknowledgment, so that a remote row after it sees its text as text other replicas could have had. A remote row
    // holds what it deletes too: own text the server took though its reply was lost, which a live read held by its
    // state vector, stays held after a rebuild.
    tracker.serverHolds(opened.body.sv, opened.body.ds);
    const unsent = rows.filter(({ acknowledged }) => !acknowledged);
    let applied = 0;
    for (const row of rows) {
      if (!row.acknowledged) continue;
      for (; applied < unsent.length; applied++) {
        const earlier = unsent[applied]!;
        if (earlier.sequence > row.sequence || !applies(doc, earlier.bytes)) break;
        apply(earlier);
      }
      tracker.acknowledged(row.bytes);
      apply(row);
    }
    // A second document, only where an unsent row went before what the server holds.
    opened.known = applied ? heldBy(body, rows) : Y.snapshot(doc);
    tracker.serverHolds(opened.known.sv, opened.known.ds);
    for (const row of unsent.slice(applied)) apply(row);
    opened.aside = setAside(doc, body, rows);
    // `known` is without the unsent rows: a set-aside row can delete text of theirs too, which the server had taken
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
 * `openTracked`. A read stored after this iPad's rows comes after them, so the tracker infers the moves those rows made
 * on the document as it was when they were made: a read applied first can leave nothing to pair. Unlike there, no row
 * waits for a later one, and nothing is set aside or known.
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
    for (const { bytes, origin, acknowledged, server } of rows) {
      if (acknowledged) tracker.acknowledged(bytes);
      if (origin === "local" && !(server && !acknowledged)) tracker.replay(bytes, () => Y.applyUpdate(doc, bytes));
      else Y.applyUpdate(doc, bytes);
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
