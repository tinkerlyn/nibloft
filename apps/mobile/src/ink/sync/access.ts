import { canCreatePage } from "../../sidebar/creationAccess";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { activeFileInk, activeSurfaceInk, inkGrant, inkInvalidated, purgeInk, type InkGrant } from "./cache";

const authority = new Set(["sync_catalog", "sync_frames", "sync_recovery", "database_frames", "database_selections", "sync_outbox", "file_page_outbox", "ink_access"]);
const dispatchTables = new Set([...authority, "ink_sources", "ink_recovery", "file_ink_commands", "file_ink_reads", "surface_ink_ops"]);

function* pendingPdfCreation(tx: ReadTransaction, pageId: string): Task<boolean> {
  return !!(yield* tx.all("SELECT 1 FROM file_page_outbox WHERE intent->>'localPageId' = ? LIMIT 1", [pageId])).length;
}

function* localSurfaceGrant(tx: ReadTransaction, id: string): Task<InkGrant | undefined> {
  const [local] = yield* tx.all<InkGrant & { workspaceId: string; parentId: string; database: number }>(
    `SELECT o.session, o.generation, o.command->>'$.payload.pageType' AS type,
       NULL AS source, NULL AS selection, NULL AS registration, NULL AS fence,
       coalesce(o.command->>'$.payload.workspaceId', f.frame->>'workspaceId') AS workspaceId,
       coalesce(o.command->>'$.payload.parentId', o.command->>'$.payload.databaseId') AS parentId,
       o.command->>'type' = 'row.create' AS [database]
     FROM sync_outbox o JOIN sync_catalog c ON c.session = o.session AND c.watermark->>'incarnation' = o.generation
     JOIN surface_ink_heads h ON h.page_id = ?
     LEFT JOIN sync_frames f ON f.key = 'page:' || (o.command->>'$.payload.databaseId')
     WHERE o.command->>'$.payload.id' = h.page_id AND o.command->>'type' IN ('page.create','row.create')
       AND o.state IN ('queued','sent','applied') AND c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND h.manifest->>'seq' = 0 AND h.manifest->>'pageType' = o.command->>'$.payload.pageType'`, [id],
  );
  if (local && (yield* canCreatePage(tx, local, !!local.database))) return local;
}

export function* localPdf(tx: ReadTransaction, id: string): Task<(InkGrant & { hash: string }) | undefined> {
  const [local] = yield* tx.all<InkGrant & { hash: string; workspaceId: string; parentId: string; database: number }>(
    `SELECT c.session, p.generation, 'file' AS type, p.intent->>'$.file.hash' AS hash,
       NULL AS source, NULL AS selection, NULL AS registration, NULL AS fence,
       p.intent->>'$.destination.workspaceId' AS workspaceId,
       coalesce(p.intent->>'$.destination.databaseId', p.intent->>'$.destination.parentId') AS parentId,
       p.intent->>'$.destination.databaseId' IS NOT NULL AS [database]
     FROM file_page_outbox p JOIN sync_catalog c ON c.watermark->>'incarnation' = p.generation
     WHERE p.intent->>'localPageId' = ? AND p.failure IS NULL
       AND c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)`, [id],
  );
  if (local && (yield* canCreatePage(tx, local, !!local.database))) return local;
}

function sameGrant(a: InkGrant, b: InkGrant) {
  return (
    a.session === b.session &&
    a.generation === b.generation &&
    a.type === b.type &&
    a.source === b.source &&
    a.selection === b.selection &&
    a.registration === b.registration &&
    a.fence === b.fence
  );
}

/** One engine belongs to one uninterrupted grant. Once retired, even a
 * detached canvas or a response from an earlier request cannot reuse it. */
export class InkAccess {
  private grant?: InkGrant;
  private detach?: () => void;
  private ended = false;

  get retired() {
    return this.ended;
  }

  constructor(
    private replica: Replica,
    private pageId: string,
    private kind: "file" | "surface",
    private clear: () => void,
    invalidateFile?: () => void,
  ) {
    this.detach = replica.subscribe(({ changes }) => {
      let staleFile = false;
      for (const { table, key } of changes) {
        if (
          invalidateFile &&
          ((table === "download_assets" && (!key || key === pageId)) ||
            (table === "download_pages" && (key === "unavailable" || key === "unavailable:" + pageId)))
        )
          staleFile = true;
        if (inkInvalidated({ table, key }, pageId)) return this.retire();
        if (table === "sync_recovery") return this.retire();
        if (this.grant?.source === null) continue;
        if (table === "sync_frames" && key === "page:" + pageId) return this.retire();
        if (table === "sync_catalog" && key === "reset") return this.retire();
        if (table === "database_selections" && (!key || !this.grant || key === JSON.stringify(["unavailable", this.grant.selection]))) return this.retire();
      }
      if (staleFile) invalidateFile?.();
    });
    replica.closeSignal.addEventListener("abort", this.retire, { once: true });
  }

  retire = () => {
    if (this.retired) return;
    this.ended = true;
    this.detach?.();
    this.replica.closeSignal.removeEventListener("abort", this.retire);
    this.clear();
  };

  get type() {
    return this.grant?.type;
  }

  get generation() {
    return this.grant?.generation;
  }

  get available() {
    return !!this.grant && !this.retired && !this.replica.restoredFromBackup;
  }

  check = () => {
    if (!this.available) throw new Error("Ink is unavailable. Reopen this page.");
  };

  confirmed() {
    const { pageId, kind } = this;
    return this.replica.readSnapshot(function* (tx) {
      // The new catalog page can arrive before the upload receipt binds its
      // ink checkpoint to the server's attachment ID in the same commit.
      if (kind === "file" && (yield* pendingPdfCreation(tx, pageId))) return;
      return yield* inkGrant(tx, pageId);
    });
  }

  checkRequest() {
    this.check();
    if (this.replica.isCommitting(authority)) throw new Error("Ink access is changing. Try again.");
  }

  async read<T>(work: (tx: ReadTransaction) => Task<T>): Promise<T | undefined> {
    if (this.retired || this.replica.restoredFromBackup) return;
    const { pageId, kind } = this;
    const state = await this.replica.readSnapshot(function* (tx) {
      const grant = (yield* inkGrant(tx, pageId)) ?? (kind === "surface" ? yield* localSurfaceGrant(tx, pageId) : yield* localPdf(tx, pageId));
      if (!grant || !(kind === "file" ? grant.type === "file" : grant.type === "notebook" || grant.type === "whiteboard")) return;
      return { grant, value: yield* work(tx) };
    });
    if (this.retired || this.replica.isCommitting(authority)) throw new Error("Ink access changed. Reopen this page.");
    this.grant = state?.grant;
    return state?.value;
  }

  // Admission belongs to this replica. Its FIFO drains accepted writes even
  // during close. A lock retires readers immediately, but cannot undo a
  // gesture. If a purge won the writer first, retain only the authored rows
  // and their original target, never attach them to a later grant.
  async journal(
    target: { incarnation: string; generation: number } | { incarnation: string; fileId: string; sha256: string },
    work: (tx: WriteTransaction) => Task<number[]>,
  ) {
    this.check();
    const { pageId, kind } = this;
    let purged = false;
    const detach = this.replica.subscribe(({ changes }) => {
      purged ||= changes.some(({ table, key }) => table === "ink_purge" && (key === undefined || key === pageId));
    });
    try {
      const { sequences, attached } = await this.replica.write(function* (tx) {
        const match =
          "fileId" in target
            ? yield* tx.all("SELECT 1 FROM file_ink_reads WHERE page_id = ? AND incarnation = ? AND (file_id = ? OR ? = page_id) AND file_sha256 = ?", [
                pageId,
                target.incarnation,
                target.fileId,
                target.fileId,
                target.sha256,
              ])
            : yield* tx.all(
                `SELECT 1 FROM surface_ink_heads WHERE page_id = ?
              AND manifest->>'$.epoch.incarnation' = ? AND manifest->>'$.epoch.generation' = ?`,
                [pageId, target.incarnation, target.generation],
              );
        const sequences = yield* work(tx);
        const attached = !purged && !!match.length;
        if (!attached) {
          for (const sequence of sequences)
            yield* tx.run({ table: "ink_recovery", key: pageId }, "INSERT INTO ink_recovery VALUES (?, ?, ?, ?)", [
              kind,
              sequence,
              pageId,
              JSON.stringify(target),
            ]);
        }
        return { sequences, attached };
      });
      if (!attached) this.retire();
      return sequences;
    } finally {
      detach();
    }
  }

  private *checkPending(tx: ReadTransaction, ids: readonly string[]): Task<void> {
    const [journal, id, active] = this.kind === "file" ? ["file_ink_commands", "id", activeFileInk] : ["surface_ink_ops", "op_id", activeSurfaceInk];
    const [row] = yield* tx.all<{ count: number }>(
      `SELECT count(*) AS count FROM ${journal} WHERE page_id = ? AND state = 'queued' AND ${active}
       AND ${id} IN (SELECT value FROM json_each(?))`,
      [this.pageId, JSON.stringify(ids)],
    );
    if (row?.count !== ids.length) throw new Error("Ink is no longer queued.");
  }

  // The connection can wait for credentials and can retry a rejected credential.
  // Check the durable batch at each dispatch, including after an overlapping commit.
  beforeSend(ids: readonly string[], file?: { id: string; sha256: string }) {
    const { grant, pageId, check } = this;
    const checkPending = this.checkPending.bind(this);
    return () => {
      check();
      return this.replica.prepareDispatch(function* (tx) {
        const current = yield* inkGrant(tx, pageId);
        if (!current || !grant || !sameGrant(current, grant)) throw new Error("Ink access changed. Reopen this page.");
        if (file && ((yield* pendingPdfCreation(tx, pageId)) || !(yield* tx.all(
          "SELECT 1 FROM file_ink_reads WHERE page_id = ? AND incarnation = ? AND file_id = ? AND file_sha256 = ?",
          [pageId, current.generation, file.id, file.sha256],
        )).length)) throw new Error("The PDF attachment is changing.");
        yield* checkPending(tx, ids);
        return check;
      }, dispatchTables);
    };
  }

  async write<T>(work: (tx: WriteTransaction) => Task<T>, pending?: readonly string[]): Promise<T> {
    this.check();
    const { grant, pageId, check } = this;
    const checkPending = this.checkPending.bind(this);
    const result = await this.replica.write(function* (tx) {
      check();
      const current = yield* inkGrant(tx, pageId);
      if (!current || !grant || !sameGrant(current, grant)) throw new Error("Ink access changed. Reopen this page.");
      if (pending) yield* checkPending(tx, pending);
      guardCommit(tx, () => {
        check();
      });
      if (current.source) yield* tx.run({ table: "ink_sources", key: pageId }, "INSERT OR IGNORE INTO ink_sources VALUES (?, ?)", [pageId, current.source]);
      return yield* work(tx);
    });
    this.check();
    return result;
  }

  // A changed physical target is a new cache, even under the same page ID.
  async replaced(): Promise<never> {
    const id = this.pageId;
    await this.write((tx) => purgeInk(tx, id));
    throw new Error("Ink target changed. Reopen this page.");
  }
}
