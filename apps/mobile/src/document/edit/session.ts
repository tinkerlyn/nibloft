import { documentDeadlineGuard, documentEditHolds, documentEditsHeld, fenceRefusedDocument } from "../../policy/document-access";
import * as Y from "yjs";
import { ConnectionError } from "../../connection/errors";
import type { EditingHold, FetchedBody } from "../../downloads/queue";
import { DownloadFenced, readableDocument, readableRows } from "../../downloads/store";
import { DOCUMENT_FIELD, DOCUMENT_REPAIR_ORIGIN, type DocumentEditTracking, type MoveTracker, type Written } from "../../reuse/document";
import { searchClosedPage } from "../../search/unsent";
import { appendDocumentUpdate, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import { guardCommit, storageTransaction } from "../../storage/transaction";
import { finishFilePurges, purgeHeldDocumentCaches, readCatalogState, readFrames } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import type { DocumentDrafts } from "../drafts";
import type { Delivery, EditBatch, InputEvent, Snapshot } from "../input/protocol";
import { storedBeyond, withoutHeldDeletions } from "./access";
import { holdsPlaceless, recoverPlaceless, storedServerState } from "./bodies";
import { createEditingContext, type EditingContext } from "./context";
import { DocumentController, type ControllerOptions } from "./controller";
import { setHeadBlock, UPDATE_LIMIT as ROW_LIMIT, type Block, type JournalAdmit, type JournalRead } from "./journal";
import { adds, covers, dropWaiting, openTracked, readStoredRows, serverSnapshot, type StoredRow } from "./moves";
import { emptyRecord, joinRecords, recordOf, TypedHere, type RowKind, type RowRecord } from "./record";
import { DocumentPoller, SessionRequests, SNAPSHOT_LIMIT, VECTOR_LIMIT, type PolledPage, type RemoteSnapshot, type RemoteWire } from "./remote";
import { RepairUnstored, type DependencyRepair, type DocumentSnapshot, type MoveRepair } from "./send";

/**
 * The editing session: one per account and page, shared by every pane that shows the page. It builds the editing
 * document from the downloaded body and the page's rows, journals what the editing context releases, merges server
 * changes and the downloads' newer bodies, and closes when access to the page ends. See "Document state on the iPad"
 * in the README, and its "As built" notes for the session.
 */

/** The origin of server state the session applies to the editing document. Nothing in it is journaled. */
export const SESSION_REMOTE_ORIGIN = Symbol("Nibloft Document server state");
/** A read before a send this recent, with no own move or risky typing since, is not repeated (`moveRepair`). */
const MOVE_READ_FRESH_MS = 10_000;

/** Why an open session refuses edits. A `Block` is the sender's refusal of the page's rows. */
export type ReadOnlyReason = "restored" | "failed" | "incomplete" | "too-large" | "not-writable" | Exclude<Block, "clock">;

/**
 * - `loading`: reading the page.
 * - `waiting`: the body has not downloaded yet; the session holds the page's download.
 * - `reconciling`: rows of another catalog session or restore generation wait for the sender.
 * - `open`: the editing document shows; edits are refused while `readOnly` is set.
 * - `unsupported`: a database row's body, or a page that is no Document. The session never edits these.
 * - `ended`: the account may not read the page in the catalog's session and generation, or the replica is closed.
 * - `closed`: the last pane closed.
 */
export type SessionState =
  | { readonly status: "loading" | "waiting" | "reconciling" | "unsupported" | "ended" | "closed" }
  | { readonly status: "open"; readonly readOnly: ReadOnlyReason | null };

type Target = { session: string; generation: string };

export type SessionOptions = {
  replica: Replica;
  drafts: Pick<DocumentDrafts, "journal" | "sender" | "requests" | "watchAccess" | "retain">;
  /** The download queue's hold (`DownloadQueue.holdForEditing`). */
  downloads: { holdForEditing(pageId: string, hold?: EditingHold): () => void };
  wire: RemoteWire;
  /** The account slot's check, as given to `DocumentDrafts`: false once the slot closes. */
  available: () => boolean;
  /** Online and in the foreground: the session probes only then. */
  active: () => boolean;
  /** A lowercase UUIDv7, for remote rows. */
  newId: () => string;
  tracking?: DocumentEditTracking;
  /** Controller options for a page, given the editing document as it is at each call (it can be replaced). */
  controller?: (doc: () => Y.Doc, pageId: string) => Pick<ControllerOptions, "describe" | "schedule">;
  /** Asks the catalog to refresh, after the server reports an unreadable page or a new restore generation. */
  refresh?: () => Promise<unknown>;
  timers?: { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  clock?: () => number;
};

/** One pane's view of a session. */
export type DocumentPane = {
  readonly session: DocumentSession;
  /** The view's events: edits, selection, resync. Edits while the session shows no document are refused. */
  receive(event: InputEvent): void;
  /** The display to mount the view with, or undefined while the session shows no document. */
  snapshot(): Snapshot | undefined;
  /** Opens the closed toggles around the first of these blocks that the page holds, before the view shows it. */
  reveal(refs: readonly string[]): void;
  close(): void;
};

const documentFrame = `frame->>'kind' <> 'database' AND coalesce(frame->>'pageType', 'document') = 'document'`;

/** Blocks that stand for refused rows only: with nothing left to send, a page that opens editable drops them. */
const ROW_BLOCKS = new Set<Block>(["gone", "locked", "forbidden"]);

const sequenceValue = (value: string | undefined) => (value && /^\d+$/.test(value) ? BigInt(value) : 0n);
const laterSequence = (a: string, b: string | undefined) => (b !== undefined && sequenceValue(b) > sequenceValue(a) ? b : a);
const sameTarget = (a: Target | undefined, b: Target) => !!a && a.session === b.session && a.generation === b.generation;
const pending = (doc: Y.Doc) => !!doc.store.pendingStructs || !!doc.store.pendingDs;

/**
 * Whether every item and deletion of `update` is in `server` or in one of `rows`: what the server lost that an unsent
 * local row already carries needs no second row. A row's Skip structs (a merge of rows with a clock gap) hold nothing.
 */
export function held(server: Y.Snapshot, rows: readonly Uint8Array[], update: Uint8Array): boolean {
  const items = new Map<number, [number, number][]>();
  const deletes = [server.ds];
  for (const row of rows) {
    const { structs, ds } = Y.decodeUpdate(row);
    for (const struct of structs) {
      if (struct instanceof Y.Skip) continue;
      const ranges = items.get(struct.id.client) ?? [];
      ranges.push([struct.id.clock, struct.id.clock + struct.length]);
      items.set(struct.id.client, ranges);
    }
    deletes.push(ds);
  }
  const { structs, ds } = Y.decodeUpdate(update);
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    let at = Math.max(clock, server.sv.get(client) ?? 0);
    for (const [from, to] of (items.get(client) ?? []).sort((a, b) => a[0] - b[0])) {
      if (from > at) break;
      at = Math.max(at, to);
    }
    if (at < clock + struct.length) return false;
  }
  return covers(Y.createSnapshot(Y.mergeDeleteSets(deletes), new Map()), Y.createSnapshot(ds, new Map()));
}

/** Every item and deletion of both snapshots. */
function union(a: Y.Snapshot, b: Y.Snapshot): Y.Snapshot {
  const sv = new Map(a.sv);
  for (const [client, clock] of b.sv) sv.set(client, Math.max(clock, sv.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([a.ds, b.ds]), sv);
}

/** Every item and deletion of a whole-state update. */
function stateOf(update: Uint8Array): Y.Snapshot {
  return serverSnapshot(update, Y.encodeStateVectorFromUpdate(update));
}

/** Every item and deletion of an update that a document holds whole, whatever clock its items start at. */
function contentOf(update: Uint8Array): Y.Snapshot {
  const { structs, ds } = Y.decodeUpdate(update);
  const sv = new Map<number, number>();
  for (const { id, length } of structs) sv.set(id.client, id.clock + length);
  return Y.createSnapshot(ds, sv);
}

/** Whether whole-state update `next` holds every item and deletion of `previous`; not decodable counts as not. */
function holds(next: Uint8Array, previous: Uint8Array): boolean {
  try {
    return covers(stateOf(next), stateOf(previous));
  } catch {
    return false;
  }
}

/**
 * Whether the page is still a Document this account may read: the condition for writing any row of it. Only the
 * page is checked: a row written in an earlier session or generation waits for the sender to reconcile it.
 */
function* pageOpen(tx: ReadTransaction, pageId: string): Task<boolean> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return false;
  const [page] = yield* tx.all<{ document: number }>(`SELECT ${documentFrame} AS document FROM sync_frames WHERE key = 'page:' || ?`, [pageId]);
  return !!page?.document;
}

/**
 * Whether the page's head still exists. The session writes it when it opens (`holdHead`), and every write that turns
 * the page's rows into recovery text or renumbers them deletes it in the same commit: access ending, also on
 * `409 unsupported_page_type` while the catalog still lists the page, and restore reconciliation. A build stands on
 * the rows it read, so it writes nothing once the head is gone, and the session rebuilds from the replica.
 */
function* headHeld(tx: ReadTransaction, pageId: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM document_heads WHERE page_id = ?", [pageId])).length > 0;
}

/** Writes the page's head if there is none, in the write that reads what the session opens from. */
function* holdHead(tx: WriteTransaction, pageId: string, generation: string): Task<void> {
  if (yield* headHeld(tx, pageId)) return;
  yield* tx.run({ table: "document_heads", key: pageId }, "INSERT INTO document_heads(page_id, generation, sequence, revision) VALUES (?, ?, '0', '')", [
    pageId,
    generation,
  ]);
}

/**
 * The catalog still shows `edited`'s session and generation, the page is a Document in it, the head the build opened
 * with still exists, and no editor row waits for reconciliation: the condition for storing server state. Remote rows
 * of a generation are never written while rows of an earlier one wait, because `reconcileDocumentRows` deletes every
 * acknowledged row of a page with such rows.
 */
function* current(tx: ReadTransaction, pageId: string, edited: Target): Task<boolean> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || catalog.session !== edited.session || catalog.watermark.incarnation !== edited.generation) return false;
  if (!(yield* pageOpen(tx, pageId)) || !(yield* headHeld(tx, pageId))) return false;
  const stale = yield* tx.all("SELECT 1 FROM document_edits WHERE page_id = ? AND (session <> ? OR generation <> ?) LIMIT 1", [
    pageId,
    edited.session,
    edited.generation,
  ]);
  return !stale.length;
}

type Found =
  | { kind: "ended" | "unsupported" }
  | { kind: "reconciling" | "waiting" }
  | {
      kind: "ready";
      target: Target;
      body?: { body: Uint8Array; version: string };
      updates: StoredRow[];
      sequence: string;
      draft: boolean;
      writable: boolean;
      blocked: Block | null;
      /** The highest sequence of an acknowledged local row. */
      acknowledged: number;
      /** No local row waits to be sent. */
      idle: boolean;
    };

function* blockOf(tx: ReadTransaction, pageId: string, draft: { blocked: number; refusal: string | null } | undefined): Task<Block | null> {
  if (draft) return draft.blocked ? ((draft.refusal ?? "forbidden") as Block) : null;
  const [head] = yield* tx.all<{ blocked: Block | null }>("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]);
  return head?.blocked ?? null;
}

/**
 * Everything the session opens from, in one snapshot: the body, the rows and the head are of one commit. `refused`:
 * the catalog in which the server refused the page as no Document (`DocumentSender.unsupportedIn`).
 */
function* readSession(tx: ReadTransaction, replica: Replica, pageId: string, refused?: string): Task<Found> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return { kind: "ended" };
  const deadline = yield* documentDeadlineGuard(tx, replica, pageId, catalog.session, false);
  if (!deadline()) return { kind: "ended" };
  const target = { session: catalog.session, generation: catalog.watermark.incarnation };
  const [page] = yield* tx.all<{ document: number; writable: number }>(
    `SELECT ${documentFrame} AS document, frame->>'role' IN ('full','editor') AND coalesce(frame->>'locked', 0) = 0 AS writable
     FROM sync_frames WHERE key = 'page:' || ?`,
    [pageId],
  );
  // A database row's body: its rows have no purge or recovery yet (the README, "Not yet supported").
  if (!page) return { kind: (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? LIMIT 1`, [pageId])).length ? "unsupported" : "ended" };
  if (!page.document) return { kind: "unsupported" };
  // The server refused the page as no Document while the catalog still lists it as one: until the catalog changes,
  // the session takes no edit that the server would refuse again.
  if (refused !== undefined && refused === JSON.stringify(catalog.watermark)) return { kind: "unsupported" };
  const stale = yield* tx.all("SELECT 1 FROM document_edits WHERE page_id = ? AND (session <> ? OR generation <> ?) LIMIT 1", [
    pageId,
    target.session,
    target.generation,
  ]);
  if (stale.length) return { kind: "reconciling" };
  const [draft] = yield* tx.all<{ session: string; generation: string; blocked: number; refusal: string | null }>(
    "SELECT session, generation, blocked, refusal FROM document_drafts WHERE page_id = ? AND retired = 0",
    [pageId],
  );
  // A draft of an earlier session or generation keeps the drafts' rules: the reader offers its text.
  if (draft && !sameTarget(draft, target)) return { kind: "ended" };
  const [body] = yield* tx.all<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${readableDocument}`, [pageId]);
  if (!body && !draft) return { kind: "waiting" };
  const updates = yield* readStoredRows(tx, pageId);
  const [head] = yield* tx.all<{ generation: string; sequence: string }>("SELECT generation, sequence FROM document_heads WHERE page_id = ?", [pageId]);
  return {
    kind: "ready",
    target,
    body,
    updates,
    sequence: laterSequence(head?.generation === target.generation ? head.sequence : "0", body?.version),
    draft: !!draft,
    writable: !!page.writable,
    blocked: yield* blockOf(tx, pageId, draft),
    acknowledged: Math.max(0, ...updates.filter(({ origin, acknowledged }) => origin === "local" && acknowledged).map(({ sequence }) => sequence)),
    idle: !updates.some(({ origin, acknowledged }) => origin === "local" && !acknowledged),
  };
}

function* readAuthority(tx: ReadTransaction, pageId: string): Task<{ writable: boolean; blocked: Block | null; head: boolean } | undefined> {
  const [page] = yield* tx.all<{ writable: number }>(
    `SELECT frame->>'role' IN ('full','editor') AND coalesce(frame->>'locked', 0) = 0 AS writable FROM sync_frames WHERE key = 'page:' || ?`,
    [pageId],
  );
  if (!page) return;
  const [draft] = yield* tx.all<{ blocked: number; refusal: string | null }>("SELECT blocked, refusal FROM document_drafts WHERE page_id = ? AND retired = 0", [
    pageId,
  ]);
  return { writable: !!page.writable, blocked: yield* blockOf(tx, pageId, draft), head: yield* headHeld(tx, pageId) };
}

/** Advances the page's head to a snapshot the editor applied; its block stays. */
function* advanceHead(tx: WriteTransaction, pageId: string, generation: string, snapshot: RemoteSnapshot): Task<void> {
  const [head] = yield* tx.all<{ generation: string; sequence: string }>("SELECT generation, sequence FROM document_heads WHERE page_id = ?", [pageId]);
  if (head?.generation === generation && sequenceValue(head.sequence) > sequenceValue(snapshot.sequence)) return;
  yield* tx.run(
    { table: "document_heads", key: pageId },
    `INSERT INTO document_heads(page_id, generation, sequence, revision) VALUES (?, ?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET generation = excluded.generation, sequence = excluded.sequence, revision = excluded.revision`,
    [pageId, generation, snapshot.sequence, snapshot.revision],
  );
}

/** The text the person entered in some members of a batch, as the journal keeps it for recovery. */
function typedText(batch: EditBatch, sequences: readonly number[]): string {
  const members = new Set(sequences);
  return batch.edits
    .filter(({ sequence }) => members.has(sequence))
    .map(({ edit }) => ("text" in edit ? edit.text : edit.type === "split" ? "\n" : ""))
    .join("");
}

/** What one attempt of a batch released, the text the person typed in it if the model accepted it, and its record. */
export type Member = { updates: Uint8Array[]; typed: string; record: RowRecord };

/**
 * The rows a batch's members become: consecutive members share a row while it stays within the journal's row limit,
 * and a member is never split, so a paste or an undo step is sent, or becomes recovery text, whole. Each member is
 * within the context's 96 KiB, so it fits a row of 128 KiB. A row's record joins its members' (`joinRecords`).
 */
export function rowsOf(members: readonly Member[]): { update: Uint8Array; typed: string; record: RowRecord }[] {
  const rows: { update: Uint8Array; typed: string; members: Member[] }[] = [];
  for (const member of members) {
    const { updates, typed } = member;
    if (!updates.length) continue;
    const update = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
    const last = rows.at(-1);
    const merged = last && Y.mergeUpdates([last.update, update]);
    if (last && merged!.length <= ROW_LIMIT) {
      last.update = merged!;
      last.typed += typed;
      last.members.push(member);
    } else rows.push({ update, typed, members: [member] });
  }
  return rows.map(({ update, typed, members }) => ({ update, typed, record: members.length === 1 ? members[0]!.record : joinRecords(members)! }));
}

class Pane implements DocumentPane {
  controller?: DocumentController;
  /** The toggles open in this pane, which stay so when the session builds its document again. None is as the page opens. */
  readonly openToggles = new Set<string>();
  open = true;

  constructor(
    readonly session: DocumentSession,
    private send: (delivery: Delivery) => void,
  ) {}

  deliver(delivery: Delivery) {
    if (this.open) this.send(delivery);
  }

  receive(event: InputEvent) {
    if (this.open) this.session.receive(this, event);
  }

  snapshot() {
    return this.controller?.snapshot();
  }

  reveal(refs: readonly string[]) {
    if (this.open) this.controller?.reveal(refs);
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.session.detach(this);
  }
}

/** One account's editing sessions, one per page, and the poller they share. */
export class DocumentSessions {
  private sessions = new Map<string, DocumentSession>();
  readonly requests: SessionRequests;
  readonly poller: DocumentPoller;
  private destroyed = false;

  constructor(readonly options: SessionOptions) {
    this.requests = new SessionRequests(options.drafts.requests, options.clock);
    this.poller = new DocumentPoller({
      wire: options.wire,
      requests: this.requests,
      active: () => options.active() && options.available(),
      refresh: options.refresh,
      timers: options.timers,
      clock: options.clock,
    });
  }

  /** A pane for the page: its session's, opening the session when it is the first. */
  open(pageId: string, send: (delivery: Delivery) => void): DocumentPane {
    if (this.destroyed) throw new ConnectionError("cancelled");
    let session = this.sessions.get(pageId);
    if (!session) {
      session = new DocumentSession(this, pageId);
      this.sessions.set(pageId, session);
    }
    return session.attach(send);
  }

  /** The page's open session, if any. */
  session(pageId: string): DocumentSession | undefined {
    return this.sessions.get(pageId);
  }

  /** The app returned to the foreground or the connection returned: probe at once. */
  resume() {
    this.poller.wake();
  }

  /** The app moves to the background: queued edits commit first. */
  async background() {
    await this.options.drafts.journal.settled();
  }

  /** Closes every session, as the account's slot closes. */
  destroy() {
    this.destroyed = true;
    for (const session of [...this.sessions.values()]) session.close();
    this.poller.destroy();
  }

  /** @internal */
  forget(session: DocumentSession) {
    if (this.sessions.get(session.pageId) === session) this.sessions.delete(session.pageId);
  }
}

export class DocumentSession {
  private panes = new Set<Pane>();
  private listeners = new Set<(state: SessionState) => void>();
  private value: SessionState = { status: "loading" };
  private context?: EditingContext;
  private releases: (() => void)[] = [];
  private edited?: Target;
  /** Counts builds and teardowns; work started for an earlier one is dropped. */
  private epoch = 0;
  /**
   * Set once a row of this build is refused or fails: every later row of it is refused, so none follows a gap.
   * `refused`: the admit check refused it (access ended or the head is gone), an expected event that rebuilds the
   * session; a failed write makes it read-only `failed` until `retry()`.
   */
  private chain = { broken: false, refused: false };
  private batch?: { event: EditBatch; members: Member[]; updates: Uint8Array[] };
  /** What this device wrote since the last record (`EditingContext.onWritten`): the next one tells it (`recorded`). */
  private writes: (Written | undefined)[] = [];
  /** What the person typed in this build, for the records of undo steps (`RowRecord.back`). */
  private here = new TypedHere();
  /**
   * What the server is known to hold: the body and the acknowledged rows the build opened with, and every snapshot
   * and newer body it applied since. The server's state only grows within a restore generation, so a snapshot that
   * lacks part of it shows that the server lost it (see `restoreLost`).
   */
  private known?: Y.Snapshot;
  /** Infers this iPad's moves on the editing document and repairs them against `known` (the README, "Edits that move text"). */
  private tracker?: MoveTracker;
  /** The last read before a send (`moveRepair`): the tracker's version then, and when, by the sender's clock. */
  private movesRead?: { version: number; at: number };
  /** The body the build opened with or the last newer body applied, as the replica stored it. */
  private body?: Uint8Array;
  /**
   * Bodies the replica replaced with one that lacks part of them: server state the iPad showed that the replica no
   * longer holds. `restoreLost` reads them with the replica for the rest of the build, as the server can get that
   * state back from another replica and lose it again. A body is kept only when the newer one lacks part of it.
   */
  private replaced: Uint8Array[] = [];
  /** How often server state was applied to the editing document: whether some came while the sender's read was under way. */
  private merges = 0;
  /** The acknowledged rows add to the body: the build's first pull fetches a snapshot at once to compare. */
  private verify = false;
  /** The highest sequence of an acknowledged local row seen, and the one the last completed pull started after. */
  private acknowledged = 0;
  private pulledAcknowledged = 0;
  private sequence = "0";
  private bodyVersion?: string;
  private draft = false;
  private writable = false;
  private blocked: Block | null = null;
  private incomplete = false;
  /** The build opened with a document that waits for something (`pending`), so without `known`. */
  private waited = false;
  /** Stored rows the build left out, as they build on text no copy holds (`setAside`). They stay in the replica. */
  private aside: StoredRow[] = [];
  /** The build set rows aside and has not applied a read of the server's state since: the page is incomplete until then. */
  private unread = false;
  /** Rows the server took since the last read left: what the next one is compared with holds them too (`fetch`). */
  private taken: Uint8Array[] = [];
  /**
   * With rows set aside, the stored copy deletes something the server has not deleted: possibly half of a move whose
   * other half waits in one of those rows. The page is incomplete until they have their place or the server deletes it.
   */
  private torn = false;
  private tooLarge = false;
  private failed = false;
  /** While a read is applied and repaired against (`storeServerState`): what the editing document releases, for its group. */
  private reading?: Member[];
  /**
   * The repairs that are not stored, one mark each: from the turn the editing document released it until its write
   * commits, and after a failed write until a later read is stored, whatever build follows. Meanwhile no row of the page
   * leaves the iPad (`record`, `recordRead`, `repairBeforeSend`).
   */
  private unstored = new Set<object>();
  /**
   * The pull of a build. A build never joins or applies the pull of an earlier one: its difference was taken against
   * that build's document. `waiting`: it waits for the request budget or a `Retry-After`, for time, not for work.
   */
  private pulling?: { epoch: number; done: Promise<void>; waiting: boolean };
  private loading?: Promise<void>;
  private reloadAgain = false;
  private stopWatch?: () => void;
  private releaseRetain?: () => Promise<void>;
  private readonly releaseHold: () => void;
  /**
   * The build has read the page: set in the write or snapshot that reads it, cleared when the build goes. Until then a
   * body the queue stores is stored with the rebuild (`followBody`), and the build reads it.
   */
  private hasRead = false;
  /** From the turn a newer body is applied to the editing document until its write is over (`storeBody`). */
  private storing?: Promise<void>;
  private readonly stopSubscription: () => void;
  private readonly polled: PolledPage;
  private closed = false;

  constructor(
    private readonly registry: DocumentSessions,
    readonly pageId: string,
  ) {
    const { replica, downloads } = registry.options;
    this.releaseHold = downloads.holdForEditing(pageId, { applies: () => this.appliesBodies(), store: this.storeBody });
    this.stopSubscription = replica.subscribe(({ changes }) => this.changed(changes));
    this.polled = {
      pageId,
      position: () =>
        this.value.status === "open" && this.edited && !this.tooLarge && !replica.restoredFromBackup && !this.holdsReads()
          ? { generation: this.edited.generation, sequence: this.sequence, epoch: this.epoch }
          : undefined,
      changed: () => this.pull(),
      // An acknowledged own send moved the server's sequence: a snapshot, not a change probe, is the next request.
      pending: () => this.verify || this.acknowledged > this.pulledAcknowledged,
      unavailable: () => this.fenceUnavailable(this.epoch, this.edited),
    };
    registry.poller.add(this.polled);
    // From now until close, the sender leaves the repair before a send to this session (`moveRepair`).
    registry.options.drafts.sender.setMoveRepair(pageId, this.repairBeforeSend, () => this.holdsRows());
    void this.reload();
  }

  /** Shows the page's labels again, after what they are read from changed (`DocumentController.refreshLabels`). */
  refreshLabels() {
    for (const pane of this.panes) pane.controller?.refreshLabels();
  }

  get state(): SessionState {
    return this.value;
  }

  /** Calls `listener` with every new state. Returns an unsubscribe function. */
  subscribe(listener: (state: SessionState) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Someone else changed the page, as its live room says: it is read soon, by the session's own read, unless it does not
   * `lack` the change (`DocumentPoller.ask`).
   */
  readSoon(lacks?: () => boolean) {
    if (!this.closed) this.registry.poller.ask(this.polled, lacks);
  }

  /** After a failed journal write: reopens from the replica and allows edits again. */
  retry() {
    if (this.closed) return;
    this.failed = false;
    void this.reload();
    if (this.unstored.size) this.registry.options.drafts.sender.resumePage(this.pageId);
  }

  /** Waits until the session has loaded, merged and journaled what it started; a pull that waits for time counts. */
  async settled() {
    for (;;) {
      const loading = this.loading;
      const pulling = this.pulling?.waiting ? undefined : this.pulling?.done;
      if (!loading && !pulling) break;
      await loading?.catch(() => undefined);
      await pulling?.catch(() => undefined);
    }
    await this.registry.options.drafts.journal.settled();
  }

  /** @internal */
  attach(send: (delivery: Delivery) => void): DocumentPane {
    const pane = new Pane(this, send);
    this.panes.add(pane);
    if (this.context) this.mount(pane);
    return pane;
  }

  /** @internal */
  detach(pane: Pane) {
    pane.controller?.destroy();
    pane.controller = undefined;
    this.panes.delete(pane);
    if (!this.panes.size) this.close();
  }

  /** @internal */
  receive(pane: Pane, event: InputEvent) {
    const controller = pane.controller;
    if (!controller) {
      if (event.type === "edits")
        pane.deliver({ type: "acks", acks: event.edits.map(({ sequence }) => ({ sequence, status: "refused", reason: "read-only" })) });
      return;
    }
    if (event.type !== "edits") return controller.receive(event);
    // Every update the batch releases is journaled in this turn, by member (see `rowsOf`).
    const batch = { event, members: [] as Member[], updates: [] as Uint8Array[] };
    this.batch = batch;
    try {
      controller.applyBatch(event);
    } finally {
      if (this.batch === batch) this.batch = undefined;
      if (batch.updates.length) batch.members.push({ updates: batch.updates, typed: "", record: this.recorded("") });
      this.record(batch.members);
    }
  }

  /** The controller finished one attempt of the batch: what was released since the last belongs to it. */
  private attempted(sequences: readonly number[], accepted: boolean, put?: string) {
    const batch = this.batch;
    if (!batch) return;
    // An attempt the model refused types nothing, even when it left a change behind (acknowledged as applied).
    const typed = accepted ? (put ?? typedText(batch.event, sequences)) : "";
    batch.members.push({ updates: batch.updates.splice(0), typed, record: this.recorded(typed) });
  }

  /** The record of what was written since the last one: one attempt's, or a repair's. */
  private recorded(typed: string, kind: RowKind = "edit"): RowRecord {
    // Without a context the build is gone, and the row with it (`record`).
    if (!this.context) return { ...emptyRecord(kind), complete: false };
    return recordOf(this.context.doc, this.writes.splice(0), typed, kind, this.here);
  }

  /** Ends the session: the last pane closed, or the account's slot closes. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.epoch++;
    this.teardown();
    this.stopSubscription();
    const { drafts } = this.registry.options;
    this.registry.poller.remove(this.polled);
    drafts.sender.setRepair(this.pageId, undefined);
    drafts.sender.setMoveRepair(this.pageId, undefined);
    // Its rows waited for a repair of this session: without one, the sender makes the repair itself, now.
    if (this.unstored.size) drafts.sender.resumePage(this.pageId);
    // The refresh of the body becomes due at once; a reader shows the rows on top of the body meanwhile.
    this.releaseHold();
    void this.releaseRetain?.().catch(() => undefined);
    this.releaseRetain = undefined;
    this.registry.forget(this);
    this.set({ status: "closed" });
    // A pane closing sends at once, after the edits it queued have committed.
    void drafts.journal
      .settled()
      .then(() => {
        searchClosedPage(this.registry.options.replica, this.pageId);
        return drafts.sender.flush();
      })
      .catch(() => undefined);
  }

  private set(state: SessionState) {
    const readOnly = (value: SessionState) => (value.status === "open" ? value.readOnly : undefined);
    if (this.value.status === state.status && readOnly(this.value) === readOnly(state)) return;
    this.value = state;
    for (const listener of [...this.listeners]) listener(state);
  }

  private reload(): Promise<void> {
    if (this.loading) {
      this.reloadAgain = true;
      return this.loading;
    }
    this.loading = (async () => {
      do {
        this.reloadAgain = false;
        await this.load();
      } while (this.reloadAgain && !this.closed);
    })().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async load() {
    const epoch = ++this.epoch;
    this.teardown();
    if (this.closed) return;
    const { replica, available, drafts } = this.registry.options;
    if (!available()) return this.set({ status: "ended" });
    const pageId = this.pageId;
    // Rows the previous build queued are written or refused first: the read includes every row it committed, and the
    // head written below can never admit one of them after the write that deleted the head.
    await drafts.journal.settled().catch(() => undefined);
    if (epoch !== this.epoch || this.closed) return;
    let found: Found;
    const reads = (found: Found) => {
      if (epoch === this.epoch && !this.closed) this.hasRead = found.kind === "ready";
    };
    try {
      // A replica restored from a backup is only read. Otherwise the head is written with the read (see `headHeld`).
      const refused = drafts.sender.unsupportedIn(pageId);
      found = replica.restoredFromBackup
        ? await replica.readSnapshot(function* (tx) {
            const found = yield* readSession(tx, replica, pageId, refused);
            reads(found);
            return found;
          })
        : await replica.write(function* (tx) {
            const found = yield* readSession(tx, replica, pageId, refused);
            reads(found);
            if (found.kind !== "ready") return found;
            yield* holdHead(tx, pageId, found.target.generation);
            // A block for rows that are no longer there blocks nothing: rows the sender turned into recovery text, or
            // a refusal that arrived after access ended. A page that opens editable with nothing to send drops it.
            if (!found.draft && found.blocked && ROW_BLOCKS.has(found.blocked) && found.writable && found.idle) {
              yield* setHeadBlock(tx, pageId, found.target.generation, null, null);
              return { ...found, blocked: null };
            }
            return found;
          });
    } catch {
      found = { kind: "ended" };
    }
    if (epoch !== this.epoch || this.closed) return;
    this.hasRead = found.kind === "ready";
    if (found.kind !== "ready") {
      this.set({ status: found.kind });
      // The sender reconciles rows of an earlier session or generation before it sends anything of the page.
      if (found.kind === "reconciling") void drafts.sender.flush().catch(() => undefined);
      return;
    }
    this.build(found, epoch);
  }

  private build(found: Extract<Found, { kind: "ready" }>, epoch: number) {
    const { tracking, drafts } = this.registry.options;
    // What the server holds (the body and the acknowledged rows) first, then the rows it has not acknowledged.
    const { doc, tracker, body, known, broken, aside } = openTracked(found.body?.body, found.updates);
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    this.edited = found.target;
    this.draft = found.draft;
    this.writable = found.writable;
    this.blocked = found.blocked;
    this.aside = aside;
    this.unread = aside.length > 0;
    this.torn = false;
    this.incomplete = broken || pending(doc) || this.unread;
    this.tooLarge = !!found.body && found.body.body.length > SNAPSHOT_LIMIT;
    this.bodyVersion = found.body?.version;
    this.sequence = found.sequence;
    this.chain = { broken: false, refused: false };
    this.known = this.incomplete && !this.unread ? undefined : known;
    this.waited = !this.known && !broken;
    this.body = found.body?.body;
    this.replaced = [];
    this.verify = this.unread || (!!known && !!body && !this.incomplete && !Y.equalSnapshots(body, known));
    this.acknowledged = this.pulledAcknowledged = found.acknowledged;
    const context = createEditingContext(fragment, { tracking, trailingParagraph: true });
    this.context = context;
    this.tracker = tracker;
    this.writes = [];
    this.here = new TypedHere();
    this.releases.push(
      context.onWritten((written) => this.writes.push(written)),
      context.onUpdate((update, origin) => this.released(update, origin)),
      // The context leaves the replaced document to the session; its listeners may still be running.
      context.onReplace((previous) => queueMicrotask(() => previous.destroy())),
      // A rebuilt editing document holds the same items: the tracker follows it.
      context.onReplace(() => tracker.attach(context.doc)),
      () => {
        const last = context.doc;
        context.destroy();
        last.destroy();
      },
      () => tracker.destroy(),
    );
    this.stopWatch = drafts.watchAccess(this.pageId, found.target, () => this.rebuild(epoch));
    if (found.draft) this.releaseRetain ??= drafts.retain(this.pageId);
    drafts.sender.setRepair(this.pageId, this.repair);
    // A rebuild after a read that stored server state but not the repair it called for.
    this.repairMoves(epoch, found.target);
    // Typing whose place is gone: a body stored while no session held the page, or a race with one (the README, "A
    // body stored under unsent rows").
    if (!found.draft && !broken && holdsPlaceless(doc, found.updates)) void this.recoverPlaceless(found.target).catch(() => undefined);
    for (const pane of this.panes) this.mount(pane);
    this.publish();
    if (this.incomplete && !this.tooLarge) void this.pull(true);
    void this.dropCovered(found.target).catch(() => undefined);
    this.registry.poller.wake();
  }

  /** Closes and destroys the editing document; queued rows still commit or are refused by their own checks. */
  private teardown() {
    this.hasRead = false;
    this.stopWatch?.();
    this.stopWatch = undefined;
    for (const pane of this.panes) {
      pane.controller?.destroy();
      pane.controller = undefined;
    }
    for (const release of this.releases.splice(0).reverse()) release();
    this.context = undefined;
    this.tracker = undefined;
    this.edited = undefined;
    this.batch = undefined;
    this.known = undefined;
    this.body = undefined;
    this.replaced = [];
    this.aside = [];
    this.taken = [];
    this.verify = false;
  }

  private mount(pane: Pane) {
    const context = this.context!;
    const controller = new DocumentController(context, {
      ...this.registry.options.controller?.(() => context.doc, this.pageId),
      send: (delivery) => pane.deliver(delivery),
      readOnly: this.readOnlyReason() !== null,
      openToggles: pane.openToggles,
      attempted: (sequences, accepted, typed) => this.attempted(sequences, accepted, typed),
    });
    pane.controller = controller;
    pane.deliver({ type: "snapshot", snapshot: controller.snapshot() });
    controller.publishState();
  }

  /**
   * A build that does not repair (read-only for a reason other than `incomplete`) while an own move of text the server
   * holds is not known to be on the server: it neither applies nor stores a read, and is not polled. A read is stored
   * only with the repair it calls for, and a rebuild never settles (the README, "Storing a read"): the read waits for a
   * build that repairs, after Retry, Discard or the block's end. The same while a repair is not stored (`unstored`): a
   * read this build stored would end that wait without the repair.
   */
  private holdsReads(): boolean {
    const reason = this.readOnlyReason();
    if (reason === null || reason === "incomplete" || !this.tracker || !this.known) return false;
    return this.unstored.size > 0 || this.tracker.heldMoveUnsettled(this.known);
  }

  private readOnlyReason(): ReadOnlyReason | null {
    if (this.registry.options.replica.restoredFromBackup) return "restored";
    if (this.failed) return "failed";
    // A sender block shows before `incomplete`: rows the server refused can be what leaves the document incomplete,
    // and only the block's Retry or Discard ends it.
    if (this.blocked && this.blocked !== "clock") return this.blocked;
    if (this.incomplete) return "incomplete";
    if (this.tooLarge) return "too-large";
    if (!this.writable) return "not-writable";
    return null;
  }

  private publish() {
    if (!this.context) return;
    const readOnly = this.readOnlyReason();
    for (const pane of this.panes) if (pane.controller) pane.controller.readOnly = readOnly !== null;
    this.set({ status: "open", readOnly });
  }

  private released(update: Uint8Array, origin: unknown) {
    // Server state is journaled by the code that applied it (`storeServerState`), or stored before it was applied.
    if (origin === SESSION_REMOTE_ORIGIN) return;
    const repair = origin === DOCUMENT_REPAIR_ORIGIN;
    if (this.batch && !this.reading) this.batch.updates.push(update);
    else {
      const member: Member = { updates: [update], typed: "", record: this.recorded("", repair ? "repair" : "edit") };
      if (this.reading) this.reading.push(member);
      else this.record([member], false, repair);
    }
  }

  /**
   * Queues released updates in the journal in this turn, so that rows commit in release order (see `rowsOf`). The
   * display does not wait for the commit. The write that would commit a row admits it only while the page is a
   * Document in the catalog and its head exists (`headHeld`). A row refused or failed stops the build: the chain
   * refuses every later row, the controllers refuse edits at once, and the session rebuilds from the replica, so no
   * committed row follows a lost one. `repair`: a repair the body or the build called for (`unstored`).
   */
  private record(members: readonly Member[], server = false, repair = false) {
    const edited = this.edited;
    const rows = rowsOf(members);
    if (!rows.length || !edited) return;
    const mark = {};
    if (repair) this.unstored.add(mark);
    const chain = this.chain;
    const epoch = this.epoch;
    if (chain.broken) return this.stop(chain, epoch);
    const pageId = this.pageId;
    const admit = this.admits(chain);
    const { journal } = this.registry.options.drafts;
    for (const { update, typed, record } of rows) {
      journal.queue({ pageId, session: edited.session, generation: edited.generation, update, typed, record, server }, admit, repair).then(
        () => void this.unstored.delete(mark),
        () => {
          chain.broken = true;
          this.stop(chain, epoch);
        },
      );
    }
  }

  /** Admits a row or a group of the chain while the page is a Document this account may read and the build's head exists. */
  private admits(chain: { broken: boolean; refused: boolean }): JournalAdmit {
    const pageId = this.pageId;
    return function* (tx) {
      if (chain.broken) return false;
      if ((yield* pageOpen(tx, pageId)) && (yield* headHeld(tx, pageId))) return true;
      chain.broken = chain.refused = true;
      return false;
    };
  }

  /** A row of the chain was refused or failed: rebuild, or for a failed write become read-only `failed`. */
  private stop(chain: { refused: boolean }, epoch: number) {
    if (chain.refused) this.rebuild(epoch);
    else this.fail(epoch);
  }

  private fail(epoch: number) {
    if (epoch !== this.epoch || this.closed) return;
    this.failed = true;
    this.publish();
    void this.reload();
  }

  /** Access ended, or the rows the build stands on changed under it. */
  private rebuild(epoch: number) {
    if (epoch !== this.epoch || this.closed) return;
    // Close and destroy at once; the reload decides what follows: ended, reconciling, waiting or a new document.
    this.epoch++;
    this.teardown();
    this.set({ status: "loading" });
    void this.reload();
  }

  private changed(changes: readonly { table: string; key?: string }[]) {
    if (this.closed) return;
    if (changes.some(({ table, key }) => table === documentEditHolds && (key === undefined || key === this.pageId))) {
      this.epoch++;
      this.teardown();
      this.set({ status: "ended" });
      void this.reload();
      return;
    }
    let body = false;
    let authority = false;
    let rows = false;
    for (const { table, key } of changes) {
      const mine = key === undefined || key === this.pageId;
      if (table === "download_pages") body ||= mine || key === "unavailable";
      else if (table === "document_heads" || table === "document_drafts") authority ||= mine;
      else if (table === "sync_frames" || table === "sync_catalog" || table === "sync_recovery") authority = true;
      else if (table === "document_updates" || table === "document_edits") rows ||= mine;
    }
    switch (this.value.status) {
      case "waiting":
        if (body || authority) void this.reload();
        return;
      case "reconciling":
        if (rows || body || authority) void this.reload();
        return;
      case "ended":
      case "unsupported":
        if (authority) void this.reload();
        return;
      case "open":
        if (body) void this.refreshBody(rows).catch(() => undefined);
        if (authority) void this.refreshAuthority().catch(() => undefined);
        if (rows) void this.readAcknowledged().catch(() => undefined);
        return;
    }
  }

  /**
   * Notes the sender's acknowledgments of the page's rows: each moved the server's sequence (see `pending`), and from
   * now on the server holds their text, as a rebuild would know (`MoveTracker.acknowledged`).
   */
  private async readAcknowledged() {
    const epoch = this.epoch;
    const since = this.acknowledged;
    const rows = await this.registry.options.replica.read<{ sequence: number; bytes: Uint8Array }>(
      "SELECT sequence, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 1 AND sequence > ? ORDER BY sequence",
      [this.pageId, since],
    );
    if (epoch !== this.epoch || !rows.length) return;
    for (const { bytes } of rows) {
      try {
        this.tracker?.acknowledged(bytes);
      } catch {
        // Not decodable: the next read's state vector holds it.
      }
      this.taken.push(bytes);
    }
    this.acknowledged = Math.max(this.acknowledged, rows[rows.length - 1]!.sequence);
  }

  private async refreshAuthority() {
    const epoch = this.epoch;
    const pageId = this.pageId;
    const found = await this.registry.options.replica.readSnapshot((tx) => readAuthority(tx, pageId));
    if (epoch !== this.epoch) return;
    // The catalog no longer lists the page, a database row its database's projection still shows: the reload decides.
    if (!found) return this.rebuild(epoch);
    // The rows this build stands on became recovery text or were renumbered (see `headHeld`): rebuild from the replica.
    if (!found.head && !this.registry.options.replica.restoredFromBackup) return this.rebuild(epoch);
    this.writable = found.writable;
    this.blocked = found.blocked;
    this.publish();
  }

  /**
   * Fetches what the server holds beyond the editing document, applies it with the session's remote origin, and
   * journals it as a remote row with the head and the repair it calls for (`storeServerState`). A row typed meanwhile
   * cannot depend on it; a row typed after it is journaled after it.
   */
  private pull(full = false): Promise<void> {
    if (this.pulling?.epoch === this.epoch) return this.pulling.done;
    const pulling = { epoch: this.epoch, done: Promise.resolve(), waiting: false };
    this.pulling = pulling;
    pulling.done = this.fetch(full, pulling).finally(() => {
      if (this.pulling === pulling) this.pulling = undefined;
    });
    return pulling.done;
  }

  private async fetch(full: boolean, pulling: { waiting: boolean }) {
    const { replica, wire, available, refresh } = this.registry.options;
    const { poller, requests } = this.registry;
    const epoch = this.epoch;
    const edited = this.edited;
    const context = this.context;
    if (!edited || !context || this.tooLarge || replica.restoredFromBackup) return;
    const built = () => !this.closed && epoch === this.epoch && sameTarget(this.edited, edited);
    const check = () => {
      if (!built() || !available()) throw new ConnectionError("cancelled");
    };
    let snapshot: RemoteSnapshot;
    let whole: boolean;
    let acknowledged: number;
    try {
      pulling.waiting = true;
      try {
        await poller.acquire();
      } finally {
        pulling.waiting = false;
      }
      check();
      // The state vector of the document as the request leaves, not as it started to wait.
      const vector = Y.encodeStateVector(this.context!.doc);
      whole = full || vector.length > VECTOR_LIMIT;
      acknowledged = this.acknowledged;
      // A server that lacks a row it took before this request leaves has lost it, as it can lose what it served.
      for (const bytes of this.taken.splice(0)) {
        try {
          if (this.known) this.known = union(this.known, contentOf(bytes));
        } catch {
          // Not decodable: not compared.
        }
      }
      snapshot = await wire.snapshot(this.pageId, edited.generation, whole ? undefined : vector, requests.beforeSend(check));
    } catch (error) {
      if (poller.throttled(error) || !(error instanceof ConnectionError)) return;
      if (error.details.serverCode === "document_too_large" && epoch === this.epoch) {
        this.tooLarge = true;
        this.publish();
      } else if (error.details.serverCode === "mobile_generation_changed" || [403, 404].includes(error.details.status ?? 0)) {
        if ([403, 404].includes(error.details.status ?? 0)) await this.fenceUnavailable(epoch, edited);
        await refresh?.().catch(() => undefined);
      }
      return;
    }
    const aside = this.aside.length;
    await this.storeServerState(epoch, edited, snapshot, whole, () => {
      // A row set aside that this read gave its place back is compared with the server's state by the next one.
      // So is a deletion that only a newer body than this reply brought: the server can hold it by now.
      this.verify = this.aside.length < aside || (this.torn && sequenceValue(snapshot.sequence) < sequenceValue(this.sequence));
      this.unread = false;
      this.pulledAcknowledged = Math.max(this.pulledAcknowledged, acknowledged);
    });
  }

  private async fenceUnavailable(epoch: number, edited: Target | undefined) {
    if (!edited) return;
    const { replica, available } = this.registry.options;
    const pageId = this.pageId;
    const active = () => epoch === this.epoch && !this.closed && available();
    const held = await replica.write(function* (tx) {
      if (!active() || !(yield* current(tx, pageId, edited))) return false;
      if (!(yield* fenceRefusedDocument(tx, pageId, yield* readFrames(tx), edited.generation))) return false;
      guardCommit(tx, () => { if (!active()) throw new ConnectionError("cancelled"); });
      yield* purgeHeldDocumentCaches(tx, [pageId], Date.now());
      return true;
    }).catch(() => false);
    if (held) await finishFilePurges(replica);
  }

  /**
   * Applies what a snapshot reply holds beyond the editing document with the session's remote origin (calling
   * `applied`), notes it as server state and repairs this iPad's moves against it; then stores the reply as a remote row,
   * with the head when the reply names its sequence, and the repair's rows, as one group of the journal: one write, in
   * the order they were applied (the README, "Storing a read"). `since`: it is the sender's read, which left after that
   * many merges. Returns whether it was applied and stored.
   */
  private async storeServerState(
    epoch: number,
    edited: Target,
    snapshot: DocumentSnapshot | RemoteSnapshot,
    whole: boolean,
    applied?: () => void,
    since?: number,
  ) {
    const { newId } = this.registry.options;
    const built = () => !this.closed && epoch === this.epoch && sameTarget(this.edited, edited);
    // A body on its way to the replica is server state too, which this read is compared with there (`regained`).
    while (this.storing) await this.storing;
    const target = this.context;
    if (!built() || !target || this.holdsReads()) return false;
    // A full state is stored as what the editing document lacks of it, not whole (the delete set stays whole).
    const update = whole ? Y.diffUpdate(snapshot.update, Y.encodeStateVector(target.doc)) : snapshot.update;
    let server: Y.Snapshot | undefined;
    try {
      server = serverSnapshot(update, snapshot.stateVector);
    } catch {
      // Not decodable: stored and applied all the same, and nothing is compared.
    }
    const lost = !!server && !!this.known && !covers(server, this.known);
    const store = adds(target.doc, update);
    // What the server holds again of the replaced bodies goes first, in the same write: the pull's row can delete
    // items of it, and a row that deletes items the stored copy lacks would wait at its place, so the reader, which
    // layers rows on the body in order, would show the deleted text. One write, so a kill keeps both rows or neither.
    const regained = !lost && server && this.replaced.length ? await this.regained(server) : undefined;
    if (!built()) return false;
    const pageId = this.pageId;
    const operationId = newId();
    const regainedId = newId();
    const head = "sequence" in snapshot ? snapshot : undefined;
    // Applied first, in this turn: what the editing document releases meanwhile (the repair) is stored after the read,
    // in the same write, so a kill keeps the read with its repair or neither, and typing queues behind both.
    const repair: Member[] = [];
    this.reading = repair;
    try {
      if (server) this.tracker?.serverHolds(server.sv);
      const newest = since === this.merges;
      this.apply(epoch, edited, update, head?.sequence);
      // Sent alone, a deletion that is half of a move would take the text from everyone, and an edit made while the page
      // hides that text could too. So nothing the server lost is sent, and the page takes no edits, in this same turn.
      this.torn = this.aside.length > 0 && !(server && this.known && covers(server, Y.createSnapshot(this.known.ds, new Map())));
      applied?.();
      this.updateIncomplete();
      // What the server lost becomes a local row that the sender owns from now on: it is not compared again.
      if (server && this.known) this.known = lost && !this.torn ? server : union(this.known, server);
      // A reply that shows that the server lost something says nothing of who deleted what: what a session sends back
      // (`restoreLost`) brings this iPad's own deletions to a server that lacks the join that made them. While a move may
      // be torn the page sends nothing back and every reply looks so, and the repair deletes no copy (`settle: false`).
      // Not while the server's own state waits for text this page has not got either (`document_dependencies_missing`): it
      // can hold the deletion of a move and not the insertion, and this iPad's copy of the text is then the only one that
      // shows. Nor when the page took other server state while the read was under way: it can be the newer one, and a
      // browser's words deleted or moved since would come back from this one.
      const read = newest && server && Y.snapshotContainsUpdate(server, update) ? server : undefined;
      this.repairMoves(epoch, edited, read, lost && !this.torn ? undefined : server);
    } finally {
      this.reading = undefined;
    }
    // As this read left the page: a later read can change it while the group is written.
    const torn = this.torn;
    const stored = await this.recordRead(edited, repair, function* (tx) {
      if (regained) yield* appendDocumentUpdate(tx, { pageId, operationId: regainedId, bytes: regained, origin: "remote" });
      if (store) yield* appendDocumentUpdate(tx, { pageId, operationId, bytes: update, origin: "remote" });
      if (head) yield* advanceHead(tx, pageId, edited.generation, head);
    });
    if (!stored) return false;
    // Ended or rebuilt while the group was written: the next build reads the stored read and compares again.
    if (!built()) return false;
    // A build that opened waiting for something knows nothing of the server (`known`), so it compares and repairs nothing.
    // The replica holds what was missing now: the page is built again from it.
    if (this.waited && !this.incomplete) {
      this.rebuild(epoch);
      return true;
    }
    if (lost && server && !torn) await this.restoreLost(epoch, edited, server, snapshot.stateVector);
    return true;
  }

  /**
   * Typing whose place is gone in the build (`holdsPlaceless`) becomes recovery text with a naming row, in one write
   * (`recoverPlaceless`), against what the replica stored of the server's state. The editing document shows none of
   * that typing, so it stays as it is.
   */
  private async recoverPlaceless(edited: Target) {
    const { replica, available, newId } = this.registry.options;
    const pageId = this.pageId;
    await replica.write(function* (tx) {
      if (!available() || !(yield* current(tx, pageId, edited))) return;
      const deadline = yield* documentDeadlineGuard(tx, replica, pageId, edited.session);
      guardCommit(tx, () => {
        if (!available() || !deadline()) throw new ConnectionError("cancelled");
      });
      const server = yield* storedServerState(tx, pageId, edited);
      if (server) yield* recoverPlaceless(tx, replica, pageId, server, newId);
    });
  }

  /**
   * Journals a read the editing document holds already (`storeServerState`) with the rows it released meanwhile, as one
   * group. The group is admitted as any row of typing is (`record`): while the page is a Document this account may read
   * and the build's head exists. Refused, it breaks the chain as any row does, and the session rebuilds from the
   * replica. The read itself is stored only while `edited`'s session and generation are still the catalog's (`current`),
   * as on `main`. When the catalog moved on as the group was written (signed in again, or the server restored), the
   * session rebuilds, and the typing queued behind the group is kept for the reconciliation, as on `main`. A repair is
   * stored only together with the read it was made against: stored alone, a further change to the same text, or the
   * server losing what the read brought, finds it without its source. So after a sign-in, within the same restore
   * generation and while no editor row of another generation waits, a read that released a repair is stored with it,
   * and one that released none is left out, as on `main`. The other generation's row is a precaution no case tried tells
   * apart. After a restore the read, and so its repair, is another server's: both are left out. The journal tries a
   * failed write once more, with the typing behind it. Failed again, it rejects every row queued behind it too: when
   * typing was among them, the session is `failed` as for any failed write of typing (`stop`); otherwise only the read
   * and its repair were lost, which the next read brings again, and the rebuilt session stays editable, as one whose read
   * failed on `main` does. A repair lost that way keeps the page's rows from leaving until a read is stored (`unstored`):
   * the server would apply the move it belongs to, and the next read could no longer make it. Resolves with whether the
   * read was stored.
   */
  private recordRead(edited: Target, repair: readonly Member[], read: (tx: WriteTransaction) => Task<void>): Promise<boolean> {
    const chain = this.chain;
    const epoch = this.epoch;
    // Stored, this read ends the wait for its own repair and for every repair lost before it.
    if (repair.length) this.unstored.add({});
    const marks = [...this.unstored];
    if (chain.broken) {
      this.stop(chain, epoch);
      return Promise.resolve(false);
    }
    const pageId = this.pageId;
    const admit = this.admits(chain);
    let stored = false;
    const store: JournalRead = function* (tx) {
      stored = yield* current(tx, pageId, edited);
      if (!stored) {
        // Signed in again: a repair stays only together with the read it was made against, or a further change to the
        // same text finds it without its source. After a restore the read, and so its repair, is another server's.
        if (!entries.length || (yield* readCatalogState(tx))?.watermark.incarnation !== edited.generation) return false;
        const [other] = yield* tx.all("SELECT 1 FROM document_edits WHERE page_id = ? AND generation <> ? LIMIT 1", [pageId, edited.generation]);
        if (other) return false;
      }
      yield* read(tx);
      return true;
    };
    const target = { pageId, session: edited.session, generation: edited.generation };
    const entries = repair.flatMap(({ updates, typed, record }) => updates.map((update) => ({ ...target, update, typed, record })));
    const { journal } = this.registry.options.drafts;
    return journal.queueRead(pageId, store, entries, admit).then(
      () => {
        if (!stored) this.rebuild(epoch);
        else {
          for (const mark of marks) this.unstored.delete(mark);
          // Beside its own, a mark of a write that failed before: the page's rows waited for this read.
          if (marks.length > (repair.length ? 1 : 0)) this.registry.options.drafts.sender.resumePage(pageId);
        }
        return stored;
      },
      () => {
        chain.broken = true;
        if (chain.refused) this.rebuild(epoch);
        // The rows rejected with it have heard by the time the journal is idle again.
        else void journal.settled().then(() => !this.failed && this.rebuild(epoch));
        return false;
      },
    );
  }

  /**
   * What the bodies the replica replaced (`replaced`) hold beyond the replica's copy, when the server holds all of it:
   * another replica sent it back after the server lost it. A pull never stores it, because it asks for what the editing
   * document lacks, and the editing document still shows it, and a remote row stored since can build on it, leaving the
   * replica's copy incomplete. The pull, or the read before a send, stores it as a remote row ahead of its own
   * (`storeServerState`), so that the replica holds the server state the iPad shows, as after any pull. Only when the
   * server's snapshot holds all of it: what the server still lacks is `restoreLost`'s, and once that row is
   * acknowledged, a later pull stores the rest.
   */
  private async regained(server: Y.Snapshot): Promise<Uint8Array | undefined> {
    const pageId = this.pageId;
    const replaced = this.replaced;
    const stored = await this.registry.options.replica.readSnapshot(function* (tx) {
      const [body] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
      const rows = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence", [
        pageId,
      ]);
      return { body: body?.body, rows };
    });
    const doc = new Y.Doc();
    const shown = new Y.Doc();
    try {
      if (stored.body) Y.applyUpdate(doc, stored.body);
      for (const { bytes } of stored.rows) Y.applyUpdate(doc, bytes);
      for (const update of replaced) Y.applyUpdate(shown, update);
      const missing = Y.encodeStateAsUpdate(shown, Y.encodeStateVector(doc));
      return adds(doc, missing) && Y.snapshotContainsUpdate(server, missing) ? missing : undefined;
    } catch {
      return undefined;
    } finally {
      doc.destroy();
      shown.destroy();
    }
  }

  /**
   * Repairs this iPad's moves against what the server is known to hold, in one transaction the journal records like
   * any other change (`released`): what another replica saved into a part this iPad moved is copied after the moved
   * text, own typing a browser moved away follows the browser's copy, and an own copy of text the server deleted
   * meanwhile goes. A read-only build repairs nothing, and an incomplete one only for a read of the sender's (`read`): what
   * leaves next is planned on the repair. Without it, typing a browser moved would become recovery text and show on the
   * page too after the page's own read, and a row with a move would leave without `strict` at the first refusal. It repairs
   * against that read alone: while a move may be torn, `known` holds a deletion the server lacks, and what a browser wrote
   * into text this iPad moved would count as deleted with it, and not be copied, though the server still shows it. A page
   * that opened incomplete has no `known` until a read finds it whole and it is built again (`waited`).
   * `moment` is the read that calls for the repair, or the newer body, when it holds all the iPad knows of the server.
   * Without it, as at a build, no own copy goes: `known` can hold deletions of this iPad's own rows that the server
   * took without the iPad hearing back.
   */
  private repairMoves(epoch: number, edited: Target, read?: Y.Snapshot, moment?: Y.Snapshot) {
    const { tracker, known, context } = this;
    const readOnly = this.readOnlyReason();
    // `incomplete` hides that the page is view-only as well: nothing written there would leave.
    const server = readOnly === null ? (known ?? read) : readOnly === "incomplete" && this.writable ? read : undefined;
    if (!tracker || !server || !context || this.closed || epoch !== this.epoch || !sameTarget(this.edited, edited)) return;
    try {
      // An own copy goes only on a page that would notice the server losing the other one, and send it back
      // (`restoreLost`): deleted here before that, the text would be gone from every device.
      tracker.repair(server, moment ?? null, { settle: !!known && !this.torn && !pending(context.doc) });
    } catch {
      // Nothing is lost by a repair that did not run: the next read or build tries again.
    }
  }

  /**
   * For the sender, before the page's rows leave (`MoveRepair`). While an own move or own typing into a text node a
   * browser may merge away is not known to be on the server, and was not read for just before (`MOVE_READ_FRESH_MS`,
   * with nothing new since), the server's state is read, stored, applied and repaired against, and the repair's row
   * commits before the sender plans its request. Before a strict request (`strict`), only an own move of text the server
   * holds calls for the read: strict mode refuses what the other reads were for (the README, "Edits that move text").
   * After a strict refusal (`full`), the server's full state is read whatever the moves, and returned once stored and
   * applied to the editing document; when it is not, nothing is returned, and the sender's round writes nothing. While a
   * newer body waits (`behind`), the read is made whatever the page holds, and typing whose place it finds gone becomes
   * recovery text.
   */
  private moveRepair: MoveRepair = async (_pageId, read, options = {}) => {
    await this.loading?.catch(() => undefined);
    const { tracker, known, edited } = this;
    const epoch = this.epoch;
    // After a failed write of a read's group the page reads again, whatever this build knows of its moves.
    const again = !!options.full || this.unstored.size > 0;
    if (!tracker || !edited || this.closed || this.value.status !== "open") return;
    // A page that is incomplete takes the read after a refusal: typed before that, and refused, its text becomes recovery
    // text as on any other page.
    const readOnly = this.readOnlyReason();
    if (readOnly !== null && !(again && readOnly === "incomplete")) return;
    const sender = this.registry.options.drafts.sender;
    if (!again) {
      if (!options.behind && !(options.strict ? tracker.heldMoveUnsettled(known) : tracker.unsettled(known))) return;
      const last = this.movesRead;
      if (last && last.version === tracker.version && sender.mono() - last.at < MOVE_READ_FRESH_MS) return;
    }
    // Only what the server holds beyond the editing document: the reply is stored as what the document lacks of it.
    const vector = this.context && Y.encodeStateVector(this.context.doc);
    const merges = this.merges;
    const snapshot = await read(edited.generation, !options.full && vector && vector.length <= VECTOR_LIMIT ? vector : undefined);
    if (!(await this.storeServerState(epoch, edited, snapshot, true, undefined, merges))) return undefined;
    // A reply older than the page's own can leave half of a move: the next pull reads again, not only the next acknowledged send.
    if (this.torn) this.verify = true;
    // Not repaired against (`storeServerState`). After a strict refusal the sender writes nothing then, and its next round
    // reads again. Before a send the rows leave all the same, not repaired, and only a send after one that failed reads again.
    if (this.merges !== merges + 1 && (this.incomplete || !this.known)) return undefined;
    this.movesRead = { version: tracker.version, at: sender.mono() };
    await this.registry.options.drafts.journal.settled();
    // The body this read stands in for would have kept typing whose place is gone (`storeBody`).
    if (options.behind) {
      await this.recoverPlaceless(edited).catch((error: unknown) => {
        throw error instanceof ConnectionError ? error : new RepairUnstored(error);
      });
    }
    return snapshot;
  };

  /**
   * Whether a repair that is not stored keeps the page's rows on the iPad (`unstored`). Without a body, as after a
   * restore until the new one is downloaded, the page has nothing to make a repair from: its rows go as before.
   */
  private holdsRows(): boolean {
    return this.unstored.size > 0 && this.value.status !== "waiting";
  }

  /**
   * `moveRepair`, for the sender: with a repair that is not stored (`unstored`), it waits for the write, or reads again
   * after a write that failed. While the repair is still not stored, it rejects and the page's rows stay (`RepairUnstored`):
   * the read or its write failed, or the page takes no read, as after a failed write of typing until Retry. It rejects
   * as well when the page closed or was built again while the server's answer was on its way: what that answer called for
   * was not made, and the next attempt, by the new build or without a session, makes it. The same when the answer completed
   * a page that opened waiting (`waited`): that page is built again and repairs first. After a strict refusal (`full`) the
   * round writes nothing when the answer was not taken, and the rows go strict again, which the server refuses as before.
   */
  private repairBeforeSend: MoveRepair = async (pageId, read, options) => {
    if (this.unstored.size) await this.registry.options.drafts.journal.settled();
    let answered: number | undefined;
    let failure: unknown;
    const asked: typeof read = async (...request) => {
      const epoch = this.epoch;
      const snapshot = await read(...request);
      answered = epoch;
      return snapshot;
    };
    const snapshot = await this.moveRepair(pageId, asked, options).catch((error: unknown) => {
      failure = error;
    });
    // A page the sender stopped (`locked`, `forbidden`, `gone`) sends nothing and reads nothing: only the sender can end
    // the block, once the catalog allows the page again, and it holds the rows itself until this session has read.
    const stopped = !!this.blocked && this.blocked !== "clock" && failure === undefined;
    if ((this.holdsRows() && !stopped) || (!options?.full && answered !== undefined && answered !== this.epoch)) throw new RepairUnstored(failure);
    if (failure !== undefined) throw failure;
    return snapshot;
  };

  /**
   * The server lost state this iPad showed: browser typing it served from the room and never saved, for example. What
   * the replica stored as server state (the body, the remote rows and the acknowledged rows) beyond that snapshot is
   * journaled as a local row with no typed text, so the sender sends it exactly once, like any other replica would.
   * Nothing is journaled while an unsent local row already carries it: a rebuild (a pane reopened, a relaunch) finds
   * the same loss again before that row is sent. When access ends before it is sent, it is dropped: the person typed
   * none of it. Bodies the replica replaced during this build (`replaced`) count as stored server state too.
   */
  private async restoreLost(epoch: number, edited: Target, server: Y.Snapshot, stateVector: Uint8Array) {
    const pageId = this.pageId;
    const stored = await this.registry.options.replica.readSnapshot(function* (tx) {
      const [body] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
      const rows = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence", [
        pageId,
      ]);
      const unsent = yield* tx.all<{ bytes: Uint8Array }>(
        "SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
        [pageId],
      );
      return { body: body?.body, rows, unsent: unsent.map(({ bytes }) => bytes) };
    });
    const doc = new Y.Doc();
    let missing: Uint8Array | undefined;
    try {
      for (const update of this.replaced) Y.applyUpdate(doc, update);
      if (stored.body) Y.applyUpdate(doc, stored.body);
      for (const { bytes } of stored.rows) Y.applyUpdate(doc, bytes);
      // Rows set aside wait here too, and take nothing from what the server lost besides them.
      if (this.aside.length) dropWaiting(doc);
      if (!pending(doc)) missing = Y.encodeStateAsUpdate(doc, stateVector);
      // The server holds every deletion of the stored copy now, or nothing would be sent (`torn`). It can lose one before
      // this row leaves, and the row would then send it without the insertion that waits.
      if (missing && this.aside.length) missing = withoutHeldDeletions(missing, server.sv);
      if (missing && held(server, stored.unsent, missing)) missing = undefined;
    } catch {
      missing = undefined;
    } finally {
      doc.destroy();
    }
    if (!missing) return;
    // Larger than a row: not yet supported (the README, "Not yet supported").
    if (missing.length > ROW_LIMIT || epoch !== this.epoch || this.closed || !sameTarget(this.edited, edited)) return;
    // Marked as server state: it belongs to this restore generation (`reconcileDocumentRows`).
    this.record([{ updates: [missing], typed: "", record: emptyRecord("server") }], true);
  }

  /** Applies stored server state to the editing document, if it is still the one of that build. */
  private apply(epoch: number, edited: Target, update: Uint8Array, sequence: string | undefined) {
    const context = this.context;
    if (this.closed || epoch !== this.epoch || !context || !sameTarget(this.edited, edited)) return;
    this.merges++;
    try {
      Y.applyUpdate(context.doc, update, SESSION_REMOTE_ORIGIN);
    } catch {
      // Stored already: the next build reads it again.
    }
    this.sequence = laterSequence(this.sequence, sequence);
    this.placeAside(context.doc);
    this.updateIncomplete();
  }

  /**
   * Tries the rows set aside again once server state was applied: one that now has everything it builds on shows, and is
   * compared with the server's by the next read, which finds whether the server lacks it (`restoreLost`). What the rows
   * add counts as server state the iPad holds, also what a row that still waits adds: its deletions apply as soon as
   * their text is there, so until the next read says otherwise they are half of a move (`torn`).
   */
  private placeAside(doc: Y.Doc) {
    if (!this.aside.length || pending(doc)) return;
    const waiting: StoredRow[] = [];
    let deletes = false;
    const note = ({ origin, deleteSet, beforeState, afterState }: Y.Transaction) => {
      if (origin !== SESSION_REMOTE_ORIGIN) return;
      deletes ||= deleteSet.clients.size > 0;
      const added = new Map([...afterState].filter(([client, clock]) => clock > (beforeState.get(client) ?? 0)));
      if (this.known) this.known = union(this.known, Y.createSnapshot(deleteSet, added));
    };
    doc.on("afterTransaction", note);
    for (const row of this.aside) {
      try {
        Y.applyUpdate(doc, row.bytes, SESSION_REMOTE_ORIGIN);
      } catch {
        // Not decodable: the next build says so.
      }
      if (!pending(doc)) continue;
      dropWaiting(doc);
      waiting.push(row);
    }
    doc.off("afterTransaction", note);
    if (waiting.length < this.aside.length) this.verify = true;
    this.torn = waiting.length > 0 && (this.torn || deletes);
    this.aside = waiting;
  }

  private updateIncomplete() {
    const incomplete = this.unread || this.torn || (!!this.context && pending(this.context.doc));
    if (incomplete === this.incomplete) return;
    this.incomplete = incomplete;
    this.publish();
  }

  /**
   * Whether a newer body is stored through this session (`storeBody`): it has read the page, and its build repairs, or
   * is about to show. Otherwise, as on a page that takes no edits, the queue stores the body with what it calls for
   * (`followBody`), once the rows the session queued are stored, and the session builds from that. The queue asks again
   * as long as this holds and `storeBody` did not apply the body: a build that failed says no.
   */
  private appliesBodies(): boolean {
    if (this.closed) return false;
    if (this.hasRead && (this.context ? this.repairsBodies() : !!this.loading)) return true;
    return this.registry.options.drafts.journal.pending(this.pageId);
  }

  private repairsBodies(): boolean {
    const reason = this.readOnlyReason();
    return !!this.context && (reason === null || reason === "incomplete" || reason === "too-large");
  }

  /**
   * For the download queue (`EditingHold.store`): stores a newer body in one write with everything it calls for, all of it
   * or none (the README, "A body stored under an open page"). In the journal's write, behind every row released before:
   * the queue's part (`write`), which can refuse the body; then the body is applied to the editing document as
   * another replica's change, in one turn with the repair it calls for; then the repair's rows, and recovery text for
   * typing the body leaves without a place. Until that turn the page knows nothing of the body, so a write that fails or is
   * refused before it leaves the page as it is. A write that fails after it is tried once more; failed again, the page is
   * built again from the replica, which holds the body before, with the page's rows waiting for the repair as after a
   * read that could not be stored (`recordRead`).
   */
  private storeBody = async (body: FetchedBody, write: (tx: WriteTransaction) => Task<boolean>): Promise<boolean | undefined> => {
    while (this.loading || this.storing) await (this.loading ?? this.storing)?.catch(() => undefined);
    const { chain, edited, epoch, pageId } = this;
    const { drafts, newId, replica } = this.registry.options;
    if (!edited || !this.repairsBodies()) {
      await drafts.journal.settled();
      return undefined;
    }
    const built = () => !this.closed && epoch === this.epoch && sameTarget(this.edited, edited);
    const repairs = () => built() && this.repairsBodies();
    const mark = {};
    let live = true;
    let stored = false;
    let applied = false;
    let previous: { body: Uint8Array } | undefined;
    let over = () => {};
    try {
      await drafts.journal.queueBody(
        pageId,
        {
          store: function* (tx) {
            stored = false;
            live = yield* current(tx, pageId, edited);
            if (!live) return false;
            [previous] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
            return (stored = yield* write(tx));
          },
          apply: () => {
            if (!repairs()) throw new DownloadFenced();
            applied = true;
            const storing = (this.storing = new Promise<void>((resolve) => (over = resolve)));
            void storing.then(() => this.storing === storing && (this.storing = undefined));
            const repair: Member[] = [];
            this.reading = repair;
            try {
              if (body.version !== this.bodyVersion) this.applyBody(epoch, edited, body);
            } finally {
              this.reading = undefined;
            }
            if (repair.length) this.unstored.add(mark);
            const target = { pageId, session: edited.session, generation: edited.generation };
            return repair.flatMap(({ updates, typed, record }) => updates.map((update) => ({ ...target, update, typed, record })));
          },
          after: function* (tx) {
            yield* recoverPlaceless(tx, replica, pageId, body.bytes, newId, undefined, previous?.body);
          },
        },
        this.admits(chain),
      );
    } catch (error) {
      // Refused with the page's rows, or the build went or stopped repairing before it was applied: the queue asks again.
      if (chain.broken) return void this.stop(chain, epoch);
      if (!applied && !repairs()) return undefined;
      if (applied) {
        if (!(error instanceof DownloadFenced)) chain.broken = true;
        // The rows rejected with it have heard by the time the journal is idle again. A read waits until then too.
        const ended = over;
        over = () => {};
        void drafts.journal.settled().then(() => {
          if (!this.failed) this.rebuild(epoch);
          ended();
        });
      }
      throw error instanceof ConnectionError ? new DownloadFenced() : error;
    } finally {
      over();
    }
    // Left out: signed in again, or, tried again, refused by the queue after the page had applied it.
    if (!live || (applied && !stored)) this.rebuild(epoch);
    if (!live) return undefined;
    if (!stored) return false;
    this.unstored.delete(mark);
    // What a row still waits for is not in this body: a repair of an earlier try, say. Only a read ends that, and the
    // poll finds nothing newer than the body, so it is told to read.
    if (this.incomplete) this.verify = true;
    // Rows the newer body does not cover are newer than it, or the server lost them: the next pull compares.
    void this.dropCovered(edited)
      .then((left) => left && built() && (this.verify = true))
      .catch(() => undefined);
    return true;
  };

  /**
   * The queue stored a newer body itself, with what it calls for, as this build does not repair (`appliesBodies`). With
   * `rows` of that write the page is built again from both; otherwise the body called for nothing: apply what the editing
   * document lacks, then drop the rows it covers.
   */
  private async refreshBody(rows: boolean) {
    const { edited, epoch, bodyVersion } = this;
    if (!edited || !this.context || this.storing) return;
    const pageId = this.pageId;
    const found = await this.registry.options.replica.readSnapshot(function* (tx) {
      if (!(yield* current(tx, pageId, edited))) return;
      const [body] = yield* tx.all<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${readableDocument}`, [pageId]);
      return body;
    });
    // A body applied since (`storeBody`) is newer than the one read.
    if (!found || epoch !== this.epoch || !this.context || !sameTarget(this.edited, edited) || this.bodyVersion !== bodyVersion) return;
    if (found.version === bodyVersion) return;
    if (rows) return this.rebuild(epoch);
    this.applyBody(epoch, edited, { bytes: found.body, version: found.version });
    if ((await this.dropCovered(edited)) && epoch === this.epoch) this.verify = true;
  }

  /** Applies a newer body to the editing document as another replica's change, and repairs this iPad's moves against it. */
  private applyBody(epoch: number, edited: Target, { bytes, version }: FetchedBody) {
    this.bodyVersion = version;
    // The replica no longer holds the body it replaced. When the newer body lacks part of it, it stays in memory for
    // the build, and the next poll fetches a snapshot to compare: the server lost that part, or the newer body is
    // older than a pull.
    const previous = this.body;
    this.body = bytes;
    if (previous && this.known && !holds(bytes, previous)) {
      this.replaced.push(previous);
      this.verify = true;
    }
    try {
      this.tracker?.serverHolds(Y.decodeStateVector(Y.encodeStateVectorFromUpdate(bytes)));
    } catch {
      // Not decodable: what another replica moved is matched without own units.
    }
    this.apply(epoch, edited, Y.diffUpdate(bytes, Y.encodeStateVector(this.context!.doc)), version);
    // The body is server state of this generation: if the server loses part of it later, the next pull finds that.
    if (this.known) {
      let moment: Y.Snapshot | undefined;
      try {
        const state = stateOf(bytes);
        if (covers(state, this.known)) moment = state;
        this.known = union(this.known, state);
      } catch {
        // Not decodable: compared no further.
      }
      this.repairMoves(epoch, edited, undefined, moment);
    }
    if (bytes.length > SNAPSHOT_LIMIT && !this.tooLarge) {
      this.tooLarge = true;
      this.publish();
    }
  }

  /**
   * Deletes the page's remote rows and acknowledged local rows that the downloaded body covers: applied in sequence
   * order to a document built from the body, each changes nothing and leaves nothing pending. A row that leaves something
   * pending builds on text the body lacks (`setAside`): it stays, and the rows after it are tried without it. A page
   * created on this iPad keeps its rows: the drafts' lifecycle uses them.
   */
  private async dropCovered(edited: Target): Promise<boolean> {
    if (this.draft) return false;
    const { replica, available } = this.registry.options;
    if (replica.restoredFromBackup) return false;
    const pageId = this.pageId;
    // Whether an acknowledged row stays that the body does not cover.
    return replica.write(function* (tx) {
      if (!available() || !(yield* current(tx, pageId, edited))) return false;
      if ((yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [pageId])).length) return false;
      const rows = yield* tx.all<{ sequence: number; bytes: Uint8Array }>(
        "SELECT sequence, bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1 ORDER BY sequence",
        [pageId],
      );
      if (!rows.length) return false;
      const [body] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [pageId]);
      if (!body) return true;
      const covered: number[] = [];
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, body.body);
        if (pending(doc)) return true;
        let changed = false;
        doc.on("update", () => {
          changed = true;
        });
        for (const row of rows) {
          changed = false;
          try {
            Y.applyUpdate(doc, row.bytes);
          } catch {
            break;
          }
          if (pending(doc)) {
            dropWaiting(doc);
            continue;
          }
          if (!changed) covered.push(row.sequence);
        }
      } finally {
        doc.destroy();
      }
      if (covered.length) {
        guardCommit(tx, () => {
          if (!available()) throw new ConnectionError("cancelled");
        });
        yield* storageTransaction(tx).runInternal(
          { table: "document_updates", key: pageId },
          "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1 AND sequence IN (SELECT value FROM json_each(?))",
          [pageId, JSON.stringify(covered)],
        );
      }
      return covered.length < rows.length;
    });
  }

  /**
   * For `document_dependencies_missing`: the server state this iPad stored (the body, remote rows and acknowledged
   * rows) that the server's snapshot lacks, or nothing, as the sender computes it with the editor closed
   * (`storedBeyond`), plus the bodies only this build still holds (`replaced`). Those can hold the last copy of text the
   * server lost: without them the third refusal would turn the typing into recovery text and the rebuild would drop
   * that text. Read from the replica rather than the editing document, so that it never carries an unsent local item.
   */
  private repair: DependencyRepair = (pageId, server) => {
    const replaced = this.replaced;
    return this.registry.options.replica.readSnapshot((tx) => storedBeyond(tx, pageId, server.update, replaced));
  };
}
