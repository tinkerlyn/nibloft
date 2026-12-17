import { canCreatePage } from "../sidebar/creationAccess";
import { inkGrant, purgeInk } from "../ink/sync/cache";
import { keepCreatedFile } from "../downloads/createdFile";
import type { AuthoredFile, StagedUpload } from "../connection/assets";
import type { RequestResult } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { abandonBlobUpload, confirmBlobUpload, releaseBlobOwner, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import { finishFilePurges, readCatalogState } from "../sync/catalog";
import type { PageFrame, SpaceFrame, SyncTransport } from "../sync/types";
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
) => Promise<RequestResult<unknown>>;
type Entry = { attempts: number; id: string; intent: string; generation: string; sent_at: number | null; receipt: string | null; failure: string | null };
const table = "file_page_outbox";
// Older replica images can contain R02 commands but no File table. Probe them independently.
export const pendingFileWork = {
  owner: "R03",
  query: "SELECT 1 FROM file_page_outbox LIMIT 1",
  salvage: [{ table, columns: ["id", "generation", "intent", "sent_at", "receipt", "failure"] }],
};
const retryDelays = [60_000, 5 * 60_000];
const receiptWindow = 30 * 86400000;

export function* pendingFiles(tx: ReadTransaction): Task<PendingFile[]> {
  const entries = yield* tx.all<Entry>("SELECT * FROM file_page_outbox ORDER BY sequence");
  return entries.map(({ id, intent, failure }) => {
    const { destination, title, localPageId } = JSON.parse(intent) as FileIntent;
    return { id, destination, title, ...(localPageId && { pageId: localPageId }), ...(failure && { failure: JSON.parse(failure) as FileFailure }) };
  });
}

function* authorized(tx: ReadTransaction, destination: Destination) {
  const parent = destination.databaseId ?? destination.parentId;
  const key = parent ? "page:" + parent : "space:" + destination.workspaceId;
  const [row] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", [key]);
  if (!row) return false;
  const frame = JSON.parse(row.frame) as PageFrame | SpaceFrame;
  if (frame.type === "space") return frame.role === "owner" || frame.role === "editor";
  return frame.workspaceId === destination.workspaceId && writableParent(frame) && (frame.kind === "database") === !!destination.databaseId;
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
  private listeners = new Set<(id: string, pageId: string) => void>();

  constructor(
    private replica: Replica,
    private available: () => boolean,
    private now: () => number,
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

  async pick(destination: Destination, pick: (path: string) => Promise<AuthoredFile | null>, localPageId?: string) {
    if (!this.available()) throw new ConnectionError("cancelled");
    const { replica, available } = this;
    if (!(await replica.readSnapshot(readCatalogState))) throw new ConnectionError("cancelled");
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
          if ((!current || current.reset) ||
            !(yield* canCreatePage(tx, { workspaceId: destination.workspaceId, parentId: destination.databaseId ?? destination.parentId }, !!destination.databaseId))) {
            throw new ConnectionError("forbidden");
          }
          const generation = current.watermark.incarnation;
          if (localPageId) yield* tx.run({ table: "file_ink_reads", key: localPageId },
            "INSERT INTO file_ink_reads(page_id, incarnation, cursor, file_id, file_sha256) VALUES (?, ?, NULL, ?, ?)",
            [localPageId, generation, localPageId, file.hash]);
          yield* tx.run({ table, key: id }, "INSERT INTO file_page_outbox(id, generation, intent) VALUES (?, ?, ?)", [id, generation, JSON.stringify(intent)]);
        },
        { onCleanupError: () => console.warn("Committed PDF stage cleanup deferred") },
      );
      published = true;
      return id;
    } finally {
      if (!published) await replica.discardStaging(id).catch(() => replica.discardPickerStage(id));
    }
  }

  async review(id: string, action: "retry" | "discard") {
    if (!this.available()) return;
    await this.replica.write(function* (tx) {
      const [row] = yield* tx.all<Entry>("SELECT * FROM file_page_outbox WHERE id = ? AND failure IS NOT NULL", [id]);
      if (!row) return;
      if (action === "discard") {
        const { localPageId } = JSON.parse(row.intent) as FileIntent;
        if (localPageId) yield* purgeInk(tx, localPageId);
        yield* release(tx, id, (JSON.parse(row.intent) as FileIntent).file.hash);
      }
      else yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = NULL, attempts = 0, retry_at = NULL WHERE id = ?", [id]);
    });
    if (action === "discard") await finishFilePurges(this.replica);
  }

  private hold(id: string, failure: FileFailure) {
    return this.replica.write(function* (tx) {
      yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ?", [JSON.stringify(failure), id]);
    });
  }

  private async failed(entry: Entry, error: unknown, stage: "capabilities" | "upload") {
    const refusal = fileFailure(error);
    // Nothing was uploaded when the capability check failed, so it must not use up the
    // upload retry budget. Keep retrying it at the first delay instead.
    const counted = stage === "upload" && !refusal;
    const delay = stage === "capabilities" && !refusal ? retryDelays[0] : retryDelays[entry.attempts];
    const retryAfter = error instanceof ConnectionError ? error.details.retryAfterMs ?? 0 : 0;
    const retryAt = refusal || delay === undefined ? null : this.now() + Math.max(delay, retryAfter);
    // A native preparation failure is known unsent only if no earlier attempt could have committed.
    const unsent = entry.sent_at === null && (stage === "capabilities" || (error instanceof ConnectionError && error.details.delivery === "unsent"));
    const failure = refusal ?? (retryAt === null ? { message: unsent ? "mobileSidebar.changesNotSent" : "mobilePageActions.unconfirmed", retry: true } : null);
    await this.replica.write(function* (tx) {
      yield* tx.run(
        { table, key: entry.id },
        "UPDATE file_page_outbox SET attempts = ?, retry_at = ?, failure = ?, sent_at = CASE WHEN ? THEN NULL ELSE sent_at END WHERE id = ?",
        [entry.attempts + (counted ? 1 : 0), retryAt, failure ? JSON.stringify(failure) : null, Number(unsent), entry.id],
      );
    });
  }

  /** A slow multipart request must never occupy the account's serialized sync pass. */
  async start(session: string, send: SendFilePage, enabled: SyncTransport["fileCreationEnabled"], refresh: () => Promise<unknown>) {
    if (this.work || !this.available()) return;
    const entries = await this.replica.read<Entry>(
      "SELECT * FROM file_page_outbox WHERE receipt IS NULL AND failure IS NULL AND (retry_at IS NULL OR retry_at <= ?) ORDER BY sequence",
      [this.now()],
    );
    if (!entries.length || !this.available()) return;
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
      if (sent_at === null && enabled) {
        let allowed: boolean;
        try {
          allowed = await enabled(session, signal);
        } catch (error) {
          if (signal.aborted) return;
          await this.failed(entry, error, "capabilities");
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
        const state = yield* readCatalogState(tx);
        if (!available() || signal.aborted || !state || state.reset || state.session !== session || (yield* tx.all("SELECT 1 FROM sync_recovery")).length)
          return "stop";
        const current = state.watermark.incarnation;
        if (frozen.localPageId && generation !== current) return "unconfirmed";
        if (sent_at !== null && (generation !== current || now - sent_at >= receiptWindow)) return "unconfirmed";
        if (!(yield* authorized(tx, destination))) {
          if (sent_at === null && (yield* canCreatePage(tx, { workspaceId: destination.workspaceId, parentId: destination.databaseId ?? destination.parentId },
            !!destination.databaseId))) return "waiting";
          return "denied";
        }
        if (sent_at === null)
          yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET generation = ?, sent_at = ? WHERE id = ?", [current, now, id]);
        return "send";
      });
      if (ready === "stop" || signal.aborted || !available()) return;
      if (ready === "waiting") continue;
      if (ready !== "send") {
        await this.hold(id, ready === "denied" ? { message: "typedCreate.noAccess", retry: true } : { message: "mobilePageActions.unconfirmed" });
        continue;
      }
      let result: FileReceipt;
      try {
        const response = await send(session, id, fileFields(frozen), { ...file, ...source }, signal);
        if (response.notModified) throw new ConnectionError("malformed");
        result = fileReceipt(response.data, file);
        if (frozen.localPageId && result.pageId !== frozen.localPageId) throw new ConnectionError("malformed");
      } catch (error) {
        if (signal.aborted) return;
        await this.failed(entry, error, "upload");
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
    return this.replica.read<Entry>("SELECT * FROM file_page_outbox WHERE receipt IS NOT NULL AND failure IS NULL ORDER BY sequence");
  }

  async reconcile(confirmed: Entry[]) {
    const { replica } = this;
    for (const { id, receipt, generation, intent } of confirmed) {
      if (!this.available()) return;
      const { pageId, attachmentId } = JSON.parse(receipt!) as FileReceipt;
      const { file, localPageId } = JSON.parse(intent) as FileIntent;
      const now = this.now();
      const settled = await replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog || catalog.reset || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) return false;
        const current = generation === catalog.watermark.incarnation;
        // After a reset the receipt may name a page the restored server no longer has.
        // Release the original only once the pulled catalog shows the page.
        if (!current && !(yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + pageId])).length) {
          yield* tx.run({ table, key: id }, "UPDATE file_page_outbox SET failure = ? WHERE id = ?", [
            JSON.stringify({ message: "mobilePageActions.unconfirmed" }),
            id,
          ]);
          return false;
        }
        if (current && attachmentId) {
          if (localPageId) {
            const [frame] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:' || ?", [pageId]);
            if (!frame && (yield* inkGrant(tx, pageId))?.type !== "file") return false;
            yield* tx.run({ table: "file_ink_reads", key: pageId }, "UPDATE file_ink_reads SET file_id = ? WHERE page_id = ? AND file_id = ? AND file_sha256 = ?",
              [attachmentId, pageId, localPageId, file.hash]);
          }
          yield* keepCreatedFile(tx, generation, pageId, attachmentId, file, now);
        }
        yield* release(tx, id, file.hash, pageId);
        return current;
      });
      if (settled) for (const listener of this.listeners) listener(id, pageId);
    }
    if (confirmed.length) await finishFilePurges(replica);
  }
}
