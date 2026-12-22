import { hasHeldEdits, readPendingEditHolds, reconcilePendingEdits, rememberPendingEditHolds, visibleCommand, visibleFileCell } from "../../policy/pending";
import { captureFromRow, readCaptures } from "../../capture/queue";
import { endAccountDocumentAccess, endDocumentAccess, endDraftAccess, exportedDocumentUpdates, exportedDraftTexts } from "../../document/edit/access";
import { ConnectionError } from "../../connection/errors";
import { isReauthentication, type AccountRecoveryReason, type ConnectionState } from "../../connection/types";
import type { FileIntent } from "../../file/create";
import { holdFilesAtAccountEnd } from "../../file/queue";
import { quarantinedRecoveryFiles, readRecoveryFiles, type RecoveryFiles } from "../../file/recovery";
import { purgeInk } from "../../ink/sync/cache";
import { countInk, readInkExport, salvageInkExport } from "../../ink/sync/recovery";
import { confirmsPersonalWorkspace, deadlineScopesTable, readFileDeadlineScopes, rememberFileDeadlineScopes } from "../../policy/file-access";
import { fenceDocumentsForPolicy, hasDocumentEditHolds, personalDocumentsForSignOut, visibleDocumentEdits } from "../../policy/document-access";
import { purgeReplicaDerivedData, ReplicaError, type AccountIdentity, type QuarantineSalvage, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import type { ReplicaManager } from "../../storage/manager";
import { guardCommit } from "../../storage/transaction";
import { base64url, readCatalogState, readFrames } from "../../sync/catalog";
import type { SyncEngine } from "../../sync/engine";
import { readOutbox } from "../../sync/outbox";
import { scrubPersonal } from "../../sync/personal/store";

export type RecoveryPhase = "reauth" | "purge" | "choice" | "confirm" | "discard";
export type RecoveryIntent = {
  reason: AccountRecoveryReason;
  phase: RecoveryPhase;
  scrubbed?: true;
  personalScrubbed?: true;
  inkScrubbed?: true;
  /** The replica's Document recovery scrub has completed. */
  documentScrubbed?: true;
  deferred?: true;
  expiredSession?: string | null;
  unfinishedImports?: number;
  /** The connection retired the ended session's credential. A later credential belongs to a new sign-in. */
  credentialRetired?: true;
};

/** Every step of the scrub ran, in this release or an earlier one. */
const accessEnded = (reason?: AccountRecoveryReason) =>
  reason === "session_revoked" || reason === "session_expired" || reason === "needs_sign_in";

const scrubbed = (intent: RecoveryIntent) => !!(intent.scrubbed && intent.personalScrubbed && intent.inkScrubbed && intent.documentScrubbed);

function* fenceRecoveryDocuments(tx: WriteTransaction, replica: Replica, reason?: AccountRecoveryReason) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog && (yield* tx.all("SELECT 1 FROM sync_recovery WHERE phase = 'choice'")).length) return;
  yield* fenceDocumentsForPolicy(tx, replica, yield* readFrames(tx), {
    session: reason === undefined && !replica.restoredFromBackup && !catalog?.reset ? catalog?.session : undefined,
    generation: catalog?.watermark.incarnation,
    recovery: reason !== undefined || replica.restoredFromBackup || !catalog || !!catalog.reset,
    isolatedPersonalRecovery: reason === "sign_out",
  });
}

export interface RecoveryJournal {
  load(): Promise<RecoveryIntent | null>;
  save(intent: RecoveryIntent): Promise<void>;
  remove(): Promise<void>;
}

type CoverExportRow = { command_id: string; hash: string; filename: string; size: number; content_type: string };
export type RecoveryFile = { name: string; path: string };

type ShareRecovery = (content: string, files?: readonly RecoveryFile[], stillAuthorized?: () => Promise<boolean>) => Promise<boolean>;

function coverAttachmentExport(rows: readonly CoverExportRow[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = rows.map(({ command_id, hash, filename, size, content_type }) => {
    const path = paths.get(hash);
    const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" }[content_type];
    const name = extension && /^[a-f0-9]{64}$/.test(hash) ? `Cover-${hash}.${extension}` : undefined;
    if (path && name) files.set(hash, { name, path });
    return { commandId: command_id, hash, filename, size, contentType: content_type, separateFile: path && name ? name : null };
  });
  return { metadata, files: [...files.values()] };
}

type FileCellExportRow = {
  id: string;
  command_id: string | null;
  database_id: string;
  row_id: string;
  property_id: string;
  row_title: string;
  property_name: string;
  hash: string;
  size: number;
  filename: string;
  media_type: string;
};
const fileCellColumns = "id, command_id, database_id, row_id, property_id, row_title, property_name, hash, size, filename, media_type";

/**
 * Files waiting to be added to a database file cell, each with its row, property and name, and its kept bytes as a
 * separate file. Those whose cell edit is queued are also in the commands, under the same command id.
 */
function fileCellExport(rows: readonly FileCellExportRow[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = rows.map((row) => {
    const path = paths.get(row.hash);
    const extension = /\.([A-Za-z0-9]{1,10})$/.exec(row.filename)?.[1];
    const name = /^[a-f0-9]{64}$/.test(row.hash) ? `FileCell-${row.hash}${extension ? "." + extension.toLowerCase() : ""}` : undefined;
    if (path && name) files.set(row.hash, { name, path });
    return {
      keptId: row.id,
      commandId: row.command_id,
      databaseId: row.database_id,
      rowId: row.row_id,
      propertyId: row.property_id,
      rowTitle: row.row_title,
      propertyName: row.property_name,
      filename: row.filename,
      size: row.size,
      contentType: row.media_type,
      hash: row.hash,
      separateFile: path && name ? name : null,
    };
  });
  // A file whose cell edit is queued is counted with the commands.
  return { metadata, files: [...files.values()], count: rows.filter(({ command_id }) => command_id === null).length };
}

function pdfAttachmentExport(intents: readonly FileIntent[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = intents.map(({ title, destination, file }) => {
    const path = paths.get(file.hash);
    const name = `File-${file.hash}.pdf`;
    if (path) files.set(file.hash, { name, path });
    return { title, destination, file, separateFile: path ? name : null };
  });
  return { metadata, files: [...files.values()] };
}

export class AccountRecovery {
  constructor(
    private readonly manager: ReplicaManager,
    private readonly identity: AccountIdentity,
    private readonly journal: RecoveryJournal,
  ) {}

  getIntent() {
    return this.journal.load();
  }

  async begin(reason: AccountRecoveryReason, replica?: Replica, unfinishedImports = 0): Promise<void> {
    const existing = await this.journal.load();
    const routine = isReauthentication(reason);
    let intent = existing;
    if (reason === "account_deleted") {
      intent = { reason, phase: "discard" };
    } else if (!existing || (existing.phase === "reauth" && !routine) || (reason === "account_deleted_recovered" && existing.reason === "account_deleted")) {
      const session = routine && replica ? (await replica.readSnapshot(readCatalogState))?.session : undefined;
      intent = routine ? { reason, phase: "reauth", expiredSession: session ?? null } : { reason, phase: "purge" };
    }
    if (unfinishedImports || existing?.unfinishedImports) {
      intent = { ...intent!, unfinishedImports: Math.max(unfinishedImports, existing?.unfinishedImports ?? 0) };
    }
    if (replica && intent!.expiredSession === undefined)
      intent = { ...intent!, expiredSession: (await replica.readSnapshot(readCatalogState))?.session ?? null };
    await this.journal.save(intent!);
    if (replica) {
      await replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (intent!.reason === "sign_out" && catalog && !catalog.reset && !replica.restoredFromBackup) {
          const personal = yield* personalDocumentsForSignOut(tx, replica, catalog.session, catalog.watermark.incarnation);
          for (const { page_id, workspace_id, session, generation } of personal) {
            guardCommit(tx, () => {
              if (!confirmsPersonalWorkspace(replica, session, generation, workspace_id)) throw new ConnectionError("cancelled");
            });
            yield* endDocumentAccess(tx, page_id, true);
            yield* endDraftAccess(tx, page_id, "access", true);
          }
        }
        yield* holdFilesAtAccountEnd(tx, intent!.reason);
        yield* reconcilePendingEdits(tx, replica, undefined, false, accessEnded(intent!.reason));
        yield* fenceRecoveryDocuments(tx, replica, intent!.reason);
        yield* tx.run(
          { table: "sync_recovery" },
          "INSERT INTO sync_recovery VALUES (1, ?, 'purge') ON CONFLICT(singleton) DO UPDATE SET reason = excluded.reason",
          [intent!.reason],
        );
      });
    }
  }

  /**
   * Return true when a purge was interrupted before the connection retired the ended
   * session's credential, so that credential must be signed out now. Once the account has
   * been seen signed out, a credential found later comes from a new sign-in and is kept.
   */
  async credentialToRetire(state: ConnectionState): Promise<boolean> {
    const intent = await this.journal.load();
    if (intent?.phase !== "purge" || intent.credentialRetired) return false;
    if (state === "signed_out" || state === "needs_sign_in") {
      await this.journal.save({ ...intent, credentialRetired: true });
      return false;
    }
    return true;
  }

  /** Return true once this account's new session and authorized snapshot are ready. */
  async resumeAfterSignIn(identity: AccountIdentity, engine: SyncEngine): Promise<boolean> {
    const intent = await this.journal.load();
    if (!intent || (intent.phase !== "reauth" &&
      (intent.phase !== "choice" || intent.expiredSession === undefined || !await this.heldWork(intent.reason)))) return false;
    const same =
      identity.canonicalOrigin === this.identity.canonicalOrigin &&
      identity.instanceId === this.identity.instanceId &&
      identity.accountId === this.identity.accountId;
    if (!same) return false;
    await engine.resumeExpiredSession(intent.expiredSession ?? null);
    const replica = await this.manager.open(this.identity);
    if ((await replica.read("SELECT 1 FROM sync_recovery")).length) return false;
    if ((await this.journal.load())?.phase !== intent.phase) return false;
    await this.journal.remove();
    return true;
  }

  async decideLater(defer = true) {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice") return;
    await this.journal.save({ ...intent, deferred: defer ? true : undefined });
  }

  async finish(): Promise<boolean> {
    const intent = await this.journal.load();
    if (!intent) return true;
    if (intent.phase === "reauth") return false;
    if (intent.phase === "choice" || intent.phase === "confirm") {
      await this.prepareChoice(intent);
      return false;
    }
    if (await this.heldWork(intent.reason)) {
      await this.prepareChoice({ ...intent, phase: "choice" });
      return false;
    }
    try {
      await this.manager.delete(this.identity, { discardUnsent: intent.phase === "discard" });
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "pending-work") throw error;
      await this.prepareChoice({ ...intent, phase: "choice" });
      return false;
    }
    await this.journal.remove();
    return true;
  }

  private async prepareChoice(intent: RecoveryIntent) {
    if (scrubbed(intent)) return this.journal.save(intent);
    let replica: Replica;
    try {
      replica = await this.manager.open(this.identity);
    } catch (error) {
      // A quarantined image must remain untouched. Offer read-only salvage
      // without claiming that the normal scrub completed.
      if (!(error instanceof ReplicaError) || error.code !== "corrupt") throw error;
      return this.journal.save(intent);
    }
    await this.begin(intent.reason, replica);
    if (!intent.scrubbed) {
      await replica.write(function* (tx) {
        const fileDeadlineScopes = yield* readFileDeadlineScopes(tx);
        const editHolds = yield* readPendingEditHolds(tx);
        yield* endAccountDocumentAccess(tx);
        yield* tx.run({ table: "sync_recovery" }, "UPDATE sync_recovery SET phase = 'choice'");
        yield* purgeReplicaDerivedData(tx);
        yield* rememberFileDeadlineScopes(tx, fileDeadlineScopes);
        yield* rememberPendingEditHolds(tx, editHolds);
        yield* tx.run({ table: "sync_catalog" }, "DELETE FROM sync_catalog");
        yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
        yield* scrubPersonal(tx);
        yield* tx.run({ table: "sync_command_proofs" }, "DELETE FROM sync_command_proofs");
        yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE state = 'applied'");
        yield* tx.run(
          { table: "sync_outbox" },
          `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, base_values = '{}', review_values = '{}',
            wire_command = CASE WHEN ${visibleCommand} THEN NULL ELSE wire_command END`,
        );
        yield* tx.run({ table: "sync_page_staging" }, "DELETE FROM sync_page_staging");
        yield* tx.run({ table: "sync_file_purges" }, "DELETE FROM sync_file_purges");
        yield* tx.run(
          { table: "account_preferences" },
          "UPDATE account_preferences SET observed = NULL, theme = 'system', reader = '{}', shortcut_order = '[]', notice = NULL, field_notices = '{}'",
        );
      });
      await replica.removeDownloadedFiles();
    } else {
      // A deferred choice may have been scrubbed by an earlier release: what later releases added runs now, in one
      // write, once (an interrupted write runs again whole, and each step finds nothing left to do the second time).
      await replica.write(function* (tx) {
        if (!intent.personalScrubbed) yield* scrubPersonal(tx);
        if (!intent.inkScrubbed) yield* purgeInk(tx);
        if (!intent.documentScrubbed) yield* endAccountDocumentAccess(tx);
      });
    }
    await this.journal.save({ ...intent, scrubbed: true, personalScrubbed: true, inkScrubbed: true, documentScrubbed: true });
  }

  async confirmation(show: boolean) {
    const intent = await this.journal.load();
    if (show && intent?.phase === "choice" && await this.heldWork(intent.reason)) return;
    if (intent?.phase === (show ? "choice" : "confirm")) await this.journal.save({ ...intent, phase: show ? "confirm" : "choice" });
  }

  async discard() {
    const intent = await this.journal.load();
    if (intent?.phase !== "confirm") throw new Error("Confirm discarding unsent work first.");
    if (await this.heldWork(intent.reason)) return false;
    await this.journal.save({ ...intent, phase: "discard" });
    return this.finish();
  }

  async export(share: ShareRecovery, summary: (count: number) => string) {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice") return false;
    if (!scrubbed(intent)) await this.prepareChoice(intent);
    const { shared, canPurge } = await this.sharePendingWork(share, summary, false, intent.reason);
    if (shared && canPurge) {
      await this.journal.save({ ...intent, phase: "discard" });
      await this.finish();
    }
    return shared;
  }

  /** Export before an account deletion is sent, without changing the replica. */
  async exportBeforeDeletion(share: ShareRecovery, summary: (count: number) => string) {
    return (await this.sharePendingWork(share, summary, true)).shared;
  }

  async deletionCounts() {
    const replica = await this.manager.open(this.identity);
    const [data, stagedFiles, otherWork] = await Promise.all([
      readPendingWork(replica, countInk),
      replica.countAuthoredStaging(),
      this.manager.hasOtherUnsentWork(replica, "R02", "R05"),
    ]);
    const notSent = data.entries.filter(({ state, reason }) => state === "not_sent" || (state === "sent" && reason === "clock_skew")).length;
    return {
      queued: data.entries.length - notSent + data.ink.queued,
      notSent: notSent + data.captures.length + data.ink.failed,
      documentUpdates: data.updates.length,
      pendingUploads: data.pendingUploads,
      stagedFiles,
      otherWork: otherWork || (await this.manager.hasQuarantine(this.identity)),
    };
  }

  private async heldWork(reason: AccountRecoveryReason) {
    let active = false;
    try {
      const replica = await this.manager.open(this.identity);
      active = true;
      if (await replica.write(function* (tx) {
        yield* reconcilePendingEdits(tx, replica, undefined, false, accessEnded(reason));
        yield* fenceRecoveryDocuments(tx, replica, reason);
        return (yield* hasDocumentEditHolds(tx)) || (yield* hasHeldEdits(tx)) || (yield* readRecoveryFiles(tx, replica, reason)).locked;
      })) return true;
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "corrupt") throw error;
    }
    if (!(await this.manager.hasQuarantine(this.identity))) return false;
    // The active copy holds the account lease. Keep the parked image until it can be checked.
    if (active) return true;
    const salvage = await this.manager.salvageQuarantined(this.identity);
    return quarantinedDocumentsLocked(salvage) || quarantinedEditsLocked(salvage, reason) || quarantinedRecoveryFiles(salvage, reason).locked;
  }

  private async sharePendingWork(
    share: ShareRecovery, summary: (count: number) => string, includeUpdatesInCount = false, reason?: AccountRecoveryReason,
  ) {
    let data;
    let coverExport: ReturnType<typeof coverAttachmentExport>;
    let pdfExport: ReturnType<typeof pdfAttachmentExport>;
    let fileCells: ReturnType<typeof fileCellExport>;
    let replica: Replica;
    try {
      replica = await this.manager.open(this.identity);
      await replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        yield* reconcilePendingEdits(tx, replica, reason === undefined && !replica.restoredFromBackup ? catalog?.session : undefined, false, accessEnded(reason));
        yield* fenceRecoveryDocuments(tx, replica, reason);
      });
      data = await readPendingWork(replica, readInkExport, { reason });
      const filePages = data.filePages?.files.map(({ file }) => file) ?? [];
      const paths = new Map<string, string>();
      for (const { hash } of [...data.coverDrafts, ...filePages.map(({ file }) => file), ...data.fileCells]) {
        const path = await replica.originalPath(hash);
        if (path) paths.set(hash, path);
      }
      coverExport = coverAttachmentExport(data.coverDrafts, paths);
      pdfExport = pdfAttachmentExport(filePages, paths);
      fileCells = fileCellExport(data.fileCells, paths);
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "corrupt") throw error;
      const recovered = await this.manager.salvageQuarantined(this.identity);
      const filePages = quarantinedRecoveryFiles(recovered, reason);
      const editLock = quarantinedEditsLocked(recovered, reason);
      const ink = editLock ? { fields: {}, count: 0, unreadable: [] } : withoutHeldFileInk(salvageInkExport(recovered), filePages);
      const unreadable = [...recovered.unreadable, ...ink.unreadable];
      const rows = editLock ? [] : recovered.featureWork.R02?.sync_outbox?.rows ?? [];
      const commands = rows.flatMap(({ command, effect, reason }) => {
        try {
          if (typeof command === "string") return [{ command: JSON.parse(command), effect: typeof effect === "string" ? JSON.parse(effect) : {}, reason }];
        } catch {
          // A damaged command must not hide intact ink and other readable work.
        }
        if (!unreadable.includes("sync_outbox")) unreadable.push("sync_outbox");
        return [];
      });
      const captures = (editLock ? [] : recovered.featureWork.R05?.capture_queue?.rows ?? []).map((row) => captureFromRow(row as Parameters<typeof captureFromRow>[0]));
      const coverDrafts = (editLock ? [] : recovered.featureWork.R02?.page_cover_drafts?.rows ?? []).flatMap((row) =>
        typeof row.command_id === "string" &&
        typeof row.hash === "string" &&
        typeof row.size === "number" &&
        typeof row.filename === "string" &&
        typeof row.content_type === "string"
          ? [row as CoverExportRow]
          : [],
      );
      const paths = new Map(recovered.authoredOriginals.map(({ hash, path }) => [hash, path]));
      const covers = coverAttachmentExport(coverDrafts, paths);
      const pdfs = pdfAttachmentExport(filePages.files.map(({ file }) => file), paths);
      const cells = fileCellExport(
        (editLock ? [] : recovered.featureWork.D02?.database_file_uploads?.rows ?? []).flatMap((row) =>
          ["id", "database_id", "row_id", "property_id", "row_title", "property_name", "hash", "filename", "media_type"].every(
            (key) => typeof row[key] === "string",
          ) &&
          typeof row.size === "number" &&
          (row.command_id === null || typeof row.command_id === "string")
            ? [row as FileCellExportRow]
            : [],
        ),
        paths,
      );
      if (quarantinedDocumentsLocked(recovered) && !commands.length && !captures.length && !ink.count &&
          !covers.metadata.length && !pdfs.metadata.length && !cells.metadata.length) return { shared: false, canPurge: false };
      const shared = await share(
        formatExport(
          summary(commands.length + ink.count + captures.length + pdfs.metadata.length + cells.count),
          {
            commands,
            ...ink.fields,
            documentUpdates: [],
            ...(captures.length && { captures }),
            ...(covers.metadata.length && { coverDrafts: covers.metadata }),
            ...(pdfs.metadata.length && { filePages: pdfs.metadata }),
            ...(cells.metadata.length && { fileCells: cells.metadata }),
            unreadable,
          },
        ),
        [...covers.files, ...pdfs.files, ...cells.files],
      );
      return { shared: shared && !unreadable.length, canPurge: false };
    }
    const commands = data.entries.map(({ command, effect, state, reason }) => ({ command, effect, state, reason }));
    const documentUpdates = data.updates.map(({ page_id, operation_id, bytes }) => ({
      pageId: page_id,
      operationId: operation_id,
      updateBase64url: base64url(bytes),
    }));
    const { captures, filePages } = data;
    const ink = filePages ? withoutHeldFileInk(data.ink, filePages) : data.ink;
    if (
      (data.editsLocked || filePages?.locked) &&
      !commands.length && !ink.count && !captures.length && !fileCells.count && !pdfExport.metadata.length && !documentUpdates.length
    ) return { shared: false, canPurge: false };
    const unreadable = [...ink.unreadable];
    if (await this.manager.hasQuarantine(this.identity)) unreadable.push("quarantine");
    const stillAuthorized = commands.length || ink.count || captures.length || fileCells.count || filePages?.files.length || documentUpdates.length
      ? async () => {
          const current = await replica.write(function* (tx) {
            const catalog = yield* readCatalogState(tx);
            yield* reconcilePendingEdits(tx, replica, reason === undefined && !replica.restoredFromBackup ? catalog?.session : undefined, false, accessEnded(reason));
            yield* fenceRecoveryDocuments(tx, replica, reason);
            return {
              documents: new Set((yield* readShareableDocumentUpdates(tx)).map(({ page_id }) => page_id)),
              edits: new Set((yield* readOutbox(tx, true)).map(({ id }) => id)),
              ink: (yield* readInkExport(tx)).fields,
              captures: new Set((yield* readCaptures(tx)).map(({ id }) => id)),
              fileCells: new Set((yield* tx.all<{ id: string }>(
                `SELECT id FROM database_file_uploads WHERE ${visibleFileCell("database_file_uploads")}`,
              )).map(({ id }) => id)),
            };
          });
          return data.entries.every(({ id }) => current.edits.has(id)) &&
            captures.every(({ id }) => current.captures.has(id)) &&
            data.fileCells.every(({ id }) => current.fileCells.has(id)) &&
            data.updates.every(({ page_id }) => current.documents.has(page_id)) &&
            (!ink.count || JSON.stringify(current.ink) === JSON.stringify(data.ink.fields)) &&
            (!filePages?.files.length || (await filesStillShareable(replica, filePages, reason) && filePages.allowed()));
        }
      : undefined;
    if (stillAuthorized && !(await stillAuthorized())) return { shared: false, canPurge: false };
    const shared = await share(
      formatExport(
        summary(
          commands.length + ink.count + captures.length + pdfExport.metadata.length + fileCells.count + (includeUpdatesInCount ? documentUpdates.length : 0),
        ),
        {
          commands,
          ...ink.fields,
          ...(unreadable.length && { unreadable }),
          documentUpdates,
          ...(captures.length && { captures }),
          ...(coverExport.metadata.length && { coverDrafts: coverExport.metadata }),
          ...(pdfExport.metadata.length && { filePages: pdfExport.metadata }),
          ...(fileCells.metadata.length && { fileCells: fileCells.metadata }),
        },
      ),
      [...coverExport.files, ...pdfExport.files, ...fileCells.files],
      stillAuthorized,
    );
    // A copy of ink isn't permission to discard it. Also check the live
    // guards after the share sheet closes, in case more work arrived.
    const complete = shared && !unreadable.length;
    const canPurge =
      complete &&
      !includeUpdatesInCount &&
      !filePages?.locked &&
      !data.editsLocked &&
      !ink.count &&
      !data.pendingUploads &&
      !(await replica.hasAuthoredStaging()) &&
      !(await this.manager.hasOtherUnsentWork(replica, "R02", "R05"));
    return { shared: complete, canPurge };
  }
}

function quarantinedDocumentsLocked(salvage: QuarantineSalvage) {
  const pending = (counts: QuarantineSalvage["counts"]["documentUpdates"] | undefined) => !counts?.exact || counts.unreadable > 0 || counts.recovered > 0;
  return pending(salvage.counts?.documentUpdates) || pending(salvage.counts?.detachedUpdates) ||
    Object.values(salvage.featureWork.Document ?? {}).some(pending);
}

function quarantinedEditsLocked(salvage: QuarantineSalvage, reason?: AccountRecoveryReason) {
  const sync = salvage.featureWork.R02;
  const journals = [
    sync?.sync_outbox,
    salvage.featureWork.R05?.capture_queue,
    ...Object.values(salvage.featureWork).flatMap((work) => [work?.surface_ink_ops, work?.file_ink_commands, work?.database_file_uploads]),
  ];
  const pending = (table: typeof journals[number]) => table && (!table.exact || table.unreadable > 0 || table.rows.length > 0);
  const hasWork = journals.some(pending) || salvage.unreadable.includes("database");
  return hasWork && (accessEnded(reason) || pending(sync?.[deadlineScopesTable]) === true);
}

function withoutHeldFileInk(ink: ReturnType<typeof salvageInkExport>, files: RecoveryFiles) {
  const { fileInkCommands, ...fields } = ink.fields;
  if (!fileInkCommands) return ink;
  const readable = files.unknown ? [] : fileInkCommands.filter(({ page_id }) => !files.heldPageIds.has(String(page_id)));
  return { ...ink, fields: { ...fields, ...(readable.length && { fileInkCommands: readable }) }, count: ink.count - fileInkCommands.length + readable.length };
}

async function filesStillShareable(replica: Replica, snapshot: RecoveryFiles, reason?: AccountRecoveryReason) {
  const current = await replica.readSnapshot((tx) => readRecoveryFiles(tx, replica, reason));
  return current.allowed() && snapshot.files.every(({ file }) =>
    current.files.some((entry) => JSON.stringify(entry.file) === JSON.stringify(file)));
}

function* readShareableDocumentUpdates(tx: ReadTransaction) {
  // The pending rows and the typed text are read from the same authorized snapshot.
  const updates = yield* tx.all<{ page_id: string; operation_id: string; bytes: Uint8Array }>(
    `SELECT page_id, operation_id, bytes FROM (
       SELECT 0 AS source, sequence, page_id, operation_id, bytes FROM document_updates WHERE origin = 'local' AND acknowledged = 0
       UNION ALL SELECT 1, sequence, page_id, operation_id, bytes FROM sync_detached_updates
     ) u WHERE ${visibleDocumentEdits("u.page_id")} GROUP BY page_id, operation_id, bytes ORDER BY min(source), min(sequence)`,
  );
  const texts = yield* tx.all<{ page_id: string; operation_id: string; typed: string }>(
    `SELECT page_id, operation_id, typed FROM document_edits WHERE ${visibleDocumentEdits("document_edits.page_id")}`,
  );
  return exportedDocumentUpdates(updates, [...texts, ...(yield* exportedDraftTexts(tx))]);
}

function readPendingWork<T>(replica: Replica, readInk: (tx: ReadTransaction) => Task<T>, includeFiles?: { reason?: AccountRecoveryReason }) {
  return replica.readSnapshot(function* (tx) {
    const entries = (yield* readOutbox(tx, true, undefined, !includeFiles)).filter(
      (entry) => entry.reason !== "conflicted" || entry.command.type === "page.setCover" || entry.command.type === "page.setIcon",
    );
    const updates = yield* readShareableDocumentUpdates(tx);
    const [assets] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM replica_blob_holds WHERE reason = 'pending_upload'");
    const editsLocked = (yield* hasDocumentEditHolds(tx)) || (includeFiles && (yield* hasHeldEdits(tx)));
    const coverDrafts = includeFiles
      ? (yield* tx.all<CoverExportRow>("SELECT command_id, hash, size, filename, content_type FROM page_cover_drafts WHERE hash IS NOT NULL"))
          .filter(({ command_id }) => entries.some(({ id }) => id === command_id))
      : [];
    const filePages = includeFiles ? yield* readRecoveryFiles(tx, replica, includeFiles.reason) : undefined;
    const fileCells = includeFiles ? yield* tx.all<FileCellExportRow>(
      `SELECT ${fileCellColumns} FROM database_file_uploads WHERE ${visibleFileCell("database_file_uploads")} ORDER BY rowid`,
    ) : [];
    const ink = yield* readInk(tx);
    return { entries, updates, ink, captures: yield* readCaptures(tx, !includeFiles),
      pendingUploads: assets!.count, coverDrafts, filePages, fileCells, editsLocked };
  });
}

function formatExport(summary: string, data: object): string {
  return summary + "\n\n" + JSON.stringify({ version: 1, ...data }, null, 2) + "\n";
}
