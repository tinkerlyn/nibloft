import { canCreatePage } from "../sidebar/creationAccess";
import { inkGrant, invalidateInk, purgeInk } from "../ink/sync/cache";
import { keepCreatedFile } from "../downloads/createdFile";
import type { AuthoredFile, StagedUpload } from "../connection/assets";
import type { RequestOptions, RequestResult } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountRecoveryReason } from "../connection/types";
import { policyAccessEnded } from "../policy/device";
import { deadlineScopesTable, fileDeadlineCheck, fileDeadlineSalvage, rememberFileDeadlineScopes } from "../policy/file-access";
import { abandonBlobUpload, confirmBlobUpload, releaseBlobOwner, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import { guardCommit } from "../storage/transaction";
import { finishFilePurges, readCatalogState } from "../sync/catalog";
import type { CatalogState, PageFrame, SpaceFrame, SyncTransport } from "../sync/types";
import {
  fileFailure,
  fileFields,
  fileReceipt,
  writableParent,
  type Destination,
  type FileFailure,
  type FileIntent,
  type FileReceipt,
  type PendingFile,
} from "./create";

export type SendFilePage = (
  session: string,
  key: string,
  fields: Record<string, string>,
  file: StagedUpload,
  signal: AbortSignal,
  beforeSend?: RequestOptions["beforeSend"],
) => Promise<RequestResult<unknown>>;
type Entry = { attempts: number; id: string; intent: string; generation: string; sent_at: number | null; receipt: string | null; failure: string | null };
type AccessHold = Pick<Entry, "id" | "failure">;
type FileLock = FileFailure & {
  message: "typedCreate.noAccess";
  scope?: "catalog" | "destination" | "workspace" | "account" | "deadline";
  session?: string;
  observation?: string;
  previous?: FileFailure;
};
const table = "file_page_outbox";
const accessTables = new Set([table, "sync_catalog", "sync_frames", "sync_recovery", deadlineScopesTable]);
// Older replica images can contain R02 commands but no File table. Probe them independently.
export const pendingFileWork = {
  owner: "R03",
  query: "SELECT 1 FROM file_page_outbox LIMIT 1",
  salvage: [
    { table, migration: 203, columns: ["id", "generation", "intent", "sent_at", "receipt", "failure"] },
    fileDeadlineSalvage,
  ],
};
const retryDelays = [60_000, 5 * 60_000];
const receiptWindow = 30 * 86400000;

export function* pendingFiles(tx: ReadTransaction, replica: Replica): Task<PendingFile[]> {
  const state = yield* readyCatalog(tx);
  if (!state) return [];
  const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox ORDER BY sequence");
  const pending: PendingFile[] = [];
  for (const entry of entries) {
    const item = yield* visibleFile(tx, replica, entry, state.session);
    if (item) pending.push(item);
  }
  return pending;
}

function* readyCatalog(tx: ReadTransaction): Task<CatalogState | undefined> {
  const state = yield* readCatalogState(tx);
  if (state && !state.reset && !(yield* tx.all("SELECT 1 FROM sync_recovery")).length) return state;
}

function failureOf(entry: Entry): FileFailure | undefined {
  return entry.failure ? JSON.parse(entry.failure) as FileFailure : undefined;
}

function lockOf(entry: Entry): FileLock | undefined {
  const refusal = failureOf(entry);
  if (refusal?.message === "typedCreate.noAccess") return refusal as FileLock;
}

function* visibleFile(tx: ReadTransaction, replica: Replica, entry: Entry, session: string): Task<PendingFile | undefined> {
  const failure = failureOf(entry);
  if (failure?.message === "typedCreate.noAccess") return;
  const { destination, title, localPageId } = JSON.parse(entry.intent) as FileIntent;
  const permitted = yield* fileDeadlineCheck(tx, replica, destination, session);
  if (!(yield* fileDestinationWritable(tx, destination)) && (failure || !(yield* waitingForParent(tx, entry, destination)))) return;
  if (!permitted()) return;
  return { id: entry.id, destination, title, ...(localPageId && { pageId: localPageId }), ...(failure && { failure }) };
}

function* waitingForParent(tx: ReadTransaction, entry: Entry, destination: Destination) {
  return entry.sent_at === null && !!destination.parentId && (yield* canCreatePage(tx, destination));
}

export function* fileDestinationWritable(tx: ReadTransaction, destination: Destination) {
  const parent = destination.databaseId ?? destination.parentId;
  const key = parent ? "page:" + parent : "space:" + destination.workspaceId;
  const [row] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", [key]);
  if (!row) return false;
  const frame = JSON.parse(row.frame) as PageFrame | SpaceFrame;
  if (!parent) return frame.type === "space" && frame.id === destination.workspaceId && (frame.role === "owner" || frame.role === "editor");
  if (frame.type !== "page" || frame.id !== parent) return false;
  return frame.workspaceId === destination.workspaceId && writableParent(frame) && (frame.kind === "database") === !!destination.databaseId;
}

function observation({ watermark }: CatalogState) {
  return JSON.stringify([watermark.incarnation, watermark.seq]);
}

function* lockFile(tx: WriteTransaction, entry: Entry, lock: Pick<FileLock, "scope" | "session" | "observation">) {
  const current = lockOf(entry);
  const failure: FileLock = { message: "typedCreate.noAccess", ...lock, previous: current ? current.previous : failureOf(entry) };
  yield* tx.run({ table, key: entry.id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ?", [JSON.stringify(failure), entry.id]);
  const { localPageId } = JSON.parse(entry.intent) as FileIntent;
  if (localPageId) invalidateInk(tx, localPageId);
}

export function* holdFilesAtAccountEnd(tx: WriteTransaction, reason: AccountRecoveryReason): Task<void> {
  const catalog = yield* readCatalogState(tx);
  const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox");
  const ended = reason === "session_revoked" || reason === "session_expired" || reason === "needs_sign_in";
  for (const entry of entries) {
    if (lockOf(entry)) continue;
    const { destination } = JSON.parse(entry.intent) as FileIntent;
    if (ended || (catalog && !catalog.reset && !(yield* fileDestinationWritable(tx, destination)) && !(yield* waitingForParent(tx, entry, destination)))) {
      yield* lockFile(tx, entry, { scope: ended ? "account" : "catalog", session: catalog?.session });
    }
  }
}

function* release(tx: WriteTransaction, id: string, hash: string, pageId?: string) {
  if (pageId) yield* confirmBlobUpload(tx, hash, id, pageId);
  else yield* abandonBlobUpload(tx, hash, id, "discarded");
  yield* releaseBlobOwner(tx, hash, "file-page:" + id);
  yield* tx.run({ table, key: id }, "DELETE FROM file_page_outbox WHERE id = ?", [id]);
  yield* tx.run({ table: "sync_file_purges" }, "INSERT OR IGNORE INTO sync_file_purges VALUES ('blob', ?)", [hash]);
}

export class FilePageQueue {
  private work?: Promise<void>;
  private sending?: AbortController;
  private active?: { id: string; workspaceId: string };
  private listeners = new Set<(id: string, pageId: string) => void>();

  constructor(
    private replica: Replica,
    private available: () => boolean,
    private now: () => number,
    private refreshPolicy?: () => void,
  ) {}

  subscribe = (listener: (id: string, pageId: string) => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  drain() {
    return this.work;
  }

  cancel() {
    this.sending?.abort();
  }

  async visible(id: string) {
    if (!this.available()) return;
    const { replica } = this;
    const item = await replica.readSnapshot(function* (tx) {
      const state = yield* readyCatalog(tx);
      if (!state) return;
      const [entry] = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE id = ?", [id]);
      if (entry) return yield* visibleFile(tx, replica, entry, state.session);
    });
    if (this.available()) return item;
  }

  async enforceDeadlines(scopes: readonly string[] = []) {
    const { replica } = this;
    const active = this.active;
    const stopped = await replica.write(function* (tx) {
      yield* rememberFileDeadlineScopes(tx, scopes);
      const catalog = yield* readyCatalog(tx);
      if (!catalog) return;
      const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE failure IS NULL OR failure->>'message' <> 'typedCreate.noAccess'");
      let blocked = false;
      for (const entry of entries) {
        const { destination } = JSON.parse(entry.intent) as FileIntent;
        if ((yield* fileDeadlineCheck(tx, replica, destination, catalog.session))()) continue;
        yield* lockFile(tx, entry, { scope: "deadline", session: catalog.session });
        blocked ||= active?.id === entry.id;
      }
      return blocked;
    });
    if (stopped && this.active === active) this.cancel();
  }

  async lockAccess(workspaces?: readonly string[], expectedSession?: string) {
    const locked = await this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || (expectedSession !== undefined && catalog.session !== expectedSession)) return false;
      const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox ORDER BY sequence");
      for (const entry of entries) {
        const { destination } = JSON.parse(entry.intent) as FileIntent;
        const current = lockOf(entry);
        if (workspaces && !workspaces.includes(destination.workspaceId)) continue;
        if (current?.scope === "account" || (current?.scope === "workspace" && workspaces)) continue;
        yield* lockFile(tx, entry, { scope: workspaces ? "workspace" : "account", session: catalog.session });
      }
      return true;
    });
    if (locked && (!workspaces || (this.active && workspaces.includes(this.active.workspaceId)))) this.cancel();
  }

  accessHolds() {
    return this.replica.read<AccessHold>(
      "SELECT id, failure FROM file_page_outbox WHERE failure->>'message' = 'typedCreate.noAccess'",
    );
  }

  /** Only unlock entries already held when this authenticated catalog read began. */
  async refreshAccess(session: string, checked: readonly AccessHold[], workspaceConfirmed: (id: string) => boolean) {
    const prior = new Map(checked.map(({ id, failure }) => [id, failure]));
    const { available, replica } = this;
    const active = this.active;
    const lostActive = await this.replica.write(function* (tx) {
      const catalog = yield* readyCatalog(tx);
      if (!available() || catalog?.session !== session) return;
      const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox ORDER BY sequence");
      let lost = false;
      for (const entry of entries) {
        const { destination } = JSON.parse(entry.intent) as FileIntent;
        const lock = lockOf(entry);
        if (!(yield* fileDestinationWritable(tx, destination))) {
          if (!lock && !(yield* waitingForParent(tx, entry, destination))) {
            yield* lockFile(tx, entry, { scope: "catalog" });
            lost ||= active?.id === entry.id;
          }
          continue;
        }
        if (!lock || prior.get(entry.id) !== entry.failure) continue;
        const space = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["space:" + destination.workspaceId]);
        if (lock.scope === "workspace" && space.length && !workspaceConfirmed(destination.workspaceId)) continue;
        if (lock.scope === "account" && lock.session === session) continue;
        if (lock.scope === "destination" && lock.session === session && lock.observation === observation(catalog)) continue;
        if (!(yield* fileDeadlineCheck(tx, replica, destination, session, true))()) continue;
        yield* tx.run({ table, key: entry.id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ?", [
          lock.previous ? JSON.stringify(lock.previous) : null, entry.id,
        ]);
      }
      return lost;
    });
    if (lostActive && this.active === active) this.cancel();
  }

  async pick(destination: Destination, pick: (path: string) => Promise<AuthoredFile | null>, localPageId?: string) {
    if (!this.available()) throw new ConnectionError("cancelled");
    const { replica, available } = this;
    const permitted = await replica.readSnapshot(function* (tx) {
      const state = yield* readyCatalog(tx);
      if (!state) throw new ConnectionError("cancelled");
      return yield* fileDeadlineCheck(tx, replica, destination, state.session);
    });
    if (!permitted()) throw new ConnectionError("forbidden");
    // The protected stage ID is random, account-local and valid as an ordinary creation key.
    const { path, id } = await replica.createAuthoredFile();
    let published = false;
    try {
      const file = await pick(path);
      if (!file || !available() || !(await replica.hasProvisionalStage(id))) return;
      const title = file.filename.replace(/\.pdf$/i, "").trim() || file.filename;
      const intent: FileIntent = { destination, file, title, ...(localPageId && { localPageId }) };
      await replica.publishBlob(
        id,
        { hash: file.hash, size: file.size, owner: "file-page:" + id, pendingUploadId: id },
        function* (tx) {
          if (!available() || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) throw new ConnectionError("cancelled");
          const current = yield* readCatalogState(tx);
          const denied = yield* tx.all(
            `SELECT 1 FROM file_page_outbox WHERE failure->>'scope' = 'account'
             OR (failure->>'scope' = 'workspace' AND intent->>'$.destination.workspaceId' = ?) LIMIT 1`,
            [destination.workspaceId],
          );
          if ((!current || current.reset) ||
            denied.length ||
            !(yield* canCreatePage(tx, { workspaceId: destination.workspaceId, parentId: destination.databaseId ?? destination.parentId }, !!destination.databaseId))) {
            throw new ConnectionError("forbidden");
          }
          const permitted = yield* fileDeadlineCheck(tx, replica, destination, current.session);
          const check = (): undefined => { if (!available() || !permitted()) throw new ConnectionError("forbidden"); };
          check();
          guardCommit(tx, check);
          const generation = current.watermark.incarnation;
          if (localPageId) yield* tx.run({ table: "file_ink_reads", key: localPageId },
            "INSERT INTO file_ink_reads(page_id, incarnation, cursor, file_id, file_sha256) VALUES (?, ?, NULL, ?, ?)",
            [localPageId, generation, localPageId, file.hash]);
          yield* tx.run({ table, key: id }, "INSERT INTO file_page_outbox(id, generation, intent) VALUES (?, ?, ?)", [id, generation, JSON.stringify(intent)]);
        },
        { onCleanupError: () => console.warn("Committed PDF stage cleanup deferred") },
      );
      published = true;
      this.refreshPolicy?.();
      return id;
    } finally {
      if (!published) await replica.discardStaging(id).catch(() => replica.discardPickerStage(id));
    }
  }

  async review(id: string, action: "retry" | "discard") {
    if (!this.available()) return;
    const { available, replica } = this;
    const reviewed = await this.replica.write(function* (tx) {
      if (!available()) return;
      const [row] = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE id = ? AND failure IS NOT NULL", [id]);
      const state = yield* readyCatalog(tx);
      if (!row || lockOf(row) || !state) return;
      const { destination, file, localPageId } = JSON.parse(row.intent) as FileIntent;
      const quota = (JSON.parse(row.failure!) as FileFailure).message === "policy.storageLimit";
      if (!(yield* fileDestinationWritable(tx, destination))) return;
      const permitted = yield* fileDeadlineCheck(tx, replica, destination, state.session);
      if (!permitted()) return;
      guardCommit(tx, () => { if (!available() || !permitted()) throw new ConnectionError("cancelled"); });
      if (action === "discard") {
        if (localPageId) yield* purgeInk(tx, localPageId);
        yield* release(tx, id, file.hash);
      }
      else yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = NULL, attempts = 0, retry_at = NULL WHERE id = ?", [id]);
      return { quota };
    });
    if (!reviewed) return;
    if (action === "discard") await finishFilePurges(this.replica);
    else if (reviewed.quota) this.refreshPolicy?.();
  }

  private hold(id: string, failure: FileFailure) {
    return this.replica.write(function* (tx) {
      yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ? AND failure IS NULL", [JSON.stringify(failure), id]);
    });
  }

  private async failed(entry: Entry, error: unknown, stage: "capabilities" | "upload", session: string, refresh: () => Promise<unknown>) {
    if (policyAccessEnded(error)) {
      await this.lockAccess(undefined, session);
      await refresh();
      return;
    }
    const refusal = fileFailure(error);
    if (refusal?.message === "typedCreate.noAccess") {
      await this.replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        const [current] = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE id = ? AND failure IS NULL", [entry.id]);
        if (current) yield* lockFile(tx, current, {
          scope: "destination", session, observation: catalog && observation(catalog),
        });
      });
      this.refreshPolicy?.();
      return;
    }
    const quota = refusal?.message === "policy.storageLimit";
    // Nothing was uploaded when the capability check failed, so it must not use up the
    // upload retry budget. Keep retrying it at the first delay instead.
    const counted = stage === "upload" && !refusal;
    const delay = stage === "capabilities" && !refusal ? retryDelays[0] : retryDelays[entry.attempts];
    const retryAfter = error instanceof ConnectionError ? error.details.retryAfterMs ?? 0 : 0;
    const retryAt = refusal || delay === undefined ? null : this.now() + Math.max(delay, retryAfter);
    // A native preparation failure is known unsent only if no earlier attempt could have committed.
    const unsent = entry.sent_at === null && (quota || stage === "capabilities" || (error instanceof ConnectionError && error.details.delivery === "unsent"));
    const failure = refusal ?? (retryAt === null ? { message: unsent ? "mobileSidebar.changesNotSent" : "mobilePageActions.unconfirmed", retry: true } : null);
    await this.replica.write(function* (tx) {
      yield* tx.run(
        { table, key: entry.id },
        "UPDATE file_page_outbox SET attempts = ?, retry_at = ?, failure = ?, sent_at = CASE WHEN ? THEN NULL ELSE sent_at END WHERE id = ? AND failure IS NULL",
        [entry.attempts + (counted ? 1 : 0), retryAt, failure ? JSON.stringify(failure) : null, Number(unsent), entry.id],
      );
    });
    if (quota) this.refreshPolicy?.();
  }

  /** A slow multipart request must never occupy the account's serialized sync pass. */
  async start(session: string, send: SendFilePage, enabled: SyncTransport["fileCreationEnabled"], refresh: () => Promise<unknown>) {
    if (this.work || !this.available()) return;
    const entries = await this.replica.read<Entry>(
      "SELECT * FROM file_page_outbox WHERE receipt IS NULL AND failure IS NULL AND (retry_at IS NULL OR retry_at <= ?) ORDER BY sequence",
      [this.now()],
    );
    if (this.work || !entries.length || !this.available()) return;
    const controller = (this.sending = new AbortController());
    const cancel = () => controller.abort();
    this.replica.closeSignal.addEventListener("abort", cancel);
    this.work = this.replay(entries, session, send, enabled, controller.signal, refresh)
      .catch(() => {
        // Storage failures leave the durable row intact for the next sync.
        if (!controller.signal.aborted) console.warn("Queued PDF processing interrupted");
      })
      .finally(() => {
        this.replica.closeSignal.removeEventListener("abort", cancel);
        this.active = undefined;
        this.sending = undefined;
        this.work = undefined;
      });
  }

  private async replay(
    entries: Entry[],
    session: string,
    send: SendFilePage,
    enabled: SyncTransport["fileCreationEnabled"],
    signal: AbortSignal,
    refresh: () => Promise<unknown>,
  ) {
    const { replica, available } = this;
    for (const entry of entries) {
      if (signal.aborted || !available()) return;
      const { id, intent, generation, sent_at } = entry;
      const frozen = JSON.parse(intent) as FileIntent;
      const { destination, file } = frozen;
      this.active = { id, workspaceId: destination.workspaceId };
      if (sent_at === null && enabled) {
        let allowed: boolean;
        try {
          allowed = await enabled(session, signal);
        } catch (error) {
          if (signal.aborted) return;
          await this.failed(entry, error, "capabilities", session, refresh);
          continue;
        }
        if (!allowed) {
          await this.hold(id, { message: "typedCreate.disabled", retry: true });
          continue;
        }
      }
      const source = await replica.authoredUploadSource(file.hash);
      if (!source) {
        await this.hold(id, { message: "mobileImport.damagedCopy" });
        continue;
      }
      // A catalog reset can race the picker, a capability request or a previous
      // upload. Check the current destination and stamp the first send atomically.
      const now = this.now();
      const ready = await replica.write(function* (tx) {
        const state = yield* readyCatalog(tx);
        if (!available() || signal.aborted || state?.session !== session) return "stop";
        const [queued] = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE id = ? AND receipt IS NULL AND failure IS NULL", [id]);
        if (!queued) return "waiting";
        if (!(yield* fileDestinationWritable(tx, destination))) {
          if (!(yield* waitingForParent(tx, queued, destination))) yield* lockFile(tx, queued, { scope: "catalog" });
          return "waiting";
        }
        if (!(yield* fileDeadlineCheck(tx, replica, destination, session, true))()) return "waiting";
        const current = state.watermark.incarnation;
        if (frozen.localPageId && generation !== current) return "unconfirmed";
        if (sent_at !== null && (generation !== current || now - sent_at >= receiptWindow)) return "unconfirmed";
        if (sent_at === null)
          yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET generation = ?, sent_at = ? WHERE id = ?", [current, now, id]);
        return { generation: current };
      });
      if (ready === "stop" || signal.aborted || !available()) return;
      if (ready === "waiting") continue;
      if (ready === "unconfirmed") {
        await this.hold(id, { message: "mobilePageActions.unconfirmed" });
        continue;
      }
      const sendGeneration = ready.generation;
      let result: FileReceipt;
      let dispatched = false;
      try {
        const dispatch = await replica.prepareDispatch(function* (tx) {
          const current = yield* readyCatalog(tx);
          const ready = current?.session === session && current.watermark.incarnation === sendGeneration
            && (yield* tx.all("SELECT 1 FROM file_page_outbox WHERE id = ? AND generation = ? AND failure IS NULL AND receipt IS NULL",
              [id, sendGeneration])).length && (yield* fileDestinationWritable(tx, destination));
          const permitted = yield* fileDeadlineCheck(tx, replica, destination, session, true);
          return () => {
            if (!ready || signal.aborted || !available() || !permitted()) throw new ConnectionError("cancelled");
          };
        }, accessTables);
        const response = await dispatch(() => {
          dispatched = true;
          // Repeat the durable check after the connection acquires its bearer.
          return send(session, id, fileFields(frozen), { ...file, ...source }, signal, async () => dispatch);
        });
        if (response.notModified) throw new ConnectionError("malformed");
        result = fileReceipt(response.data, file);
        if (frozen.localPageId && result.pageId !== frozen.localPageId) throw new ConnectionError("malformed");
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ConnectionError && error.code === "cancelled") continue;
        if (dispatched) await this.failed(entry, error, "upload", session, refresh);
        else if (!(error instanceof ConnectionError) || error.code !== "cancelled") throw error;
        continue;
      }
      await replica.write(function* (tx) {
        yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET receipt = ? WHERE id = ?", [JSON.stringify(result), id]);
      });
      if (!signal.aborted && available()) await refresh();
    }
  }

  // Snapshot receipts before the catalog pull. A reply received during the
  // pull needs its own refresh before opening the page or releasing the PDF.
  confirmed() {
    return this.replica.read<Entry>(
      "SELECT * FROM file_page_outbox WHERE receipt IS NOT NULL AND (failure IS NULL OR failure->>'message' = 'typedCreate.noAccess') ORDER BY sequence",
    );
  }

  async reconcile(confirmed: Entry[], session: string) {
    const { replica, available } = this;
    for (const { id, receipt, generation, intent } of confirmed) {
      if (!this.available()) return;
      const { pageId, attachmentId } = JSON.parse(receipt!) as FileReceipt;
      const { destination, file, localPageId } = JSON.parse(intent) as FileIntent;
      const now = this.now();
      const settled = await replica.write(function* (tx) {
        const catalog = yield* readyCatalog(tx);
        if (!available() || catalog?.session !== session || !(yield* fileDestinationWritable(tx, destination))) return false;
        const permitted = yield* fileDeadlineCheck(tx, replica, destination, session, true);
        if (!permitted()) return false;
        guardCommit(tx, () => { if (!available() || !permitted()) throw new ConnectionError("cancelled"); });
        if (!(yield* tx.all("SELECT 1 FROM file_page_outbox WHERE id = ? AND receipt = ? AND failure IS NULL", [id, receipt])).length) return false;
        // A restored catalog can list the same page ID with a different PDF.
        // A receipt only confirms the original in its own incarnation.
        if (generation !== catalog.watermark.incarnation) {
          yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ?", [
            JSON.stringify({ message: "mobilePageActions.unconfirmed" }),
            id,
          ]);
          return false;
        }
        if (attachmentId) {
          if (localPageId) {
            const [frame] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:' || ?", [pageId]);
            if (!frame && (yield* inkGrant(tx, pageId))?.type !== "file") return false;
            yield* tx.run({ table: "file_ink_reads", key: pageId }, "UPDATE file_ink_reads SET file_id = ? WHERE page_id = ? AND file_id = ? AND file_sha256 = ?",
              [attachmentId, pageId, localPageId, file.hash]);
          }
          yield* keepCreatedFile(tx, generation, pageId, attachmentId, file, now);
        }
        yield* release(tx, id, file.hash, pageId);
        return true;
      });
      if (settled) for (const listener of this.listeners) listener(id, pageId);
    }
    if (confirmed.length) await finishFilePurges(replica);
  }
}
