import { hasHeldEdits, readPendingEditHolds, reconcilePendingEdits, rememberPendingEditHolds, visibleCommand, visibleFileChange, visibleFileCell } from "../../policy/pending";
import { readCaptures } from "../../capture/queue";
import { endAccountDocumentAccess, endDocumentAccess, endDraftAccess, exportedDocumentUpdates, exportedDraftTexts } from "../../document/edit/access";
import { ConnectionError } from "../../connection/errors";
import { isReauthentication, type AccountRecoveryReason, type ConnectionState } from "../../connection/types";
import type { FileIntent } from "../../file/create";
import { holdFilesAtAccountEnd } from "../../file/queue";
import { quarantinedRecoveryFiles, readRecoveryFiles, type RecoveryFiles } from "../../file/recovery";
import { purgeInk } from "../../ink/sync/cache";
import { countInk, readInkExport, salvageInkExport } from "../../ink/sync/recovery";
import { deadlineScopesTable, readOfflineLimits, refuseOfflineUse, storeOfflineLimits } from "../../policy/file-access";
import { fenceDocumentsForPolicy, hasDocumentEditHolds, personalDocumentsForSignOut, visibleDocumentEdits } from "../../policy/document-access";
import { purgeReplicaDerivedData, ReplicaError, type AccountIdentity, type QuarantineSalvage, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import type { ReplicaManager } from "../../storage/manager";
import { guardCommit } from "../../storage/transaction";
import { base64url, readCatalogState, readFrames } from "../../sync/catalog";
import type { SyncEngine } from "../../sync/engine";
import { readOutbox, unsentCommand } from "../../sync/outbox";
import { scrubPersonal } from "../../sync/personal/store";
import { damaged, salvagedCaptures, salvagedCommands } from "./salvage";

export type RecoveryPhase = "reauth" | "purge" | "choice" | "confirm" | "discard" | "erase";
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
  /** Some unsent work is locked: it can't be shown, exported or discarded. */
  locked?: true;
  /** With phase `erase`: the account whose data the person agreed to erase, locked work included (`eraseLocked`). */
  eraseConsent?: AccountIdentity;
  /** With phase `erase`: the data is gone. What is left is to remove the deleted account from the connection. */
  erased?: true;
};

const sameAccount = (one: AccountIdentity | undefined, other: AccountIdentity) =>
  one?.canonicalOrigin === other.canonicalOrigin && one.instanceId === other.instanceId && one.accountId === other.accountId;

/** Every step of the scrub ran, in this release or an earlier one. */
const accessEnded = (reason?: AccountRecoveryReason) =>
  reason === "session_revoked" || reason === "session_expired" || reason === "needs_sign_in";

const accountDeleted = (reason: AccountRecoveryReason) => reason === "account_deleted" || reason === "account_deleted_recovered";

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
/** `hash` is what a copy of the file must have to count as one. */
export type RecoveryFile = { name: string; path: string; hash: string };

/**
 * What an export came to. `incomplete`: it lacks unsent work or files that are locked, unfinished or missing, or that
 * can't be exported, read or copied. `withheld`: nothing was shared, because such work is all there is. `empty`: nothing
 * was shared either, and only locked work can be left.
 */
export type ExportResult = "exported" | "incomplete" | "withheld" | "empty";

/** The features whose unsent work the export carries. It names the work of any other one only as missing. */
const exportedWork = ["R02", "R03", "R05", "D02", "Document", "Surface", "Annotations"];
const unfinishedFiles = "unfinished-files";
const otherWork = "other-work";

/**
 * Resolves with whether the person shared the work, or `incomplete` when they shared it without files that could not be
 * copied. The shared text is then `contentWithout` the names of those files.
 */
type ShareRecovery = (
  content: string,
  files?: readonly RecoveryFile[],
  stillAuthorized?: () => Promise<boolean>,
  contentWithout?: (names: ReadonlySet<string>) => string,
) => Promise<boolean | "incomplete">;

function coverAttachmentExport(rows: readonly CoverExportRow[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = rows.map(({ command_id, hash, filename, size, content_type }) => {
    const path = paths.get(hash);
    const extension = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" }[content_type];
    const name = extension && /^[a-f0-9]{64}$/.test(hash) ? `Cover-${hash}.${extension}` : undefined;
    if (path && name) files.set(name, { name, path, hash });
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
    if (path && name) files.set(name, { name, path, hash: row.hash });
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

type CommentFileExportRow = {
  id: string;
  command_id: string | null;
  page_id: string;
  hash: string;
  size: number;
  filename: string;
  media_type: string;
};
/**
 * The files of the comments that weren't sent, whose text is in the command of the same id, and of one that was being
 * written. Nothing is kept of that one but the files, so its page isn't named.
 */
const readCommentFiles = `SELECT id, command_id, page_id, hash, size, filename, media_type FROM comment_uploads WHERE command_id IS NULL OR EXISTS (
  SELECT 1 FROM sync_outbox WHERE sync_outbox.id = command_id AND ${unsentCommand} AND ${visibleCommand}) ORDER BY rowid`;

function commentFileExport(rows: readonly CommentFileExportRow[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = rows.map(({ command_id, page_id, hash, size, filename, media_type }) => {
    const path = paths.get(hash);
    const extension = /\.([A-Za-z0-9]{1,10})$/.exec(filename)?.[1];
    const name = /^[a-f0-9]{64}$/.test(hash) ? `Comment-${hash}${extension ? "." + extension.toLowerCase() : ""}` : undefined;
    if (path && name) files.set(name, { name, path, hash });
    return { commandId: command_id, pageId: command_id && page_id, filename, size, contentType: media_type, hash, separateFile: path && name ? name : null };
  });
  // A file of a comment that is queued is counted with it.
  return { metadata, files: [...files.values()], count: rows.filter(({ command_id }) => command_id === null).length };
}

type FileChangeRow = {
  id: string;
  database_id: string;
  row_id: string;
  file_id: string;
  row_title: string;
  filename: string;
  new_name: string | null;
};
const fileChangeColumns = "id, database_id, row_id, file_id, row_title, filename, new_name";

/** Files of items that were to be renamed, or without a new name to be deleted. `fileId` may be the `keptId` of a file above. */
const fileChangeExport = (rows: readonly FileChangeRow[]) =>
  rows.map((row) => ({
    databaseId: row.database_id,
    rowId: row.row_id,
    rowTitle: row.row_title,
    fileId: row.file_id,
    filename: row.filename,
    ...(row.new_name === null ? { delete: true } : { newName: row.new_name }),
  }));

function pdfAttachmentExport(intents: readonly FileIntent[], paths: ReadonlyMap<string, string>) {
  const files = new Map<string, RecoveryFile>();
  const metadata = intents.map(({ title, destination, file }) => {
    const path = paths.get(file.hash);
    const name = `File-${file.hash}.pdf`;
    if (path) files.set(name, { name, path, hash: file.hash });
    return { title, destination, file, separateFile: path ? name : null };
  });
  return { metadata, files: [...files.values()] };
}

export class AccountRecovery {
  /** The person has the erase confirmation open. Never stored: after a restart they are asked again. */
  private reviewingErase = false;

  constructor(
    private readonly manager: ReplicaManager,
    private readonly identity: AccountIdentity,
    private readonly journal: RecoveryJournal,
    /** Reads the server's recorded confirmation that this whole account was permanently deleted. */
    private readonly deletionConfirmed: () => Promise<boolean> = async () => false,
    /** Removes the deleted account from the connection. It changes nothing for an account that isn't confirmed deleted. */
    private readonly finishDeletion: () => Promise<unknown> = async () => {},
  ) {}

  getIntent() {
    return this.journal.load();
  }

  async begin(reason: AccountRecoveryReason, replica?: Replica, unfinishedImports = 0): Promise<void> {
    const stored = await this.journal.load();
    // An erase that only missed its last step belongs to the deleted account. If the same person's account is back and
    // ends again, that is a new recovery with its own unsent work.
    const existing = stored?.erased && !(await this.deletionConfirmed()) ? null : stored;
    const routine = isReauthentication(reason);
    let intent = existing;
    if (reason === "account_deleted") {
      // The discard reviewed before the deletion counts once. This runs again at every launch and return to the app, so
      // keep where recovery got to since, and never turn a choice it offered into that discard.
      if (existing?.reason !== reason) intent = { reason, phase: "discard" };
    } else if (
      reason === "account_deleted_recovered" &&
      existing?.reason === "account_deleted" &&
      (existing.phase === "choice" || existing.phase === "confirm" || existing.phase === "erase")
    ) {
      // Only the discard reviewed for the deletion no longer counts. What was offered since stays offered, and storage
      // asks for the server's confirmation again before an erase.
      intent = { ...existing, reason, phase: existing.phase === "confirm" ? "choice" : existing.phase };
    } else if (!existing || (existing.phase === "reauth" && !routine) || (reason === "account_deleted_recovered" && existing.reason === "account_deleted")) {
      const session = routine && replica ? (await replica.readSnapshot(readCatalogState))?.session : undefined;
      intent = routine ? { reason, phase: "reauth", expiredSession: session ?? null } : { reason, phase: "purge" };
    }
    // A confirmation that was open belongs to the recovery it was opened in.
    if (intent !== existing) this.reviewingErase = false;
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
          for (const { pageId, confirmed } of personal) {
            guardCommit(tx, () => {
              if (!confirmed()) throw new ConnectionError("cancelled");
            });
            yield* endDocumentAccess(tx, pageId, true);
            yield* endDraftAccess(tx, pageId, "access", true);
          }
        }
        if (accessEnded(intent!.reason)) yield* refuseOfflineUse(tx, replica);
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

  /**
   * Whether the cleanup of a deleted account has stopped at its locked choice, with everything else scrubbed and nothing
   * left to remove. Ask only once the deletion's confirmation has ended: an erase the person confirmed before that is in
   * the journal, and storage refuses one confirmed after it. It reads the journal alone, so it waits for no queue.
   */
  async settledAtLockedChoice(): Promise<boolean> {
    const intent = await this.journal.load();
    return intent?.phase === "choice" && !!intent.locked && scrubbed(intent) && !intent.eraseConsent && !intent.erased;
  }

  /**
   * Return true once this account's new session and authorized snapshot are ready. Nothing held here is released by
   * that: it waits for the server's own answer about each page, as after any other ended session.
   */
  async resumeAfterSignIn(identity: AccountIdentity, engine: SyncEngine): Promise<boolean> {
    const intent = await this.journal.load();
    if (!intent || !sameAccount(identity, this.identity)) return false;
    const deleted = accountDeleted(intent.reason);
    // A deleted account's choice comes after its credential was removed, so any session found now is a new one.
    const expired = intent.expiredSession === undefined && (deleted || intent.phase === "reauth") ? null : intent.expiredSession;
    if (intent.phase !== "reauth" && (intent.phase !== "choice" || expired === undefined || !(await this.heldWork(intent.reason)))) return false;
    this.reviewingErase = false;
    if (deleted) {
      // Some work could still be exported while the account was gone. It too waits for the new session's access to its page.
      const replica = await this.manager.open(this.identity);
      await replica.write(function* (tx) {
        yield* holdFilesAtAccountEnd(tx, "session_revoked");
        yield* reconcilePendingEdits(tx, replica, undefined, false, true);
      });
    }
    await engine.resumeExpiredSession(expired ?? null);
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

  /**
   * Brings an offered choice in line with the locks stored on this iPad, and returns what is left to decide. Only a
   * complete read that finds nothing locked removes the mark. When the locks can't be read this throws, and the choice
   * stays as it was: nothing may be concluded from it until a later call succeeds.
   */
  async reconcile(): Promise<RecoveryIntent | null> {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice" && intent?.phase !== "confirm") return intent;
    const held = await this.heldWork(intent.reason);
    const current = await this.journal.load();
    // The account can end again while the locks are read. The answer was for the recovery before that.
    if (JSON.stringify(current) !== JSON.stringify(intent)) return this.reconcile();
    if (!held) {
      if (intent.locked) await this.finishUnlocked(intent);
    } else if (!intent.locked || intent.phase === "confirm") {
      await this.journal.save({ ...intent, phase: "choice", locked: true });
    }
    return this.journal.load();
  }

  /** The choice is stored. Reading its locks can fail without undoing that, and whoever shows it reads them again. */
  private async settleChoice(): Promise<boolean> {
    try {
      return !(await this.reconcile());
    } catch (error) {
      const phase = (await this.journal.load())?.phase;
      if (phase !== "choice" && phase !== "confirm") throw error;
      return false;
    }
  }

  async finish(): Promise<boolean> {
    const intent = await this.journal.load();
    if (!intent) return true;
    if (intent.phase === "reauth") return false;
    if (intent.phase === "erase") return this.finishErase(intent);
    if (intent.phase === "choice" || intent.phase === "confirm") {
      await this.prepareChoice(intent);
      return this.settleChoice();
    }
    if (await this.heldWork(intent.reason)) {
      await this.prepareChoice({ ...intent, phase: "choice", locked: true });
      return this.settleChoice();
    }
    try {
      await this.manager.delete(this.identity, { discardUnsent: intent.phase === "discard" });
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "pending-work") throw error;
      await this.prepareChoice({ ...intent, phase: "choice" });
      return this.settleChoice();
    }
    if (intent.phase === "discard" && (await this.deletionConfirmed())) return this.finishErased(intent);
    await this.journal.remove();
    return true;
  }

  /**
   * Opens the separate confirmation to erase this account's data from the iPad, locked work included. It needs the
   * server's recorded confirmation that the whole account was permanently deleted. The journal's reason and the
   * discard reviewed before the deletion never stand in for it.
   */
  async reviewErase(): Promise<boolean> {
    this.reviewingErase = false;
    const intent = await this.journal.load();
    if (!intent || !(await this.deletionConfirmed())) return false;
    // An erase that storage interrupted needs no second look at the data, which may be partly gone.
    const current = intent.phase === "erase" ? intent : await this.reconcile();
    this.reviewingErase = current?.phase === "erase" || (current?.phase === "choice" && !!current.locked);
    return this.reviewingErase;
  }

  /** Leaves the confirmation. An erase that storage has not committed is off, also after a restart. */
  async cancelErase() {
    this.reviewingErase = false;
    const intent = await this.journal.load();
    if (intent?.phase !== "erase") return;
    if (intent.erased) return void (await this.finish());
    await this.withdrawErase(intent);
    // Storage finishes a removal it had committed before it was interrupted. Don't claim that work is still there.
    await this.reconcile();
  }

  /** The person confirmed. The consent is stored first, so an interrupted erase finishes on the next launch. */
  async eraseLocked(): Promise<boolean> {
    const intent = await this.journal.load();
    if (!this.reviewingErase || (intent?.phase !== "choice" && intent?.phase !== "erase") || !(await this.deletionConfirmed())) {
      throw new Error("Review erasing this account's data first.");
    }
    await this.journal.save({ ...intent, phase: "erase", eraseConsent: this.identity, deferred: undefined });
    return this.finish();
  }

  /** Nothing is locked any more: what is left is removed, or offered for the usual export or discard. */
  private async finishUnlocked(intent: RecoveryIntent) {
    this.reviewingErase = false;
    // The ended session's credential went before the choice was offered. One found now belongs to a new sign-in.
    await this.journal.save({ ...intent, phase: "purge", locked: undefined, eraseConsent: undefined, credentialRetired: true });
    await this.finish();
  }

  private withdrawErase(intent: RecoveryIntent) {
    this.reviewingErase = false;
    return this.journal.save({ ...intent, phase: "choice", locked: true, eraseConsent: undefined });
  }

  private async finishErase(intent: RecoveryIntent) {
    if (intent.erased) return this.finishErased(intent);
    try {
      if (!sameAccount(intent.eraseConsent, this.identity)) throw new ReplicaError("pending-work", "The erase was confirmed for another account.");
      // Storage asks for the confirmation again as the removal commits.
      await this.manager.delete(this.identity, { eraseLocked: this.deletionConfirmed });
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "pending-work") throw error;
      await this.withdrawErase(intent);
      return this.settleChoice();
    }
    return this.finishErased(intent);
  }

  /**
   * The data the person agreed to erase or discard is gone, and the server deleted its account. The journal says so and
   * goes last, so an interruption never leaves an account to sign in to, and nothing is erased a second time.
   */
  private async finishErased(intent: RecoveryIntent) {
    if (!intent.erased) await this.journal.save({ ...intent, phase: "erase", eraseConsent: this.identity, erased: true });
    await this.finishDeletion();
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
    const expiredSession = (await this.journal.load())?.expiredSession;
    if (!intent.scrubbed) {
      await replica.write(function* (tx) {
        const offlineLimits = yield* readOfflineLimits(tx);
        const editHolds = yield* readPendingEditHolds(tx);
        yield* endAccountDocumentAccess(tx);
        yield* tx.run({ table: "sync_recovery" }, "UPDATE sync_recovery SET phase = 'choice'");
        yield* purgeReplicaDerivedData(tx);
        yield* storeOfflineLimits(tx, offlineLimits);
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
    await this.journal.save({ ...intent, expiredSession, scrubbed: true, personalScrubbed: true, inkScrubbed: true, documentScrubbed: true });
  }

  async confirmation(show: boolean) {
    const intent = show ? await this.reconcile() : await this.journal.load();
    if (show && intent?.locked) return;
    if (intent?.phase === (show ? "choice" : "confirm")) await this.journal.save({ ...intent, phase: show ? "confirm" : "choice" });
  }

  async discard() {
    const intent = await this.journal.load();
    if (intent?.phase !== "confirm") throw new Error("Confirm discarding unsent work first.");
    if ((await this.reconcile())?.phase !== "confirm") return false;
    await this.journal.save({ ...intent, phase: "discard" });
    return this.finish();
  }

  /**
   * Whether an export has anything to offer besides locked work. It takes the export's own path up to the share sheet,
   * so that both always agree.
   */
  async hasExportableWork(): Promise<boolean> {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice") return false;
    let offered = false;
    await this.sharePendingWork(
      async () => {
        offered = true;
        return false;
      },
      String,
      false,
      intent.reason,
    );
    return offered;
  }

  /** `onResult` is never called for a share sheet the person closed. */
  async export(share: ShareRecovery, summary: (count: number) => string, onResult?: (result: ExportResult) => void) {
    const intent = await this.journal.load();
    if (intent?.phase !== "choice") return false;
    if (!scrubbed(intent)) await this.prepareChoice(intent);
    const { shared, canPurge, result } = await this.sharePendingWork(share, summary, false, intent.reason);
    if (result) onResult?.(result);
    if (shared && canPurge) {
      await this.journal.save({ ...intent, phase: "discard" });
      await this.finish();
    }
    return shared;
  }

  /**
   * Export before an account deletion is sent, without removing anything. With `onResult`, an export with no work in it
   * is reported there and not shared. It is never called for a share sheet the person closed.
   */
  async exportBeforeDeletion(share: ShareRecovery, summary: (count: number) => string, onResult?: (result: ExportResult) => void) {
    const { shared, result } = await this.sharePendingWork(share, summary, true, undefined, !!onResult);
    if (result) onResult?.(result);
    return shared;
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
    let unread: ReplicaError | undefined;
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
      unread = error;
    }
    if (!(await this.manager.hasQuarantine(this.identity))) {
      // Damage that wasn't set aside for recovery leaves nothing to read the locks from. That is no answer.
      if (unread) throw unread;
      return false;
    }
    // The active copy holds the account lease. Keep the parked image until it can be checked.
    if (active) return true;
    const salvage = await this.manager.salvageQuarantined(this.identity);
    return quarantinedDocumentsLocked(salvage) || quarantinedEditsLocked(salvage, reason) || quarantinedRecoveryFiles(salvage, reason).locked;
  }

  private async sharePendingWork(
    share: ShareRecovery,
    summary: (count: number) => string,
    includeUpdatesInCount = false,
    reason?: AccountRecoveryReason,
    /** Report an export with nothing in it, even when nothing is left out either. */
    skipEmpty = false,
  ): Promise<{ shared: boolean; canPurge: boolean; result?: ExportResult }> {
    let data;
    let coverExport: ReturnType<typeof coverAttachmentExport>;
    let pdfExport: ReturnType<typeof pdfAttachmentExport>;
    let fileCells: ReturnType<typeof fileCellExport>;
    let commentFiles: ReturnType<typeof commentFileExport>;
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
      for (const { hash } of [...data.coverDrafts, ...filePages.map(({ file }) => file), ...data.fileCells, ...data.commentFiles]) {
        const path = await replica.originalPath(hash).catch((error: unknown) => {
          // One file that can't be reached must not hold back the rest of the work.
          if (error instanceof ReplicaError && (error.code === "file-io" || error.code === "inaccessible")) return null;
          throw error;
        });
        if (path) paths.set(hash, path);
      }
      coverExport = coverAttachmentExport(data.coverDrafts, paths);
      pdfExport = pdfAttachmentExport(filePages, paths);
      fileCells = fileCellExport(data.fileCells, paths);
      commentFiles = commentFileExport(data.commentFiles, paths);
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== "corrupt") throw error;
      const recovered = await this.manager.salvageQuarantined(this.identity);
      const filePages = quarantinedRecoveryFiles(recovered, reason);
      const editLock = quarantinedEditsLocked(recovered, reason);
      const ink = editLock ? { fields: {}, count: 0, unreadable: [] } : withoutHeldFileInk(salvageInkExport(recovered), filePages);
      // While the edits are locked, not even their tables are named.
      const work = editLock ? undefined : recovered.featureWork;
      const { commands, whole: wholeCommands } = salvagedCommands(work?.R02?.sync_outbox);
      const { captures, whole: wholeCaptures } = salvagedCaptures(work?.R05?.capture_queue);
      const coverRows = work?.R02?.page_cover_drafts;
      const coverDrafts = (coverRows?.rows ?? []).flatMap((row) =>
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
      const cellRows = work?.D02?.database_file_uploads;
      const cells = fileCellExport(
        (cellRows?.rows ?? []).flatMap((row) =>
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
      const commentRows = work?.D02?.comment_uploads;
      const comments = commentFileExport(
        (commentRows?.rows ?? []).flatMap((row) =>
          ["id", "page_id", "hash", "filename", "media_type"].every((key) => typeof row[key] === "string") &&
          typeof row.size === "number" &&
          (row.command_id === null || typeof row.command_id === "string")
            ? [row as CommentFileExportRow]
            : [],
        ),
        paths,
      );
      const changeRows = work?.D02?.database_file_changes;
      const fileChanges = (changeRows?.rows ?? []).flatMap((row) =>
        ["id", "database_id", "row_id", "file_id", "row_title", "filename"].every((key) => typeof row[key] === "string") &&
        (row.new_name === null || typeof row.new_name === "string")
          ? [row as FileChangeRow]
          : [],
      );
      const unreadable: string[] = [...recovered.unreadable, ...ink.unreadable];
      if (!wholeCommands) unreadable.push("sync_outbox");
      if (!wholeCaptures) unreadable.push("capture_queue");
      // An attachment whose record is damaged can't even be listed.
      if (damaged(coverRows) || coverDrafts.length !== (coverRows?.rows.length ?? 0)) unreadable.push("page_cover_drafts");
      if (damaged(cellRows) || cells.metadata.length !== (cellRows?.rows.length ?? 0)) unreadable.push("database_file_uploads");
      if (damaged(commentRows) || comments.metadata.length !== (commentRows?.rows.length ?? 0)) unreadable.push("comment_uploads");
      if (damaged(changeRows) || fileChanges.length !== (changeRows?.rows.length ?? 0)) unreadable.push("database_file_changes");
      if (recovered.authoredStages.length) unreadable.push(unfinishedFiles);
      const otherTables = Object.entries(recovered.featureWork).flatMap(([owner, tables]) => (exportedWork.includes(owner) ? [] : Object.values(tables)));
      if (otherTables.some((table) => table.rows.length || damaged(table))) unreadable.push(otherWork);
      const locked = editLock || filePages.locked || quarantinedDocumentsLocked(recovered);
      if ((locked || skipEmpty || unreadable.length) && !commands.length && !captures.length && !ink.count &&
          !covers.metadata.length && !pdfs.metadata.length && !cells.metadata.length && !comments.metadata.length && !fileChanges.length)
        return { shared: false, canPurge: false, result: unreadable.length ? "withheld" : "empty" };
      const { shared, complete } = await shareExport(
        share,
        summary(commands.length + ink.count + captures.length + pdfs.metadata.length + cells.count + comments.count + fileChanges.length),
        {
          commands,
          ...ink.fields,
          documentUpdates: [],
          ...(captures.length && { captures }),
          ...(fileChanges.length && { fileChanges: fileChangeExport(fileChanges) }),
          unreadable,
        },
        { coverDrafts: covers, filePages: pdfs, fileCells: cells, commentFiles: comments },
        unreadable,
      );
      return { shared: complete, canPurge: false, ...(shared && { result: locked || !complete ? "incomplete" : "exported" }) };
    }
    const commands = data.entries.map(({ command, effect, state, reason }) => ({ command, effect, state, reason }));
    const documentUpdates = data.updates.map(({ page_id, operation_id, bytes }) => ({
      pageId: page_id,
      operationId: operation_id,
      updateBase64url: base64url(bytes),
    }));
    const { captures, filePages, fileChanges } = data;
    const ink = filePages ? withoutHeldFileInk(data.ink, filePages) : data.ink;
    // Kept files are listed even when their refused cell edit is not, so look at the list and not at their count.
    const offered = !!(commands.length || ink.count || captures.length || fileCells.metadata.length || commentFiles.metadata.length || pdfExport.metadata.length || documentUpdates.length || fileChanges.length);
    const locked = data.editsLocked || !!filePages?.locked;
    const unreadable = [...ink.unreadable, ...(await this.leftOut(replica))];
    // A locked record is why its upload isn't listed. Otherwise a file is kept that no record names.
    const listed = new Set([...data.coverDrafts, ...data.fileCells, ...data.commentFiles, ...(filePages?.files.map(({ file }) => file.file) ?? [])].map(({ hash }) => hash));
    const unlisted = !locked && data.uploadHashes.some((hash) => !listed.has(hash));
    const quarantined = await this.manager.hasQuarantine(this.identity);
    // A quarantined copy can't be read while this one is open, so `heldWork` counts it as locked. Do the same here.
    if (!offered && (quarantined || locked || skipEmpty || unlisted || unreadable.length))
      return { shared: false, canPurge: false, result: unlisted || unreadable.length ? "withheld" : "empty" };
    if (quarantined) unreadable.push("quarantine");
    const stillAuthorized = offered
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
              commentFiles: new Set((yield* tx.all<CommentFileExportRow>(readCommentFiles)).map(({ id }) => id)),
              fileChanges: new Set((yield* tx.all<{ id: string }>(`SELECT id FROM database_file_changes WHERE ${visibleFileChange}`)).map(({ id }) => id)),
            };
          });
          return data.entries.every(({ id }) => current.edits.has(id)) &&
            captures.every(({ id }) => current.captures.has(id)) &&
            data.fileCells.every(({ id }) => current.fileCells.has(id)) &&
            data.commentFiles.every(({ id }) => current.commentFiles.has(id)) &&
            fileChanges.every(({ id }) => current.fileChanges.has(id)) &&
            data.updates.every(({ page_id }) => current.documents.has(page_id)) &&
            (!ink.count || JSON.stringify(current.ink) === JSON.stringify(data.ink.fields)) &&
            (!filePages?.files.length || (await filesStillShareable(replica, filePages, reason) && filePages.allowed()));
        }
      : undefined;
    if (stillAuthorized && !(await stillAuthorized())) return { shared: false, canPurge: false };
    const { shared, complete } = await shareExport(
      share,
      summary(
        commands.length + ink.count + captures.length + pdfExport.metadata.length + fileCells.count + commentFiles.count + fileChanges.length + (includeUpdatesInCount ? documentUpdates.length : 0),
      ),
      {
        commands,
        ...ink.fields,
        documentUpdates,
        ...(captures.length && { captures }),
        ...(fileChanges.length && { fileChanges: fileChangeExport(fileChanges) }),
      },
      { coverDrafts: coverExport, filePages: pdfExport, fileCells, commentFiles },
      unreadable,
      stillAuthorized,
      unlisted,
    );
    // What the export leaves out can also have arrived while the share sheet was open.
    const whole = complete && !(await this.leftOut(replica)).length;
    // A copy of ink isn't permission to discard it. Also check the live
    // guards after the share sheet closes, in case more work arrived.
    const canPurge =
      whole &&
      !includeUpdatesInCount &&
      !locked &&
      !ink.count &&
      !data.pendingUploads &&
      !(await this.manager.hasOtherUnsentWork(replica, "R02", "R05"));
    return { shared: whole, canPurge, ...(shared && { result: whole && !locked ? "exported" : "incomplete" }) };
  }

  /**
   * The unsent work here that an export only names as missing, never which or how much. The bytes of an unfinished file
   * were not checked, and nothing says where it was going.
   */
  private async leftOut(replica: Replica) {
    return [
      ...((await replica.hasAuthoredStaging()) ? [unfinishedFiles] : []),
      ...((await this.manager.hasOtherUnsentWork(replica, ...exportedWork)) ? [otherWork] : []),
    ];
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
    ...Object.values(salvage.featureWork).flatMap((work) => [work?.surface_ink_ops, work?.file_ink_commands, work?.database_file_uploads, work?.database_file_changes, work?.comment_uploads]),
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
    const unsent = new Set((yield* tx.all<{ id: string }>(`SELECT id FROM sync_outbox WHERE ${unsentCommand}`)).map(({ id }) => id));
    const entries = (yield* readOutbox(tx, true, undefined, !includeFiles)).filter(({ id }) => unsent.has(id));
    const updates = yield* readShareableDocumentUpdates(tx);
    const uploads = yield* tx.all<{ hash: string }>("SELECT hash FROM replica_blob_holds WHERE reason = 'pending_upload'");
    const editsLocked = (yield* hasDocumentEditHolds(tx)) || (includeFiles && (yield* hasHeldEdits(tx)));
    const coverDrafts = includeFiles
      ? (yield* tx.all<CoverExportRow>("SELECT command_id, hash, size, filename, content_type FROM page_cover_drafts WHERE hash IS NOT NULL"))
          .filter(({ command_id }) => entries.some(({ id }) => id === command_id))
      : [];
    const filePages = includeFiles ? yield* readRecoveryFiles(tx, replica, includeFiles.reason) : undefined;
    const fileCells = includeFiles ? yield* tx.all<FileCellExportRow>(
      `SELECT ${fileCellColumns} FROM database_file_uploads WHERE ${visibleFileCell("database_file_uploads")} ORDER BY rowid`,
    ) : [];
    const commentFiles = includeFiles ? yield* tx.all<CommentFileExportRow>(readCommentFiles) : [];
    const fileChanges = includeFiles
      ? yield* tx.all<FileChangeRow>(`SELECT ${fileChangeColumns} FROM database_file_changes WHERE ${visibleFileChange} ORDER BY rowid`)
      : [];
    const ink = yield* readInk(tx);
    return { entries, updates, ink, captures: yield* readCaptures(tx, !includeFiles),
      pendingUploads: uploads.length, uploadHashes: uploads.map(({ hash }) => hash), coverDrafts, filePages, fileCells, commentFiles, fileChanges, editsLocked };
  });
}

/**
 * Shares the work with its attachments. An entry names its separate file only if that file goes with it. `complete` is
 * whether the person shared it with every file, and with nothing in `unreadable`: what it can't carry or read.
 */
async function shareExport(
  share: ShareRecovery,
  summary: string,
  work: object,
  attachments: Record<string, { metadata: readonly { separateFile: string | null }[]; files: readonly RecoveryFile[] }>,
  unreadable: readonly string[],
  stillAuthorized?: () => Promise<boolean>,
  /** A kept file is in none of the lists. */
  unlisted = false,
) {
  const lists = Object.entries(attachments).filter(([, { metadata }]) => metadata.length);
  const missing = unlisted || lists.some(([, { metadata }]) => metadata.some(({ separateFile }) => !separateFile));
  const contentWithout = (names: ReadonlySet<string>) => {
    const lacking = [...unreadable, ...(missing || names.size ? ["attachments"] : [])];
    const listed = lists.map(([list, { metadata }]) => [
      list,
      metadata.map((entry) => (entry.separateFile && names.has(entry.separateFile) ? { ...entry, separateFile: null } : entry)),
    ]);
    const data = { version: 1, ...work, ...(lacking.length && { unreadable: lacking }), ...Object.fromEntries(listed) };
    return summary + "\n\n" + JSON.stringify(data, null, 2) + "\n";
  };
  const files = lists.flatMap(([, entry]) => entry.files);
  const result = await share(contentWithout(new Set()), files, stillAuthorized, contentWithout);
  return { shared: !!result, complete: result === true && !missing && !unreadable.length };
}
