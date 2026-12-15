import { captureFromRow, readCaptures } from "../../capture/queue";
import { isReauthentication, type AccountRecoveryReason } from "../../connection/types";
import type { FileIntent } from "../../file/create";
import { purgeReplicaDerivedData, ReplicaError, type AccountIdentity, type Replica } from "../../storage";
import type { ReplicaManager } from "../../storage/manager";
import { base64url, readCatalogState } from "../../sync/catalog";
import type { SyncEngine } from "../../sync/engine";
import { readOutbox } from "../../sync/outbox";
import { scrubPersonal } from "../../sync/personal/store";

export type RecoveryPhase = "reauth" | "purge" | "choice" | "confirm" | "discard";
export type RecoveryIntent = {
  reason: AccountRecoveryReason;
  phase: RecoveryPhase;
  scrubbed?: true;
  personalScrubbed?: true;
  deferred?: true;
  expiredSession?: string | null;
  unfinishedImports?: number;
};

export interface RecoveryJournal {
  load(): Promise<RecoveryIntent | null>;
  save(intent: RecoveryIntent): Promise<void>;
  remove(): Promise<void>;
}

type CoverExportRow = { command_id: string; hash: string; filename: string; size: number; content_type: string };
export type RecoveryFile = { name: string; path: string };

type ShareRecovery = (content: string, files?: readonly RecoveryFile[]) => Promise<boolean>;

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

function fileIntents(rows: readonly { intent?: unknown }[]) {
  return rows.flatMap(({ intent }) => {
    if (typeof intent !== "string") return [];
    try {
      const { title, destination, file } = JSON.parse(intent) as FileIntent;
      if (typeof title !== "string" || !destination || file?.contentType !== "application/pdf" || !/^[a-f0-9]{64}$/.test(file.hash)) return [];
      return [{ title, destination, file }];
    } catch {
      // A damaged record in quarantine must not prevent sharing other readable work.
      return [];
    }
  });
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
    await this.journal.save(intent!);
    if (replica) {
      await replica.write(function* (tx) {
        yield* tx.run(
          { table: "sync_recovery" },
          "INSERT INTO sync_recovery VALUES (1, ?, 'purge') ON CONFLICT(singleton) DO UPDATE SET reason = excluded.reason",
          [intent!.reason],
        );
      });
    }
  }

  /** Return true once this account's new session and authorized snapshot are ready. */
  async resumeAfterSignIn(identity: AccountIdentity, engine: SyncEngine): Promise<boolean> {
    const intent = await this.journal.load();
    if (intent?.phase !== "reauth") return false;
    const same =
      identity.canonicalOrigin === this.identity.canonicalOrigin &&
      identity.instanceId === this.identity.instanceId &&
      identity.accountId === this.identity.accountId;
    if (!same) return false;
    await engine.resumeExpiredSession(intent.expiredSession ?? null);
    const replica = await this.manager.open(this.identity);
    if ((await replica.read("SELECT 1 FROM sync_recovery")).length) return false;
    if ((await this.journal.load())?.phase !== "reauth") return false;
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
    if (!intent.scrubbed) {
      const replica = await this.manager.open(this.identity);
      await this.begin(intent.reason, replica);
      await replica.write(function* (tx) {
        yield* purgeReplicaDerivedData(tx);
        yield* tx.run({ table: "sync_catalog" }, "DELETE FROM sync_catalog");
        yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
        yield* scrubPersonal(tx);
        yield* tx.run({ table: "sync_command_proofs" }, "DELETE FROM sync_command_proofs");
        yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE state = 'applied'");
        yield* tx.run(
          { table: "sync_outbox" },
          "UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, wire_command = NULL, base_values = '{}', review_values = '{}'",
        );
        yield* tx.run({ table: "sync_page_staging" }, "DELETE FROM sync_page_staging");
        yield* tx.run({ table: "sync_file_purges" }, "DELETE FROM sync_file_purges");
        yield* tx.run(
          { table: "account_preferences" },
          "UPDATE account_preferences SET observed = NULL, theme = 'system', reader = '{}', notice = NULL, field_notices = '{}'",
        );
      });
      await replica.removeDownloadedFiles();
      intent = { ...intent, scrubbed: true, personalScrubbed: true };
    } else if (!intent.personalScrubbed) {
      const replica = await this.manager.open(this.identity);
      await this.begin(intent.reason, replica);
      await replica.write(scrubPersonal);
      intent = { ...intent, personalScrubbed: true };
    }
    await this.journal.save(intent);
  }

  async confirmation(show: boolean) {
    const intent = await this.journal.load();
    if (intent?.phase === (show ? "choice" : "confirm")) await this.journal.save({ ...intent, phase: show ? "confirm" : "choice" });
  }

  async discard() {
    const intent = await this.journal.load();
    if (intent?.phase !== "confirm") throw new Error("Confirm discarding unsent work first.");
    await this.journal.save({ ...intent, phase: "discard" });
    return this.finish();
  }

  async export(share: ShareRecovery, summary: (count: number) => string) {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice") return false;
    if (intent.scrubbed && !intent.personalScrubbed) await this.prepareChoice(intent);
    const { shared, canPurge } = await this.sharePendingWork(share, summary);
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
      readPendingWork(replica),
      replica.countAuthoredStaging(),
      this.manager.hasOtherUnsentWork(replica, "R02", "R05"),
    ]);
    const notSent = data.entries.filter(({ state, reason }) => state === "not_sent" || (state === "sent" && reason === "clock_skew")).length;
    return {
      queued: data.entries.length - notSent,
      notSent: notSent + data.captures.length,
      documentUpdates: data.updates.length,
      pendingUploads: data.pendingUploads,
      stagedFiles,
      otherWork,
    };
  }

  private async sharePendingWork(share: ShareRecovery, summary: (count: number) => string, includeUpdatesInCount = false) {
    let data;
    let coverExport: ReturnType<typeof coverAttachmentExport>;
    let pdfExport: ReturnType<typeof pdfAttachmentExport>;
    let canPurge = false;
    try {
      const replica = await this.manager.open(this.identity);
      data = await readPendingWork(replica, true);
      const paths = new Map<string, string>();
      for (const { hash } of [...data.coverDrafts, ...data.filePages.map(({ file }) => file)]) {
        const path = await replica.originalPath(hash);
        if (path) paths.set(hash, path);
      }
      coverExport = coverAttachmentExport(data.coverDrafts, paths);
      pdfExport = pdfAttachmentExport(data.filePages, paths);
      // The manager also recognizes authored staging files and future features.
      // Keep that work until explicit confirmation if we cannot include it.
      canPurge =
        !includeUpdatesInCount &&
        !data.pendingUploads &&
        !(await replica.hasAuthoredStaging()) &&
        !(await this.manager.hasOtherUnsentWork(replica, "R02", "R05"));
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "corrupt") throw error;
      const recovered = await this.manager.salvageQuarantined(this.identity);
      const rows = recovered.featureWork.R02?.sync_outbox?.rows ?? [];
      const captures = (recovered.featureWork.R05?.capture_queue?.rows ?? []).map((row) => captureFromRow(row as Parameters<typeof captureFromRow>[0]));
      const coverDrafts = (recovered.featureWork.R02?.page_cover_drafts?.rows ?? []).flatMap((row) =>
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
      const pdfs = pdfAttachmentExport(fileIntents(recovered.featureWork.R03?.file_page_outbox?.rows ?? []), paths);
      const updates = [...recovered.documentUpdates, ...(recovered.featureWork.R02?.sync_detached_updates?.rows ?? [])];
      const shared = await share(
        formatExport(summary(rows.length + captures.length + pdfs.metadata.length + (includeUpdatesInCount ? updates.length : 0)), {
          commands: rows.flatMap(({ command, effect, reason }) =>
            typeof command === "string"
              ? [
                  {
                    command: JSON.parse(command),
                    effect: typeof effect === "string" ? JSON.parse(effect) : {},
                    reason,
                  },
                ]
              : [],
          ),
          documentUpdates: updates.flatMap(({ page_id, operation_id, bytes }) =>
            bytes instanceof Uint8Array
              ? [
                  {
                    pageId: page_id,
                    operationId: operation_id,
                    updateBase64url: base64url(bytes),
                  },
                ]
              : [],
          ),
          ...(captures.length && { captures }),
          ...(covers.metadata.length && { coverDrafts: covers.metadata }),
          ...(pdfs.metadata.length && { filePages: pdfs.metadata }),
          unreadable: recovered.unreadable,
        }),
        [...covers.files, ...pdfs.files],
      );
      return { shared, canPurge: false };
    }
    const commands = data.entries.map(({ command, effect, state, reason }) => ({ command, effect, state, reason }));
    const documentUpdates = data.updates.map(({ page_id, operation_id, bytes }) => ({
      pageId: page_id,
      operationId: operation_id,
      updateBase64url: base64url(bytes),
    }));
    const { captures } = data;
    const shared = await share(
      formatExport(summary(commands.length + captures.length + pdfExport.metadata.length + (includeUpdatesInCount ? documentUpdates.length : 0)), {
        commands,
        documentUpdates,
        ...(captures.length && { captures }),
        ...(coverExport.metadata.length && { coverDrafts: coverExport.metadata }),
        ...(pdfExport.metadata.length && { filePages: pdfExport.metadata }),
      }),
      [...coverExport.files, ...pdfExport.files],
    );
    return { shared, canPurge };
  }
}

function readPendingWork(replica: Replica, includeFiles = false) {
  return replica.readSnapshot(function* (tx) {
    const entries = (yield* readOutbox(tx, true)).filter(
      (entry) => entry.reason !== "conflicted" || entry.command.type === "page.setCover" || entry.command.type === "page.setIcon",
    );
    const updates = yield* tx.all<{ page_id: string; operation_id: string; bytes: Uint8Array }>(
      `SELECT page_id, operation_id, bytes FROM document_updates WHERE origin = 'local' AND acknowledged = 0
       UNION SELECT page_id, operation_id, bytes FROM sync_detached_updates`,
    );
    const [assets] = yield* tx.all<{ count: number }>("SELECT count(*) AS count FROM replica_blob_holds WHERE reason = 'pending_upload'");
    const coverDrafts = includeFiles
      ? yield* tx.all<CoverExportRow>("SELECT command_id, hash, size, filename, content_type FROM page_cover_drafts WHERE hash IS NOT NULL")
      : [];
    const filePages = includeFiles ? fileIntents(yield* tx.all<{ intent: string }>("SELECT intent FROM file_page_outbox ORDER BY sequence")) : [];
    return { entries, updates, captures: yield* readCaptures(tx), pendingUploads: assets!.count, coverDrafts, filePages };
  });
}

function formatExport(summary: string, data: object): string {
  return summary + "\n\n" + JSON.stringify({ version: 1, ...data }, null, 2) + "\n";
}
