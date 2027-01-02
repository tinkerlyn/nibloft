import { invalidateDraftTarget } from "../../teams/recovery/journal";
import { editHeld, holdEdit, pageDeadlineCheck, pendingAccessChange } from "../../policy/pending";
import { canCreatePage } from "../../sidebar/creationAccess";
import { fileRow, type Destination } from "../../file/create";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { ConnectionError } from "../../connection/errors";
import { fileDeadlineCheck } from "../../policy/file-access";
import { activeFileInk, activeSurfaceInk, inkGrant, inkInvalidated, purgeInk, type InkGrant } from "./cache";

const authority = new Set(["sync_catalog", "sync_frames", "sync_recovery", "database_frames", "database_selections", "sync_outbox", "file_page_outbox", "ink_access", pendingAccessChange]);
const dispatchTables = new Set([...authority, "ink_sources", "ink_recovery", "file_ink_commands", "file_ink_reads", "surface_ink_ops"]);

function* pendingPdfCreation(tx: ReadTransaction, pageId: string): Task<boolean> {
  return !!(yield* tx.all("SELECT 1 FROM file_page_outbox WHERE intent->>'localPageId' = ? LIMIT 1", [pageId])).length;
}

function* localSurfaceGrant(tx: ReadTransaction, id: string): Task<InkGrant | undefined> {
  const [local] = yield* tx.all<InkGrant & { workspaceId: string; parentId: string; database: number; values: string | null; links: string | null }>(
    `SELECT o.session, o.generation, o.command->>'$.payload.pageType' AS type,
       NULL AS source, NULL AS selection, NULL AS registration, NULL AS fence,
       coalesce(o.command->>'$.payload.workspaceId', f.frame->>'workspaceId') AS workspaceId,
       coalesce(o.command->>'$.payload.parentId', o.command->>'$.payload.databaseId') AS parentId,
       o.command->>'type' = 'row.create' AS [database],
       o.command->'$.payload.values' AS [values], o.command->'$.payload.links' AS links
     FROM sync_outbox o JOIN sync_catalog c ON c.session = o.session AND c.watermark->>'incarnation' = o.generation
     JOIN surface_ink_heads h ON h.page_id = ?
     LEFT JOIN sync_frames f ON f.key = 'page:' || (o.command->>'$.payload.databaseId')
     WHERE o.command->>'$.payload.id' = h.page_id AND o.command->>'type' IN ('page.create','row.create')
       AND o.state IN ('queued','sent','applied') AND c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND h.manifest->>'seq' = 0 AND h.manifest->>'pageType' = o.command->>'$.payload.pageType'`, [id],
  );
  const cells = (json: string | null) => (json === null ? undefined : (JSON.parse(json) as Record<string, string[]>));
  if (local && (yield* canCreatePage(tx, local, local.database ? { values: cells(local.values), links: cells(local.links) } : undefined))) return local;
}

export function* localPdf(tx: ReadTransaction, replica: Replica, id: string): Task<(InkGrant & { hash: string; permitted: () => boolean }) | undefined> {
  const [local] = yield* tx.all<InkGrant & { hash: string; workspaceId: string; parentId: string; database: number; destination: string }>(
    `SELECT c.session, p.generation, 'file' AS type, p.intent->>'$.file.hash' AS hash,
       NULL AS source, NULL AS selection, NULL AS registration, NULL AS fence,
       p.intent->>'$.destination.workspaceId' AS workspaceId,
       coalesce(p.intent->>'$.destination.databaseId', p.intent->>'$.destination.parentId') AS parentId,
       p.intent->>'$.destination.databaseId' IS NOT NULL AS [database], p.intent->'$.destination' AS destination
     FROM file_page_outbox p JOIN sync_catalog c ON c.watermark->>'incarnation' = p.generation
     WHERE p.intent->>'localPageId' = ? AND p.failure IS NULL
       AND c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)`, [id],
  );
  if (!local || !(yield* canCreatePage(tx, local, fileRow(JSON.parse(local.destination) as Destination)))) return;
  const permitted = yield* fileDeadlineCheck(tx, replica, { ...local, databaseId: local.database ? local.parentId : undefined }, local.session);
  if (permitted()) return { ...local, permitted };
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
  private grant?: InkGrant & { permitted?: () => boolean };
  private detach?: () => void;
  private ended = false;
  /** This page's unsent ink is locked. The page shows what the server has, read-only, until the lock ends and an engine opens it again. */
  locked = false;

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
    return !!this.grant && !this.retired && !this.replica.restoredFromBackup && this.grant.permitted?.() !== false;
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
    const { pageId, kind, replica } = this;
    const state = await this.replica.readSnapshot(function* (tx) {
      const active = (yield* tx.all(
        `SELECT 1 FROM surface_ink_ops WHERE page_id = ? AND ${activeSurfaceInk}
         UNION ALL SELECT 1 FROM file_ink_commands WHERE page_id = ? AND ${activeFileInk} LIMIT 1`,
        [pageId, pageId],
      )).length > 0;
      const locked = yield* editHeld(tx, "ink", pageId);
      const local = kind === "file" && (yield* pendingPdfCreation(tx, pageId));
      // A page only this iPad has is unsent work itself.
      if (locked && local) return;
      const grant = local ? yield* localPdf(tx, replica, pageId) :
        (yield* inkGrant(tx, pageId)) ?? (kind === "surface" && !locked ? yield* localSurfaceGrant(tx, pageId) : undefined);
      if (!grant || !(kind === "file" ? grant.type === "file" : grant.type === "notebook" || grant.type === "whiteboard")) return;
      const permitted = yield* pageDeadlineCheck(tx, replica, pageId, grant.session, grant.source ?? undefined);
      if (active && !permitted()) return;
      const filePermitted = "permitted" in grant ? grant.permitted as () => boolean : undefined;
      return { locked, grant: { ...grant, permitted: () => (!active || permitted()) && filePermitted?.() !== false }, value: yield* work(tx) };
    });
    if (this.retired || this.replica.isCommitting(authority)) throw new Error("Ink access changed. Reopen this page.");
    this.grant = state?.grant;
    this.locked = !!state?.locked;
    if (this.available) return state?.value;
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
    // Nothing joins the locked ink. A page locked only since this engine read it keeps the gesture, locked (below).
    if (this.locked) throw new Error("Ink is unavailable. Reopen this page.");
    const { pageId, kind, grant, replica } = this;
    const permitted = await replica.readSnapshot((tx) => pageDeadlineCheck(tx, replica, pageId, grant?.session, grant?.source ?? undefined));
    if (!permitted()) throw new Error("Ink is unavailable. Reopen this page.");
    let purged = false;
    const detach = this.replica.subscribe(({ changes }) => {
      purged ||= changes.some(({ table, key }) => table === "ink_purge" && (key === undefined || key === pageId));
    });
    try {
      const { sequences, attached } = await this.replica.write(function* (tx) {
        const held = !permitted() || (yield* editHeld(tx, "ink", pageId));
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
        const attached = !held && !purged && !!match.length;
        if (!attached) {
          if (held) yield* holdEdit(tx, "ink", pageId);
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
    const { grant, pageId, check, replica } = this;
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
        if (yield* editHeld(tx, "ink", pageId)) throw new Error("Ink is unavailable. Reopen this page.");
        yield* checkPending(tx, ids);
        const permitted = yield* pageDeadlineCheck(tx, replica, pageId, current.session, current.source ?? undefined, true);
        return () => {
          check();
          if (!permitted()) throw new Error("Ink is unavailable. Reopen this page.");
        };
      }, dispatchTables);
    };
  }

  async write<T>(work: (tx: WriteTransaction) => Task<T>, pending?: readonly string[]): Promise<T> {
    this.check();
    const { grant, pageId, check } = this;
    const checkPending = this.checkPending.bind(this);
    const result = await this.replica.write(function* (tx) {
      check();
      if (pending && (yield* editHeld(tx, "ink", pageId))) throw new Error("Ink is unavailable. Reopen this page.");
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

  async holdRefusedWrite(error: unknown) {
    if (error instanceof ConnectionError && ["forbidden", "not_found", "guest_forbidden"].includes(error.details.serverCode ?? "")) {
      await this.hold();
    }
  }

  async hold(record?: (tx: WriteTransaction) => Task<void>) {
    const pageId = this.pageId;
    if (!this.replica.closeSignal.aborted) await this.replica.write(function* (tx) {
      if (record) yield* record(tx);
      if ((yield* tx.all(
        "SELECT 1 FROM surface_ink_ops WHERE page_id = ? UNION ALL SELECT 1 FROM file_ink_commands WHERE page_id = ? LIMIT 1",
        [pageId, pageId],
      )).length) yield* holdEdit(tx, "ink", pageId);
    });
    this.retire();
  }

  // A changed physical target is a new cache, even under the same page ID.
  async replaced(): Promise<never> {
    const id = this.pageId;
    await this.write(function* (tx) {
      yield* invalidateDraftTarget(tx, id);
      yield* purgeInk(tx, id);
    });
    throw new Error("Ink target changed. Reopen this page.");
  }
}
