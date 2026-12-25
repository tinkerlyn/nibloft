import { documentEditsHeld, recordPersonalDocumentOrigin, supportsDocumentHolds, visibleDocumentEdits } from "../../policy/document-access";
import { mergeUpdates, parseUpdateMeta } from "yjs";
import { ConnectionError } from "../../connection/errors";
import { DownloadFenced } from "../../downloads/store";
import {
  acknowledgeDocumentUpdate,
  appendDocumentUpdate,
  prependLocalDocumentUpdate,
  renumberLocalDocumentUpdate,
  replaceLocalDocumentUpdates,
  type ReadTransaction,
  type Replica,
  type Task,
  type WriteTransaction,
} from "../../storage";
import { retireDocumentSearch } from "../../storage/base/search";
import { betweenStatements, guardCommit, storageTransaction } from "../../storage/transaction";
import { recoveryLocked } from "../../sync/outbox";
import { deleteDraftText, orphanedDraftText, serverColumn, serverStateRows } from "./access";
import { decodeRecord, encodeRecord, joinRecords, type RecordedRow, type RowRecord } from "./record";

/** The server's limit for one decoded update. A merged row never grows past it. */
export const UPDATE_LIMIT = 128 * 1024;

/** A refusal that stops sending a page until its condition clears. */
export type Block = "gone" | "locked" | "forbidden" | "rejected" | "dependencies" | "too-large" | "clock";

/**
 * One local editor update, with the catalog session and restore generation the session edited under. `server` marks a
 * row that carries server state instead of the person's typing (migration 605): what the server lost, or the sender's
 * repair. Such a row belongs to its restore generation (`reconcileDocumentRows`). `record` says what `update` wrote, in
 * the lengths of `typed` (`record.ts`); a row is never written without one, only without a readable one.
 */
export type JournalEntry = { pageId: string; session: string; generation: string; update: Uint8Array; typed: string; record: RowRecord; server?: boolean };

/** An unacknowledged local row. Rows without a journal row are drafts written by `DocumentDrafts`. */
export type PendingRow = {
  sequence: number;
  operationId: string;
  bytes: Uint8Array;
  edit: boolean;
  session: string | null;
  generation: string | null;
  dispatched: boolean;
  typed: string;
  /** An editor row that carries server state (`JournalEntry.server`). */
  server: boolean;
};

type StoredEdit = {
  sequence: number;
  operation_id: string;
  bytes: Uint8Array;
  origin: string;
  acknowledged: number;
  edit: number;
  session: string | null;
  generation: string | null;
  dispatched: number | null;
  typed: string | null;
};

const ids = (operationIds: readonly string[]) => JSON.stringify(operationIds);

function row(record: StoredEdit): PendingRow {
  return {
    sequence: record.sequence,
    operationId: record.operation_id,
    bytes: record.bytes,
    edit: !!record.edit,
    session: record.session,
    generation: record.generation,
    dispatched: !!record.dispatched,
    typed: record.typed ?? "",
    server: false,
  };
}

function* insertEdit(tx: WriteTransaction, entry: JournalEntry & { operationId: string }): Task<void> {
  const marked = !!entry.server && (yield* serverColumn(tx));
  yield* tx.run(
    { table: "document_edits", key: entry.pageId },
    `INSERT INTO document_edits(operation_id, page_id, session, generation, typed${marked ? ", server" : ""}) VALUES (?, ?, ?, ?, ?${marked ? ", 1" : ""})`,
    [entry.operationId, entry.pageId, entry.session, entry.generation, entry.typed],
  );
}

const rowsQuery = `SELECT u.sequence, u.operation_id, u.bytes, u.origin, u.acknowledged, e.operation_id IS NOT NULL AS edit,
    e.session, e.generation, e.dispatched, e.typed
  FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
  WHERE u.page_id = ?`;

/** Every unacknowledged local row of a page in sequence order. */
export function* readPendingRows(tx: ReadTransaction, pageId: string): Task<PendingRow[]> {
  if (yield* documentEditsHeld(tx, pageId)) return [];
  const records = yield* tx.all<StoredEdit>(`${rowsQuery} AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`, [pageId]);
  const server = yield* serverStateRows(tx, pageId);
  return records.map((record) => ({ ...row(record), server: server.has(record.operation_id) }));
}

/**
 * The page's unacknowledged local rows in sequence order, each with its record: none for a draft row, a row of an
 * earlier build, one whose record was too long to store, and one whose record cannot be read. No rows under an access
 * hold, as `readPendingRows`.
 */
export function* readRecords(tx: ReadTransaction, pageId: string): Task<RecordedRow[]> {
  if (yield* documentEditsHeld(tx, pageId)) return [];
  const rows = yield* tx.all<{ operation_id: string; typed: string; written: Uint8Array | null }>(
    `SELECT u.operation_id, coalesce(e.typed, '') AS typed, u.written
     FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
     WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
    [pageId],
  );
  return rows.map(({ operation_id, typed, written }) => ({ operationId: operation_id, typed, record: decodeRecord(written, typed) }));
}

/** The stored form of a row's record; null for one too long to store. */
const stored = (record: RowRecord | undefined) => (record && encodeRecord(record)) ?? null;

/** Writes a local editor update and its record together with its journal row. */
export function* appendDocumentEdit(tx: WriteTransaction, entry: JournalEntry & { operationId: string }): Task<void> {
  if (yield* documentEditsHeld(tx, entry.pageId)) throw new ConnectionError("forbidden");
  yield* appendDocumentUpdate(tx, {
    pageId: entry.pageId,
    operationId: entry.operationId,
    bytes: entry.update,
    origin: "local",
    written: stored(entry.record),
  });
  yield* insertEdit(tx, entry);
}

/**
 * Puts a new editor row ahead of the page's pending rows so it is sent first. The only such row is the sender's repair
 * for `document_dependencies_missing`, server state the replica stored: it is marked as carrying server state.
 */
export function* prependDocumentEdit(tx: WriteTransaction, entry: JournalEntry & { operationId: string }): Task<void> {
  if (yield* documentEditsHeld(tx, entry.pageId)) throw new ConnectionError("forbidden");
  yield* prependLocalDocumentUpdate(tx, entry.pageId, { operationId: entry.operationId, bytes: entry.update, written: stored(entry.record) });
  yield* insertEdit(tx, { ...entry, server: true });
}

/** Must commit before the first request that carries these rows. */
export function* markDispatched(tx: WriteTransaction, pageId: string, operationIds: readonly string[]): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  if (!operationIds.length) return;
  yield* tx.run(
    { table: "document_edits", key: pageId },
    "UPDATE document_edits SET dispatched = 1 WHERE page_id = ? AND dispatched = 0 AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, ids(operationIds)],
  );
}

/** Marks rows acknowledged and removes their journal rows, and a draft row's typed text, in the same write. */
export function* acknowledgeDocumentEdits(tx: WriteTransaction, pageId: string, operationIds: readonly string[]): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  for (const id of operationIds) yield* acknowledgeDocumentUpdate(tx, pageId, id);
  yield* tx.run(
    { table: "document_edits", key: pageId },
    "DELETE FROM document_edits WHERE page_id = ? AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, ids(operationIds)],
  );
  yield* deleteDraftText(tx, pageId, operationIds);
}

/**
 * Gives a row a new ID; its bytes, record, sequence and dispatch state stay. A row that was ever dispatched may get one only
 * after the server refused that row in a way that proves it holds no receipt for it (see `DocumentSender`).
 */
export function* renumberDocumentEdit(tx: WriteTransaction, pageId: string, from: string, to: string): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  yield* renumberLocalDocumentUpdate(tx, pageId, from, to);
  yield* tx.run({ table: "document_edits", key: pageId }, "UPDATE document_edits SET operation_id = ? WHERE page_id = ? AND operation_id = ?", [
    to,
    pageId,
    from,
  ]);
}

/** Deletes every unacknowledged local row of a page, its journal rows, its draft rows' typed text, and their words from search. */
export function* discardDocumentEdits(tx: WriteTransaction, pageId: string): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  yield* storageTransaction(tx).runInternal(
    { table: "document_updates", key: pageId },
    "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0",
    [pageId],
  );
  yield* tx.run({ table: "document_edits", key: pageId }, "DELETE FROM document_edits WHERE page_id = ?", [pageId]);
  yield* deleteDraftText(tx, pageId);
  yield* retireDocumentSearch(tx, pageId);
}

/**
 * Rows whose journal row lost its update, when another feature deleted the page's local rows, and typed text whose
 * draft row is gone.
 */
export const orphanedEdits = `SELECT 1 FROM document_edits e WHERE NOT EXISTS (
  SELECT 1 FROM document_updates u WHERE u.page_id = e.page_id AND u.operation_id = e.operation_id AND u.origin = 'local' AND u.acknowledged = 0
) UNION ALL ${orphanedDraftText}`;

/** Deletes journal rows whose update is gone, together with the text typed into them, and orphaned draft text. */
export function* deleteOrphanedEdits(tx: WriteTransaction): Task<void> {
  const holds = yield* supportsDocumentHolds(tx);
  yield* tx.run(
    { table: "document_edits" },
    `DELETE FROM document_edits WHERE ${holds ? visibleDocumentEdits("document_edits.page_id") : "1"} AND NOT EXISTS (
      SELECT 1 FROM document_updates u WHERE u.page_id = document_edits.page_id AND u.operation_id = document_edits.operation_id
        AND u.origin = 'local' AND u.acknowledged = 0
    )`,
  );
  yield* tx.run(
    { table: "document_draft_edits" },
    `DELETE FROM document_draft_edits WHERE ${holds ? visibleDocumentEdits("document_draft_edits.page_id") : "1"} AND NOT EXISTS (
      SELECT 1 FROM document_updates u WHERE u.page_id = document_draft_edits.page_id AND u.operation_id = document_draft_edits.operation_id
        AND u.origin = 'local' AND u.acknowledged = 0
    ) AND NOT EXISTS (
      SELECT 1 FROM sync_detached_updates x WHERE x.page_id = document_draft_edits.page_id AND x.operation_id = document_draft_edits.operation_id
    )`,
  );
}

/** The Yjs clients whose items an update holds, sorted: one for a row of one editing build, none for deletions only. */
function clientsOf(bytes: Uint8Array): string {
  try {
    return [...parseUpdateMeta(bytes).from.keys()].sort((a, b) => a - b).join(",");
  } catch {
    // Not decodable: merged with nothing.
    return "?";
  }
}

/**
 * The key a run of mergeable rows shares, from each row's clients (`null`: the row is not mergeable): its clients when
 * it has items. A row of deletions only has none: between two rows of one client it is that build's, since builds
 * follow one another in sequence order; elsewhere it could be either neighbour's, and it merges with nothing.
 * `null`: merged with nothing.
 */
function buildKeys(clients: readonly (string | null)[]): (string | null)[] {
  const known = (value: string | null) => (value === null || value === "?" ? null : value);
  const before: (string | null)[] = [];
  let last: string | null = null;
  clients.forEach((value, index) => {
    if (value !== "") last = known(value);
    before[index] = last;
  });
  const keys: (string | null)[] = [];
  let next: string | null = null;
  for (let index = clients.length - 1; index >= 0; index--) {
    const value = clients[index]!;
    if (value !== "") {
      next = known(value);
      keys[index] = next;
    } else keys[index] = before[index] !== null && before[index] === next ? before[index]! : null;
  }
  return keys;
}

/**
 * Merges each run of adjacent undispatched editor rows after the last dispatched row into one row with a new ID,
 * kept at the run's first sequence, while the merged update stays within `limit`. The server has never seen these
 * rows. Draft rows, remote rows, rows of another session or generation, rows of another Yjs client and rows that
 * carry server state end a run: a row that carries server state is never merged, so it keeps its mark and holds
 * nothing the person typed. Each editing build (each time the pane opens, each relaunch) is a Yjs client of its own,
 * and a row of one build can be placed without the rows of another (`recoverUnplaceableRows`), so merged with them it
 * would share their fate: a later build's typing or deletion would become recovery text with an earlier build's
 * typing that nothing can place. A row with only deletions has no items, so no client: between two rows of one client
 * it is merged with them, elsewhere with nothing (`buildKeys`). The rows in `keep` are never merged and end a run too:
 * the sender names them as the last row of a round or of a fallback (`PageState.through`, `plainThrough` in send.ts),
 * and a new ID would leave it pointing at nothing. The merged row's record joins theirs (`joinRecords`); records decide
 * nothing about which rows merge.
 * Returns the number of merges.
 */
export function* mergeUndispatched(tx: WriteTransaction, pageId: string, newId: () => string, limit = UPDATE_LIMIT, keep: ReadonlySet<string> = new Set()): Task<number> {
  if (yield* documentEditsHeld(tx, pageId)) return 0;
  const server = yield* serverStateRows(tx, pageId);
  const records = (yield* tx.all<StoredEdit>(`${rowsQuery} ORDER BY u.sequence`, [pageId])).map((record) => ({
    ...row(record),
    server: server.has(record.operation_id),
    pending: record.origin === "local" && !record.acknowledged,
  }));
  let start = 0;
  records.forEach((record, index) => {
    if (record.pending && record.edit && record.dispatched) start = index + 1;
  });
  const tail = records.slice(start);
  const keys = buildKeys(
    tail.map((record) => (record.pending && record.edit && !record.dispatched && !record.server && !keep.has(record.operationId) ? clientsOf(record.bytes) : null)),
  );
  const runs: PendingRow[][] = [];
  let run: PendingRow[] = [];
  let runKey: string | null = null;
  tail.forEach((record, index) => {
    const key = keys[index]!;
    if (key !== null && run.length && run[0]!.session === record.session && run[0]!.generation === record.generation && key === runKey) run.push(record);
    else {
      if (run.length > 1) runs.push(run);
      run = key !== null ? [record] : [];
      runKey = key;
    }
  });
  if (run.length > 1) runs.push(run);
  const written = new Map(runs.length ? (yield* readRecords(tx, pageId)).map(({ operationId, record }) => [operationId, record]) : []);
  let merges = 0;
  for (const candidates of runs) {
    let chunk: PendingRow[] = [];
    let merged: Uint8Array | undefined;
    const finish = function* () {
      if (chunk.length > 1 && merged) {
        const record = joinRecords(chunk.map(({ operationId, typed }) => ({ typed, record: written.get(operationId) })));
        yield* replaceDocumentEdits(tx, pageId, chunk, newId(), merged, stored(record));
        merges++;
      }
    };
    for (const candidate of candidates) {
      const next = merged ? mergeUpdates([merged, candidate.bytes]) : candidate.bytes;
      if (!merged || next.length <= limit) {
        chunk.push(candidate);
        merged = next;
        continue;
      }
      yield* finish();
      chunk = [candidate];
      merged = candidate.bytes;
    }
    yield* finish();
  }
  return merges;
}

function* replaceDocumentEdits(
  tx: WriteTransaction,
  pageId: string,
  rows: PendingRow[],
  operationId: string,
  bytes: Uint8Array,
  written: Uint8Array | null,
): Task<void> {
  const operationIds = rows.map(({ operationId }) => operationId);
  yield* replaceLocalDocumentUpdates(tx, pageId, operationIds, { operationId, bytes, written });
  yield* tx.run(
    { table: "document_edits", key: pageId },
    "DELETE FROM document_edits WHERE page_id = ? AND operation_id IN (SELECT value FROM json_each(?))",
    [pageId, ids(operationIds)],
  );
  const { session, generation } = rows[0]!;
  yield* tx.run(
    { table: "document_edits", key: pageId },
    "INSERT INTO document_edits(operation_id, page_id, session, generation, typed) VALUES (?, ?, ?, ?, ?)",
    [operationId, pageId, session, generation, rows.map(({ typed }) => typed).join("")],
  );
}

export function* readHeadBlock(tx: ReadTransaction, pageId: string): Task<{ blocked: Block | null; blockedCatalog: string | null }> {
  const [head] = yield* tx.all<{ blocked: Block | null; blocked_catalog: string | null }>(
    "SELECT blocked, blocked_catalog FROM document_heads WHERE page_id = ?",
    [pageId],
  );
  return { blocked: head?.blocked ?? null, blockedCatalog: head?.blocked_catalog ?? null };
}

/** A head written only to hold a block has sequence 0 and no revision until the editor applies server state. */
export function* setHeadBlock(tx: WriteTransaction, pageId: string, generation: string, blocked: Block | null, catalog: string | null): Task<void> {
  const change = { table: "document_heads", key: pageId };
  if (!blocked) {
    yield* tx.run(change, "UPDATE document_heads SET blocked = NULL, blocked_catalog = NULL WHERE page_id = ?", [pageId]);
    return;
  }
  yield* tx.run(
    change,
    `INSERT INTO document_heads(page_id, generation, sequence, revision, blocked, blocked_catalog) VALUES (?, ?, '0', '', ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET blocked = excluded.blocked, blocked_catalog = excluded.blocked_catalog`,
    [pageId, generation, blocked, catalog],
  );
}

/**
 * Checked inside the write that would commit a row. False leaves the row out of that write and rejects it with
 * `forbidden`; the other rows of the write still commit. The editing session checks that the page is still one this
 * account may edit, so that no row is written after the write that ended access to it.
 */
export type JournalAdmit = (tx: ReadTransaction) => Task<boolean>;

/**
 * Writes a read's server state (its remote rows and head) in the write of its group (`queueRead`), and says what of the
 * group follows it: `true`, the rows after it; `false`, nothing more (the read left itself out, and the group's rows go
 * with it). Either way the group commits with the write, admitted.
 */
export type JournalRead = (tx: WriteTransaction) => Task<boolean>;

/**
 * One call's rows. `read`, when there is one, writes server state the editing session applied before it is stored (its
 * remote rows and head, or a newer body), ahead of `entries`, the rows that follow from it: all of them commit in one
 * write or none.
 */
type Waiter = {
  pageId: string;
  read?: JournalRead;
  /** A newer body's group (`JournalBody.after`): the last of its write, with `entries` stored. */
  after?: (tx: WriteTransaction) => Task<void>;
  /** A repair a build called for: the server state it was made against is stored, and no later read makes it again. */
  repair?: boolean;
  entries: (JournalEntry & { operationId: string })[];
  admit?: JournalAdmit;
  resolve: () => void;
  reject: (error: unknown) => void;
};

/** A newer body of a page an editing session has open, stored with everything that follows from it (`queueBody`). */
export type JournalBody = {
  /** Writes the body. False: it left itself out, and nothing of the group is written. */
  store: JournalRead;
  /**
   * Applies the body to the editing document and returns the rows that released. Called once, however often the write is
   * tried, when the body and every row released before are written, in the turn that finds none waiting: what is released
   * later is stored behind them.
   */
  apply: () => readonly JournalEntry[];
  /** Writes what those rows leave to do. */
  after: (tx: WriteTransaction) => Task<void>;
};

type BodyWaiter = JournalBody & Pick<Waiter, "pageId" | "admit" | "resolve" | "reject">;

/**
 * Queues the session's local updates. Each call issues its write in the same turn, so rows commit in call order.
 * Calls made while a write is in flight join the next write. A failed write rejects its entries and every entry
 * queued behind it, because later updates can depend on the lost ones; the session then rebuilds from the replica.
 * With a read's group (`queueRead`) or a repair among them, all of them are written once more first, under the same IDs
 * and in the same order: the typing behind it is not lost for a read that could not be stored (the README, "Storing a
 * read", step 5). Failed again, the rows of other pages are written without them. A newer body (`queueBody`) that fails
 * before the page has applied it takes nothing with it.
 */
export class DocumentJournal {
  private queued: Waiter[] = [];
  /** The rows of the write under way. */
  private committing: Waiter[] = [];
  /** Newer bodies no page has applied yet, one per write. */
  private bodies: BodyWaiter[] = [];
  private writing?: Promise<void>;

  constructor(
    private replica: Replica,
    private options: { newId: () => string; available?: () => boolean; written?: (pageIds: string[]) => void },
  ) {}

  /**
   * Resolves with the row's operation ID once it has committed; `admit` can refuse the row in that write. `repair`: the
   * row is a repair outside a read's group, and a failed write is tried once more for it too.
   */
  queue(entry: JournalEntry, admit?: JournalAdmit, repair = false): Promise<string> {
    const operationId = this.options.newId();
    return new Promise<string>((resolve, reject) => {
      this.queued.push({ pageId: entry.pageId, entries: [{ ...entry, operationId }], admit, repair, resolve: () => resolve(operationId), reject });
      this.writing ??= this.drain();
    });
  }

  /**
   * A read the editing session applied to its document before storing it (the README, "Storing a read"): `read` writes
   * its remote rows and head, and `entries`, the repair it called for, follow it as editor rows unless `read` leaves
   * them out. All commit in one write, in queue order with every other row, or none does; `admit` decides for all of
   * them. Resolves once committed.
   */
  queueRead(pageId: string, read: JournalRead, entries: readonly JournalEntry[], admit: JournalAdmit): Promise<void> {
    const rows = entries.map((entry) => ({ ...entry, operationId: this.options.newId() }));
    return new Promise<void>((resolve, reject) => {
      this.queued.push({ pageId, read, entries: rows, admit, resolve, reject });
      this.writing ??= this.drain();
    });
  }

  /**
   * A newer body of a page its editing session has open, in one write with the rows that follow from it (the README, "A
   * body stored under an open page"). Resolves once that write committed, the body stored or left out. Rejects with the
   * error of a write that failed before the body was applied, at once and for the body alone: the rows in that write are
   * written again without it. Applied, the group is written once more like a read's, behind a write of its own for the
   * rows released before it. The download queue's own refusal (`DownloadFenced`) also concerns the body alone.
   */
  queueBody(pageId: string, body: JournalBody, admit: JournalAdmit): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.bodies.push({ ...body, pageId, admit, resolve, reject });
      this.writing ??= this.drain();
    });
  }

  /** Whether rows of the page wait for their write, or for its commit. */
  pending(pageId: string): boolean {
    return [...this.committing, ...this.queued].some((waiter) => waiter.pageId === pageId && waiter.entries.length > 0);
  }

  /** Waits until every queued update has committed or failed, for example before the app moves to the background. */
  async settled(): Promise<void> {
    while (this.writing) await this.writing;
  }

  private async drain() {
    const available = this.options.available ?? (() => true);
    const { newId } = this.options;
    const replica = this.replica;
    // What was released since the write began (`queueBody`).
    const released = () => this.queued.splice(0);
    let again = false;
    let alone = false;
    while (this.queued.length || this.bodies.length) {
      // Tried again, the rows ahead of an applied body have a write of their own: they do not fail with it.
      const ahead: number = again ? this.queued.findIndex(({ after }) => after) : -1;
      const batch: Waiter[] = (this.committing = this.queued.splice(0, ahead > 0 ? ahead : this.queued.length));
      // Nor do the rows that wait already wait for a body's write: once, so that typing never keeps the body out.
      alone = !again && !alone && batch.length > 0;
      const body = again || alone ? undefined : this.bodies.shift();
      let applied = false;
      const refused = new Set<Waiter | BodyWaiter>();
      const written = new Set<Waiter>();
      try {
        await replica.write(function* (tx) {
          refused.clear();
          written.clear();
          if (!available() || (yield* recoveryLocked(tx))) throw new ConnectionError("cancelled");
          function* append(entries: Waiter["entries"]): Task<void> {
            for (const entry of entries) {
              yield* recordPersonalDocumentOrigin(tx, replica, entry.pageId, entry.session, entry.generation);
              yield* appendDocumentEdit(tx, entry);
            }
          }
          function* refuses({ pageId, admit }: Pick<Waiter, "pageId" | "admit">): Task<boolean> {
            return (yield* documentEditsHeld(tx, pageId)) || (!!admit && !(yield* admit(tx)));
          }
          function* put(waiter: Waiter): Task<void> {
            if (yield* refuses(waiter)) {
              refused.add(waiter);
              return;
            }
            if (waiter.read && !(yield* waiter.read(tx))) return;
            yield* append(waiter.entries);
            if (waiter.entries.length) written.add(waiter);
            if (waiter.after) yield* waiter.after(tx);
          }
          for (const waiter of batch) yield* put(waiter);
          if (body && (yield* refuses(body))) refused.add(body);
          else if (body && (yield* body.store(tx))) {
            for (let more = released(); more.length; more = released()) {
              batch.push(...more);
              for (const waiter of more) yield* put(waiter);
            }
            const { pageId, store, after, admit, resolve, reject } = body;
            const group: Waiter = { pageId, read: store, after, admit, resolve, reject, entries: [] };
            yield* betweenStatements(() => {
              group.entries = body.apply().map((entry) => ({ ...entry, operationId: newId() }));
              applied = true;
              batch.push(group);
            });
            yield* append(group.entries);
            if (group.entries.length) written.add(group);
            yield* after(tx);
          }
          guardCommit(tx, () => {
            if (!available()) throw new ConnectionError("cancelled");
          });
        });
      } catch (error) {
        const failed = [...batch, ...this.queued.splice(0)];
        // A `ConnectionError` is the account's: its slot closed, or recovery holds the replica.
        const account = error instanceof ConnectionError;
        const left = body && !applied ? body : error instanceof DownloadFenced ? batch.find(({ after }) => after) : undefined;
        left?.reject(error);
        if (left && !account) {
          this.queued = failed.filter((waiter) => waiter !== left);
          continue;
        }
        again = !again && !account && failed.some(({ read, repair }) => read || repair);
        if (again) this.queued = failed;
        else {
          // Failed again. Rows of other pages did not call for it and build on none of it: they have a write of their own.
          const pages = new Set(failed.filter(({ read, repair }) => read || repair).map(({ pageId }) => pageId));
          this.queued = account || !pages.size ? [] : failed.filter(({ pageId }) => !pages.has(pageId));
          for (const waiter of failed) if (waiter !== left && !this.queued.includes(waiter)) waiter.reject(error);
        }
        continue;
      }
      again = again && ahead > 0;
      for (const waiter of body && !applied ? [...batch, body] : batch) {
        if (refused.has(waiter)) waiter.reject(new ConnectionError("forbidden"));
        else waiter.resolve();
      }
      if (written.size) this.options.written?.([...new Set([...written].map(({ pageId }) => pageId))]);
    }
    this.committing = [];
    this.writing = undefined;
  }
}
