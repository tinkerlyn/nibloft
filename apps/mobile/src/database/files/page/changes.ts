import { ConnectionError } from "../../../connection/errors";
import { fileCellPermission, holdEdit, listedSpace, visibleFileChange } from "../../../policy/pending";
import { FILENAME_MAX, type PageFile, type PageFiles } from "../../../reuse/page-files";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../../storage";
import { guardCommit } from "../../../storage/transaction";
import { readCatalogState } from "../../../sync/catalog";
import { recoveryLocked } from "../../../sync/outbox";
import { frameKey, readableProjection } from "../../model/replica";
import { selectionKey } from "../../model/selection";
import { creationPending } from "../uploads";
import type { DatabaseSelection } from "../../model";
import { editPageFiles, fileChangesTable, forgetPageFiles, hasPageFiles, keepPageFiles, pageFilesTable, readPageFiles } from "./store";
import type { PageFilesWire } from "./wire";

export type PageFilesTarget = { selection: DatabaseSelection; rowId: string; rowTitle: string };
/** `in_text`, `in_other_text`: the server asks whether the file may go although a text shows it. */
export type FileChangeReason = "in_text" | "in_other_text" | "no_permission" | "row_unavailable" | "file_gone" | "locked" | "refused";
type Row = {
  id: string;
  selection: string;
  database_id: string;
  row_id: string;
  file_id: string;
  row_title: string;
  filename: string;
  new_name: string | null;
  used: number;
  request: string;
  failure: FileChangeReason | null;
  attempts: number;
  retry_at: number;
};
export type RefusedFileChange = {
  id: string;
  rowId: string;
  fileId: string;
  rowTitle: string;
  filename: string;
  /** Absent: it was to be deleted. */
  newName?: string;
  reason: FileChangeReason;
};
/** The list as the section shows it: what the server said, with the changes made here that it has not confirmed. */
export type ShownPageFiles = {
  /** Undefined: never read on this iPad. */
  files?: (PageFile & { waiting: boolean })[];
  canEdit?: boolean;
  /** New names of files that are themselves still waiting to be uploaded, by their kept ids. */
  names: ReadonlyMap<string, string>;
  /** What the copy of the row says of its files now, and whether the kept list is from before that. */
  stamp: string | null;
  stale: boolean;
};

export type PageFileDependencies = {
  wire: PageFilesWire;
  context: () => Promise<{ session: string; generation: string } | undefined>;
  online: () => boolean;
  available: () => boolean;
  requestId: () => string;
  now?: () => number;
  schedule?: (at: number) => void;
};

const retryBase = 5_000;
const retryCeiling = 10 * 60_000;
/** The server keeps the results of online writes for 30 days, and refuses older ids. A change nobody has sent yet gets a new one. */
const requestLifetime = 24 * 60 * 60_000;
const issuedAt = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

const refusals: Partial<Record<string, FileChangeReason>> = { file_in_text: "in_text", file_in_other_text: "in_other_text" };

/** How the server or the way to it answered a change. `look`: whether the file or the item is gone, or only the right to change it. */
export function changeFailure(error: unknown): { retry: number } | { renew: true } | { look: true } | { refuse: FileChangeReason } {
  if (!(error instanceof ConnectionError)) return { retry: 0 };
  const { status, serverCode = "", retryAfterMs } = error.details;
  const asks = status === 409 ? refusals[serverCode] : undefined;
  if (asks) return { refuse: asks };
  if (serverCode === "idempotency_key_reused" || serverCode === "expired" || serverCode === "clock_skew") return { renew: true };
  if (status === 404) return { look: true };
  if (status === 423) return { refuse: "locked" };
  if (status === 403) return { refuse: "no_permission" };
  if (status === 400 || status === 413 || status === 422) return { refuse: "refused" };
  return { retry: retryAfterMs ?? 0 };
}

const toRefused = ({ id, row_id, file_id, row_title, filename, new_name, failure }: Row): RefusedFileChange => ({
  id,
  rowId: row_id,
  fileId: file_id,
  rowTitle: row_title,
  filename,
  ...(new_name !== null && { newName: new_name }),
  reason: failure!,
});

const cleanName = (name: string) => name.trim().slice(0, FILENAME_MAX);

/** Leaves the person's change of one file, in the place of an earlier one that was not confirmed. */
export function* queueFileChange(
  tx: WriteTransaction,
  target: { selection: string; databaseId: string; rowId: string; rowTitle: string },
  file: { id: string; filename: string },
  change: { newName: string } | { used: boolean },
  request: string,
): Task<void> {
  const newName = "newName" in change ? change.newName : null;
  yield* tx.run(
    { table: fileChangesTable, key: target.rowId },
    `INSERT INTO database_file_changes (id, selection, database_id, row_id, file_id, row_title, filename, new_name, used, request)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(row_id, file_id) DO UPDATE SET selection = excluded.selection, row_title = excluded.row_title, filename = excluded.filename,
       new_name = excluded.new_name, used = excluded.used, request = excluded.request, failure = NULL, attempts = 0, retry_at = 0`,
    [
      request,
      target.selection,
      target.databaseId,
      target.rowId,
      file.id,
      target.rowTitle,
      file.filename,
      newName,
      "used" in change && change.used ? 1 : 0,
      request,
    ],
  );
}

/**
 * The list of the section "Files" of items, and the renaming and deleting of these files. The list is the server's answer, asked for
 * when the section is on the screen and what the row's frame says of its files differs. Changes wait here until the server
 * confirms them, one request at a time.
 */
export class PageFileChanges {
  private work?: Promise<void>;
  private again = false;
  private controller?: AbortController;
  private readonly reading = new Map<string, Promise<void>>();
  /** How often this iPad has changed the list of an item: an answer from before that is not kept. */
  private readonly settled = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private readonly replica: Replica,
    private readonly deps: PageFileDependencies,
  ) {
    this.now = deps.now ?? Date.now;
  }

  subscribe = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === pageFilesTable || table === fileChangesTable || table === "database_frames")) listener();
    });

  /** Nothing, unless the item can be read here now. */
  async read({ selection, rowId }: Pick<PageFilesTarget, "selection" | "rowId">): Promise<ShownPageFiles | undefined> {
    if (!this.deps.available()) return;
    return this.replica.readSnapshot(function* (tx) {
      const frame = yield* rowFiles(tx, selection, rowId);
      if (!frame) {
        // Made here a moment ago: it has no files yet, and those added here are sent after it.
        const made = (yield* hasPageFiles(tx)) && (yield* readableProjection(tx, selectionKey(selection))) && (yield* creationPending(tx, rowId));
        return made ? { files: [], canEdit: true, names: new Map(), stamp: null, stale: false } : undefined;
      }
      const kept = yield* readPageFiles(tx, rowId);
      const changes = yield* tx.all<Row>(`SELECT * FROM database_file_changes WHERE row_id = ? AND failure IS NULL AND ${visibleFileChange}`, [rowId]);
      const byFile = new Map(changes.map((change) => [change.file_id, change]));
      const files = kept?.files.flatMap((file) => {
        const change = byFile.get(file.id);
        if (!change) return [{ ...file, waiting: false }];
        return change.new_name === null ? [] : [{ ...file, filename: change.new_name, waiting: true }];
      });
      const names = new Map(changes.flatMap(({ file_id, new_name }) => (new_name === null ? [] : [[file_id, new_name] as const])));
      return { files, canEdit: kept?.canEdit, names, stamp: frame.stamp, stale: !kept || kept.stamp !== frame.stamp };
    });
  }

  /** Asks the server for the list again. One request per item at a time. */
  refresh(target: Pick<PageFilesTarget, "selection" | "rowId">): Promise<void> {
    const { rowId } = target;
    let work = this.reading.get(rowId);
    if (!work) {
      work = this.fetch(target).finally(() => this.reading.delete(rowId));
      this.reading.set(rowId, work);
    }
    return work;
  }

  private async fetch({ selection, rowId }: Pick<PageFilesTarget, "selection" | "rowId">, signal?: AbortSignal): Promise<void> {
    const { replica, deps, settled, now } = this;
    if (!deps.available() || !deps.online()) return;
    const context = await deps.context();
    const before = await replica.readSnapshot((tx) => rowFiles(tx, selection, rowId));
    if (!context || !before) return;
    const changesBefore = settled.get(rowId);
    let list: PageFiles;
    try {
      list = await deps.wire.list(rowId, { signal });
    } catch (error) {
      if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404))
        await replica.write((tx) => forgetPageFiles(tx, rowId));
      throw error;
    }
    await replica.write(function* (tx) {
      // The item may have been taken away while the server was asked, or the account signed in again: nothing is kept then.
      const catalog = yield* readCatalogState(tx);
      if (!deps.available() || catalog?.session !== context.session || catalog.watermark.incarnation !== context.generation) return;
      if (!(yield* rowFiles(tx, selection, rowId))) return;
      // `before.stamp`: if a file changed meanwhile, the row's frame has another one soon, and the list is asked for again.
      if (settled.get(rowId) === changesBefore) yield* keepPageFiles(tx, rowId, selection.databaseId, { ...list, stamp: before.stamp }, now());
    });
  }

  /** Renames a file, or with `used` deletes it; `used` says that the person was told that a text shows it. */
  async change({ selection, rowId, rowTitle }: PageFilesTarget, file: { id: string; filename: string }, change: { newName: string } | { used: boolean }) {
    const { replica, deps } = this;
    if ("newName" in change) {
      change = { newName: cleanName(change.newName) };
      if (!change.newName) return;
    }
    const request = deps.requestId();
    await replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!deps.available() || (yield* recoveryLocked(tx)) || !catalog || catalog.reset || !(yield* rowFiles(tx, selection, rowId)))
        throw new ConnectionError("cancelled");
      const fileCellWorkspaceId = yield* listedSpace(tx, rowId, selection.databaseId);
      const stored = JSON.stringify({ ...selection, ...(fileCellWorkspaceId && { fileCellWorkspaceId }) });
      yield* queueFileChange(tx, { selection: stored, databaseId: selection.databaseId, rowId, rowTitle }, file, change, request);
    });
    void this.run();
  }

  /** For "Changes not sent". */
  async refused(): Promise<RefusedFileChange[]> {
    const { replica } = this;
    return replica.readSnapshot(function* (tx) {
      const rows = yield* tx.all<Row>(`SELECT * FROM database_file_changes WHERE failure IS NOT NULL AND ${visibleFileChange} ORDER BY rowid`);
      const readable: RefusedFileChange[] = [];
      for (const row of rows) if ((yield* fileCellPermission(tx, replica, row.id))()) readable.push(toRefused(row));
      return readable;
    });
  }

  /** Sends a refused change again. `used`: the person has now said that the file may go although a text shows it. */
  async retry(id: string, used = false) {
    const { replica, deps } = this;
    await replica.write(function* (tx) {
      if (!(yield* writable(tx, replica, id))) return;
      yield* tx.run(
        { table: fileChangesTable, key: id },
        "UPDATE database_file_changes SET failure = NULL, attempts = 0, retry_at = 0, request = ?, used = max(used, ?) WHERE id = ? AND failure IS NOT NULL",
        [deps.requestId(), used ? 1 : 0, id],
      );
    });
    await this.run();
  }

  async discard(id: string) {
    const { replica } = this;
    await replica.write(function* (tx) {
      if (yield* writable(tx, replica, id))
        yield* tx.run({ table: fileChangesTable, key: id }, "DELETE FROM database_file_changes WHERE id = ? AND failure IS NOT NULL", [id]);
    });
  }

  cancel() {
    this.controller?.abort();
  }

  drain() {
    return this.work;
  }

  /** Sends every change that is due. A call during a pass runs one more pass after it. */
  run(): Promise<void> {
    if (this.work) {
      this.again = true;
      return this.work;
    }
    const controller = (this.controller = new AbortController());
    const cancel = () => controller.abort();
    this.replica.closeSignal.addEventListener("abort", cancel);
    this.work = (async () => {
      do {
        this.again = false;
        await this.pass(controller.signal);
      } while (this.again && !controller.signal.aborted);
    })()
      .catch(() => {
        // The changes stay for the next pass.
        if (!controller.signal.aborted) console.warn("Changes of files interrupted");
      })
      .finally(() => {
        this.replica.closeSignal.removeEventListener("abort", cancel);
        this.work = undefined;
      });
    return this.work;
  }

  private async pass(signal: AbortSignal) {
    const { replica, deps } = this;
    const live = () => !signal.aborted && deps.available() && deps.online();
    if (!live()) return;
    const context = await deps.context();
    if (!context) return;
    // A change of a file that is itself still to be uploaded waits for that.
    const rows = await replica.read<Row>(
      `SELECT * FROM database_file_changes WHERE failure IS NULL AND ${visibleFileChange}
         AND file_id NOT IN (SELECT id FROM database_file_uploads) ORDER BY rowid`,
    );
    let next: number | undefined;
    for (const row of rows) {
      if (!live()) return;
      const wait = row.retry_at > this.now() ? row.retry_at : await this.send(row, context.generation, signal);
      if (wait !== undefined) next = Math.min(next ?? Infinity, wait);
    }
    if (next !== undefined) deps.schedule?.(next);
  }

  /** Returns when to try again. */
  private async send(row: Row, generation: string, signal: AbortSignal): Promise<number | undefined> {
    const { replica, deps } = this;
    if (this.now() - issuedAt(row.request) > requestLifetime) row = { ...row, request: await this.renew(row) };
    const { row_id: rowId, file_id: fileId } = row;
    const beforeSend = () =>
      replica.prepareDispatch(function* (tx) {
        const permitted = yield* fileCellPermission(tx, replica, row.id, true);
        return () => {
          if (signal.aborted || !permitted()) throw new ConnectionError("cancelled", { delivery: "unsent" });
        };
      });
    try {
      const write = { generation, id: row.request };
      if (row.new_name === null) await deps.wire.remove(rowId, fileId, !!row.used, write, { signal, beforeSend });
      else await deps.wire.rename(rowId, fileId, row.new_name, write, { signal, beforeSend });
    } catch (error) {
      if (signal.aborted || (error instanceof ConnectionError && error.code === "cancelled")) return;
      let outcome = changeFailure(error);
      if ("look" in outcome) {
        const found = await this.look(row, signal);
        if (found === "settled") return;
        outcome = found;
      }
      if ("refuse" in outcome) return void (await this.refuse(row, outcome.refuse));
      if ("renew" in outcome) await this.renew(row);
      return this.defer(row, "retry" in outcome ? outcome.retry : 0);
    }
    await this.settle(row);
  }

  private async settle(row: Row) {
    const { settled } = this;
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: fileChangesTable, key: row.row_id }, "DELETE FROM database_file_changes WHERE id = ? AND request = ?", [row.id, row.request]);
      yield* editPageFiles(tx, row.row_id, (files) =>
        row.new_name === null
          ? files.filter(({ id }) => id !== row.file_id)
          : files.map((file) => (file.id === row.file_id ? { ...file, filename: row.new_name! } : file)),
      );
      settled.set(row.row_id, (settled.get(row.row_id) ?? 0) + 1);
    });
  }

  /** The server says "not found" for a file that is gone, an item that is gone and a role that is too low. Its list tells which. */
  private async look(row: Row, signal: AbortSignal): Promise<"settled" | { refuse: FileChangeReason } | { retry: number }> {
    let list: PageFiles;
    try {
      list = await this.deps.wire.list(row.row_id, { signal });
    } catch (error) {
      if (error instanceof ConnectionError && error.details.status === 404) return { refuse: "row_unavailable" };
      return { retry: 0 };
    }
    if (list.files.some(({ id }) => id === row.file_id)) return list.canEdit ? { retry: 0 } : { refuse: "no_permission" };
    if (row.new_name !== null) return { refuse: "file_gone" };
    // Somebody else deleted it first.
    await this.settle(row);
    return "settled";
  }

  private async renew(row: Row) {
    const request = this.deps.requestId();
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: fileChangesTable, key: row.id }, "UPDATE database_file_changes SET request = ? WHERE id = ? AND request = ?", [
        request,
        row.id,
        row.request,
      ]);
    });
    return request;
  }

  private async refuse(row: Row, reason: FileChangeReason) {
    await this.replica.write(function* (tx) {
      if (reason === "no_permission" || reason === "row_unavailable") yield* holdEdit(tx, "file-cell", row.id);
      yield* tx.run({ table: fileChangesTable, key: row.id }, "UPDATE database_file_changes SET failure = ? WHERE id = ? AND request = ?", [
        reason,
        row.id,
        row.request,
      ]);
    });
  }

  private async defer(row: Row, retryAfter: number) {
    const at = this.now() + Math.min(retryCeiling, Math.max(retryAfter, retryBase * 2 ** Math.min(row.attempts, 8)));
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: fileChangesTable, key: row.id }, "UPDATE database_file_changes SET attempts = attempts + 1, retry_at = ? WHERE id = ?", [
        at,
        row.id,
      ]);
    });
    return at;
  }

  /** A file that was uploaded for this item: it is in the list from now on. */
  noteAdded(rowId: string) {
    this.settled.set(rowId, (this.settled.get(rowId) ?? 0) + 1);
  }
}

/** What the copy of an item says of its files, if the item can be read here now. */
function* rowFiles(tx: ReadTransaction, selection: DatabaseSelection, rowId: string): Task<{ stamp: string | null } | undefined> {
  const key = selectionKey(selection);
  if (!(yield* hasPageFiles(tx)) || !(yield* readableProjection(tx, key))) return;
  const [frame] = yield* tx.all<{ stamp: string | null }>("SELECT body->>'$.files' AS stamp FROM database_frames WHERE selection = ? AND key = ?", [
    key,
    frameKey("row", rowId),
  ]);
  return frame;
}

function* writable(tx: WriteTransaction, replica: Replica, id: string) {
  const permitted = yield* fileCellPermission(tx, replica, id);
  if ((yield* recoveryLocked(tx)) || !permitted()) return false;
  guardCommit(tx, () => {
    if (!permitted()) throw new ConnectionError("cancelled");
  });
  return true;
}
