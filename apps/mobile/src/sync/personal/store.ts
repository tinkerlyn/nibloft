import { visibleCommand } from "../../policy/pending";
import { clearTrackingCache } from "../../plugins/timer/tracking/cache";
import { recentWindow } from "../../downloads/model";
import { readableRows } from "../../downloads/store";
import { ConnectionError } from "../../connection/errors";
import { fenceTimer } from "../../plugins/timer/core/store";
import type { MobilePersonalFrame, MobilePersonalLimit, MobilePersonalPage } from "../../reuse/personal";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage";
import { readCatalogState } from "../catalog";
import type { CommandContext } from "../types";
import { forgetWatching } from "../../notices/watching/store";
import type { PersonalThread } from "./wire";

export type PersonalState = {
  session: string;
  cursor: MobilePersonalPage["cursor"];
  limited: MobilePersonalLimit[];
  fetchedAt?: number;
  tasksTruncated?: boolean;
  savedSearches?: boolean;
  /** The frames hold every kind of notice (`notice`), and no `notification`. */
  notices?: boolean;
  spaceFeatures?: boolean;
};
export type CommentHead = {
  page_id: string;
  unavailable: number;
  sequence: string | null;
  session: string | null;
  generation: string | null;
};

const sync = { table: "personal_sync" };
const frames = { table: "personal_frames" };
const pages = { table: "personal_comment_pages" };
const threads = { table: "personal_comment_threads" };
const outbox = { table: "sync_outbox" };

export function* readPersonalState(tx: ReadTransaction): Task<PersonalState | undefined> {
  const [row] = yield* tx.all<{ session: string; cursor: string; limited: string }>("SELECT session, cursor, limited FROM personal_sync");
  if (row) {
    const { fetchedAt, tasksTruncated, savedSearches, notices, spaceFeatures, ...cursor } = JSON.parse(row.cursor) as PersonalState["cursor"] &
      Pick<PersonalState, "fetchedAt" | "tasksTruncated" | "savedSearches" | "notices" | "spaceFeatures">;
    return { session: row.session, cursor, limited: JSON.parse(row.limited), fetchedAt, tasksTruncated, savedSearches, notices, spaceFeatures };
  }
}

export function* readPersonalFrames(tx: ReadTransaction, kind?: MobilePersonalFrame["kind"], pageId?: string): Task<MobilePersonalFrame[]> {
  const filter = kind === undefined ? "" : pageId === undefined ? " WHERE kind = ?" : " WHERE kind = ? AND page_id = ?";
  const args = kind === undefined ? [] : pageId === undefined ? [kind] : [kind, pageId];
  const rows = yield* tx.all<{ frame: string }>("SELECT frame FROM personal_frames" + filter + " ORDER BY kind, id", args);
  return rows.map(({ frame }) => JSON.parse(frame) as MobilePersonalFrame);
}

export function* writePersonalBatch(
  tx: WriteTransaction,
  state: PersonalState,
  previous: PersonalState | undefined,
  removed: MobilePersonalFrame[],
  upserts: MobilePersonalFrame[],
): Task<void> {
  if (!previous) yield* tx.run(frames, "DELETE FROM personal_frames");
  const replacements = new Set(upserts.filter(({ kind }) => kind === "task").map(({ id }) => id));
  for (const { kind, id } of removed) {
    // Older servers omit positions. Keep the existing task's rowid under a delta replacement.
    if (kind !== "task" || !replacements.has(id)) yield* tx.run(frames, "DELETE FROM personal_frames WHERE kind = ? AND id = ?", [kind, id]);
  }
  for (const frame of upserts) {
    // The page index uses an empty key for account-wide frames. The frame keeps its wire value.
    yield* tx.run(
      frames,
      `INSERT INTO personal_frames VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET page_id = excluded.page_id, frame = excluded.frame`,
      [frame.kind, frame.id, frame.pageId ?? "", JSON.stringify(frame)],
    );
  }
  if (
    !previous ||
    state.cursor.position !== previous.cursor.position ||
    state.fetchedAt !== previous.fetchedAt ||
    state.tasksTruncated !== previous.tasksTruncated ||
    state.savedSearches !== previous.savedSearches ||
    state.notices !== previous.notices ||
    state.spaceFeatures !== previous.spaceFeatures ||
    JSON.stringify(state.limited) !== JSON.stringify(previous.limited)
  ) {
    yield* tx.run(sync, "INSERT OR REPLACE INTO personal_sync VALUES (1, ?, ?, ?)", [
      state.session,
      JSON.stringify({
        ...state.cursor,
        fetchedAt: state.fetchedAt,
        tasksTruncated: state.tasksTruncated,
        savedSearches: state.savedSearches,
        notices: state.notices,
        spaceFeatures: state.spaceFeatures,
      }),
      JSON.stringify(state.limited),
    ]);
  }
  yield* tx.run(
    outbox,
    `DELETE FROM sync_outbox WHERE state = 'applied'
    AND (json_extract(command, '$.type') IN ('reminder.dismiss', 'notification.read')
      OR (? AND json_extract(command, '$.type') GLOB 'savedSearch.*')
      OR (? AND json_extract(command, '$.type') GLOB 'notices.*')
      OR (json_extract(command, '$.type') IN ('task.check', 'task.setDueDate', 'task.setAssignees') AND NOT EXISTS (
        SELECT 1 FROM sync_outbox successor WHERE successor.state = 'queued'
        AND json_extract(successor.effect, '$.task.after') = sync_outbox.id
      )))`,
    [Number(!!state.savedSearches), Number(!!state.notices)],
  );
}

export function* readCommentHead(tx: ReadTransaction, pageId: string): Task<CommentHead | undefined> {
  return (yield* tx.all<CommentHead>("SELECT * FROM personal_comment_pages WHERE page_id = ?", [pageId]))[0];
}

/** In the order the server sends them, which is by age. */
export function* readCommentThreads(tx: ReadTransaction, pageId: string): Task<PersonalThread[]> {
  return (yield* tx.all<{ thread: string }>("SELECT thread FROM personal_comment_threads WHERE page_id = ? ORDER BY rowid", [pageId])).map(
    ({ thread }) => JSON.parse(thread) as PersonalThread,
  );
}

export const hasCommentHead = (head: CommentHead | undefined, context: CommandContext) =>
  !!head?.sequence && head.session === context.session && head.generation === context.generation;

export function* setRetained(tx: WriteTransaction, pageId: string, retained: boolean): Task<void> {
  yield* tx.run(
    pages,
    `INSERT INTO personal_comment_pages(page_id, retained) VALUES (?, ?)
    ON CONFLICT(page_id) DO UPDATE SET retained = excluded.retained WHERE retained <> excluded.retained`,
    [pageId, Number(retained)],
  );
}

// A page pin needs its own grant. A space pin expands only to catalog pages,
// never incidental row projections or the sources of a quote. Restrict both
// branches to indexed keys when checking a batch or a single fragment.
function pinnedScope(subset: boolean) {
  // Projection-only rows can lose and regain access without a catalog purge.
  // Remember which unscoped projection authorized the request, including its cursor.
  return `SELECT p.id AS page_id,
      CASE WHEN EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || p.id) THEN ''
        ELSE (SELECT json_array(s.registration, s.fence, s.position) ${readableRows} AND r.subject = p.id LIMIT 1) END AS source
    FROM download_pins p
    WHERE p.kind = 'page' AND (p.dormant_at IS NULL OR p.dormant_at > ?)
      AND p.id ${subset ? "IN (SELECT value FROM json_each(?))" : "> ?"}
      AND source IS NOT NULL
    UNION SELECT substr(f.key, 6), '' FROM sync_frames f
    JOIN download_pins p ON p.kind = 'space' AND p.id = f.frame->>'workspaceId'
    JOIN sync_frames space ON space.key = 'space:' || p.id
    WHERE (p.dormant_at IS NULL OR p.dormant_at > ?)
      AND f.key ${subset ? "IN (SELECT 'page:' || value FROM json_each(?))" : "> 'page:' || ? AND f.key GLOB 'page:*'"}`;
}

export function* pinnedCommentPages(tx: ReadTransaction, now: number, scope: string[] | { after: string; limit: number }): Task<Map<string, string>> {
  const cutoff = now - recentWindow;
  const filter = Array.isArray(scope) ? JSON.stringify(scope) : scope.after;
  const rows = yield* tx.all<{ page_id: string; source: string }>(pinnedScope(Array.isArray(scope)) + " ORDER BY page_id LIMIT ?", [
    cutoff,
    filter,
    cutoff,
    filter,
    Array.isArray(scope) ? scope.length : scope.limit,
  ]);
  return new Map(rows.map(({ page_id, source }) => [page_id, source]));
}

export function* pruneCommentPages(tx: WriteTransaction, watched: string[], now: number): Task<void> {
  const cutoff = now - recentWindow;
  yield* tx.run(
    pages,
    `DELETE FROM personal_comment_pages
    WHERE retained = 0 AND page_id NOT IN (
      SELECT page_id FROM document_snapshots
      UNION SELECT holder_id FROM replica_blob_holds WHERE holder_kind = 'page' AND reason = 'offline_pin'
      UNION SELECT page_id FROM download_pages WHERE body IS NOT NULL
      UNION SELECT page_id FROM (${pinnedScope(false)})
    ) AND page_id NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent', 'applied') AND json_extract(effect, '$.personal.pageId') = page_id)`,
    [cutoff, "", cutoff, "", JSON.stringify(watched)],
  );
}

export function* clearPersonalReceipts(tx: WriteTransaction, pageId: string): Task<void> {
  yield* tx.run(
    outbox,
    `DELETE FROM sync_outbox WHERE state = 'applied' AND json_extract(effect, '$.personal.pageId') = ?
    AND json_extract(command, '$.type') LIKE 'comment.%'`,
    [pageId],
  );
}

export function* pageUnavailable(tx: WriteTransaction, pageId: string): Task<void> {
  yield* tx.run(threads, "DELETE FROM personal_comment_threads WHERE page_id = ?", [pageId]);
  yield* tx.run(
    pages,
    `INSERT INTO personal_comment_pages(page_id, unavailable) VALUES (?, 1)
    ON CONFLICT(page_id) DO UPDATE SET sequence = NULL, session = NULL, generation = NULL, unavailable = 1`,
    [pageId],
  );
  yield* clearSaid(tx, pageId);
}

/** What the server told of the comments of a page along with somebody's own changes to them. */
function* clearSaid(tx: WriteTransaction, pageId: string): Task<void> {
  yield* clearPersonalReceipts(tx, pageId);
  yield* tx.run(
    outbox,
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, base_values = '{}', review_values = '{}'
    WHERE json_extract(effect, '$.personal.pageId') = ?`,
    [pageId],
  );
}

export function* replaceCommentPage(tx: WriteTransaction, id: string, sequence: string, context: CommandContext, replacement: PersonalThread[]): Task<void> {
  yield* tx.run(
    pages,
    `INSERT INTO personal_comment_pages(page_id, sequence, session, generation) VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id) DO UPDATE SET sequence = excluded.sequence, session = excluded.session, generation = excluded.generation, unavailable = 0`,
    [id, sequence, context.session, context.generation],
  );
  yield* tx.run(threads, "DELETE FROM personal_comment_threads WHERE page_id = ?", [id]);
  for (const thread of replacement) yield* tx.run(threads, "INSERT INTO personal_comment_threads VALUES (?, ?, ?)", [id, thread.id, JSON.stringify(thread)]);
  // Copies of files that no comment here has any more. Migration tests write replicas of before that table.
  if ((yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'comment_files'")).length) {
    const files = replacement.flatMap(({ comments }) => comments.flatMap((comment) => comment.files?.map((file) => file.id) ?? []));
    yield* tx.run({ table: "comment_files" }, "DELETE FROM comment_files WHERE page_id = ? AND id NOT IN (SELECT value FROM json_each(?))", [
      id,
      JSON.stringify(files),
    ]);
  }
  yield* clearPersonalReceipts(tx, id);
}

/** After copies of databases have changed or gone: the comments of items (or of one) that none of them has. What was written here stays. */
export function* forgetUnreadableComments(tx: WriteTransaction, pageId?: string): Task<void> {
  const unreadable = `(? IS NULL OR page_id = ?) AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || page_id)
    AND NOT EXISTS (SELECT 1 FROM database_frames WHERE kind = 'row' AND subject = page_id)`;
  const of = [pageId ?? null, pageId ?? null];
  const left = yield* tx.all<{ id: string }>(`SELECT page_id AS id FROM personal_comment_pages WHERE sequence IS NOT NULL AND ${unreadable}`, of);
  if (!left.length) return;
  for (const { id } of left) yield* clearSaid(tx, id);
  yield* tx.run(threads, `DELETE FROM personal_comment_threads WHERE ${unreadable}`, of);
  // What the account's list of comments and tasks has of them. It is read anew: that an item went elsewhere doesn't change it by itself.
  const { changes } = yield* tx.run(frames, "DELETE FROM personal_frames WHERE page_id IN (SELECT value FROM json_each(?))", [JSON.stringify(left.map(({ id }) => id))]);
  if (changes) yield* tx.run(sync, "DELETE FROM personal_sync");
  yield* tx.run(pages, `UPDATE personal_comment_pages SET sequence = NULL, session = NULL, generation = NULL WHERE sequence IS NOT NULL AND ${unreadable}`, of);
}

export function* fencePersonal(tx: WriteTransaction): Task<void> {
  yield* fenceTimer(tx);
  yield* clearTrackingCache(tx);
  yield* tx.run(sync, "DELETE FROM personal_sync");
  yield* tx.run(frames, "DELETE FROM personal_frames");
  yield* tx.run(threads, "DELETE FROM personal_comment_threads");
  yield* tx.run(pages, "UPDATE personal_comment_pages SET sequence = NULL, session = NULL, generation = NULL, unavailable = 0");
  yield* forgetWatching(tx);
  yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE state = 'applied' AND json_extract(effect, '$.personal.pageId') IS NOT NULL");
}

export function* scrubPersonal(tx: WriteTransaction): Task<void> {
  yield* clearTrackingCache(tx);
  yield* tx.run({ table: "timer_snapshot" }, "DELETE FROM timer_snapshot");
  yield* tx.run(sync, "DELETE FROM personal_sync");
  yield* tx.run(frames, "DELETE FROM personal_frames");
  // The page foreign key cascades the delete to personal_comment_threads.
  yield* tx.run(pages, "DELETE FROM personal_comment_pages");
  yield* forgetWatching(tx);
}

export function* removePersonalPage(tx: WriteTransaction, pageId: string): Task<void> {
  yield* pageUnavailable(tx, pageId);
  yield* tx.run(
    outbox,
    `DELETE FROM sync_outbox WHERE json_extract(command, '$.type') IN ('task.check', 'task.setDueDate', 'task.setAssignees')
      AND json_extract(effect, '$.personal.pageId') = ? AND ${visibleCommand}`,
    [pageId],
  );
  yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE state = 'applied' AND json_extract(effect, '$.personal.pageId') = ?", [pageId]);
  // Of a database or a project, also what is said of the items that one could open only by it.
  const result = yield* tx.run(
    frames,
    `DELETE FROM personal_frames WHERE page_id = ? OR (kind IN ('notice', 'reminder')
       AND coalesce(json_extract(frame, '$.source'), json_extract(frame, '$.value.page.source')) = ?)`,
    [pageId, pageId],
  );
  // The committed cursor expects the exact old fingerprint set.
  if (result.changes) yield* tx.run(sync, "DELETE FROM personal_sync");
}

export function* assertPersonalContext(tx: ReadTransaction, context: CommandContext, active: () => boolean): Task<void> {
  const catalog = yield* readCatalogState(tx);
  const recovery = yield* tx.all("SELECT 1 FROM sync_recovery");
  if (!active() || recovery.length || catalog?.session !== context.session || catalog.reset || catalog.watermark.incarnation !== context.generation) {
    throw new ConnectionError("cancelled");
  }
}
