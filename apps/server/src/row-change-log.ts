import { CHANGE_SOURCES, ROW_CHANGE_KINDS, type CellChange, type ChangeContext, type RecordedChange } from "@nibloft/shared/row-events";
import { and, desc, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import { DEFAULT_HISTORY_RETENTION_GRACE_DAYS } from "./config.js";
import type { DbLike } from "./db/index.js";
import { historyRetentionReviews, pages, rowChanges, rowChangeStarts, unannouncedRows } from "./db/schema.js";
import { recordCutoff } from "./history-retention.js";
import { notFound } from "./http.js";
import { pageReader, requirePageRole } from "./permissions.js";
import { cellChange, executorOf, isLongText, kindNumber, operationBytes, operationText, sourceNumber } from "./row-changes.js";

/** Reading the change record of database rows (written by row-changes.ts), deleting its old lines, and its lines about comments. */

/** The line an operation wrote for a row. Without an operation: the one of the moment the row was made. */
export function lineOf(db: DbLike, rowId: string, operationId?: string) {
  const of = operationId === undefined ? eq(rowChanges.kind, kindNumber("row.created")) : eq(rowChanges.operation, operationBytes(operationId));
  return db
    .select({ id: rowChanges.id, depth: rowChanges.depth })
    .from(rowChanges)
    .where(and(eq(rowChanges.rowId, rowId), of))
    .orderBy(desc(rowChanges.id))
    .limit(1)
    .get();
}

/** A line as the contract has it. Null: one of the net in which nothing changed after all. */
export function readRecordedLine(line: typeof rowChanges.$inferSelect): RecordedChange | null {
  const kind = ROW_CHANGE_KINDS[line.kind]!;
  const source = CHANGE_SOURCES[line.source]!;
  let cells = line.cells === null ? null : (JSON.parse(line.cells) as Record<string, CellChange>);
  if (cells && source === "unknown") {
    // The net keeps lists whole.
    const even = Object.entries(cells).flatMap(([id, [before, after]]) => {
      const change = isLongText(before) || isLongText(after) ? [before, after] : cellChange(before, after);
      return change ? [[id, change as CellChange] as const] : [];
    });
    if (!even.length && kind === "row.changed") return null;
    cells = even.length ? Object.fromEntries(even) : null;
  }
  return {
    id: line.id,
    operationId: operationText(line.operation),
    at: line.at,
    kind,
    source,
    depth: line.depth,
    causeId: line.cause,
    actorId: line.actorId,
    executor: executorOf(line.executor),
    databaseId: line.databaseId,
    rowId: line.rowId,
    cells,
  };
}

// --- Comments that somebody else deleted ---

const COMMENT = "comment";
interface DeletedComment {
  author: string;
  /** When it was written: whoever wasn't given it isn't told that it is gone. */
  at: number;
}

/** Notes that somebody deletes the comment of another person, without its text. Only a row has an activity list: elsewhere nothing is kept. */
export function recordDeletedComment(db: DbLike, { operationId, source, depth, causeId, actorId, executor }: ChangeContext, pageId: string, comment: { authorId: string; createdAt: Date }) {
  const page = db.select({ kind: pages.kind, databaseId: pages.parentId, template: pages.template }).from(pages).where(eq(pages.id, pageId)).get();
  if (page?.kind !== "row" || !page.databaseId || page.template) return;
  const deleted: DeletedComment = { author: comment.authorId, at: comment.createdAt.getTime() };
  db.insert(rowChanges)
    .values({
      at: Date.now(),
      operation: operationBytes(operationId),
      kind: kindNumber("comment.deleted"),
      source: sourceNumber(source),
      depth,
      cause: causeId,
      actorId,
      executor: executor && (executor.id === null ? executor.type : `${executor.type}:${executor.id}`),
      databaseId: page.databaseId,
      rowId: pageId,
      cells: JSON.stringify({ [COMMENT]: [deleted, null] }),
    })
    .run();
}

/** The comment that a line says was deleted. Null: the line says something else. */
export const deletedComment = ({ kind, cells }: RecordedChange) => (kind === "comment.deleted" ? (cells![COMMENT]![0] as unknown as DeletedComment) : null);

const PAGE = 500;

/**
 * The changes of a row, newest first, for someone who can read it. For the server's own use: before anybody is shown
 * them, what the reader can't see has to go, above all the ids of related rows (C9.2).
 */
export function changesOfRow(db: DbLike, userId: string, rowId: string, { before, limit = 50 }: { before?: number; limit?: number } = {}): RecordedChange[] {
  if (requirePageRole(db, userId, rowId, "viewer").page.kind !== "row") throw notFound();
  const found: RecordedChange[] = [];
  for (let next = before; ;) {
    const lines = db
      .select()
      .from(rowChanges)
      .where(and(eq(rowChanges.rowId, rowId), next === undefined ? undefined : lt(rowChanges.id, next)))
      .orderBy(desc(rowChanges.id))
      .limit(limit)
      .all();
    for (const line of lines) {
      const change = readRecordedLine(line);
      if (change && found.push(change) === limit) return found;
    }
    if (lines.length < limit) return found;
    next = lines.at(-1)!.id;
  }
}

/**
 * The changes in a database after line `since`, oldest first, in the rows this person can read, whatever their role on the
 * database. A database that doesn't exist and one without a readable row are answered alike. As above: for the server.
 */
export function changesOfDatabase(
  db: DbLike,
  userId: string,
  databaseId: string,
  { since = 0, limit = 500 }: { since?: number; limit?: number } = {},
): RecordedChange[] {
  const found: RecordedChange[] = [];
  for (let next = since; ;) {
    const lines = db
      .select()
      .from(rowChanges)
      .where(and(eq(rowChanges.databaseId, databaseId), gt(rowChanges.id, next)))
      .orderBy(rowChanges.id)
      .limit(PAGE)
      .all();
    const canRead = pageReader(db, userId, new Set(lines.map((line) => line.rowId)));
    for (const line of lines) {
      const change = canRead(line.rowId) ? readRecordedLine(line) : null;
      if (change && found.push(change) === limit) return found;
    }
    if (lines.length < PAGE) return found;
    next = lines.at(-1)!.id;
  }
}

/** From when on the record of a database is complete, in milliseconds. */
export function recordedSince(db: DbLike, databaseId: string): number | null {
  return db.select().from(rowChangeStarts).where(eq(rowChangeStarts.databaseId, databaseId)).get()?.since ?? null;
}

// --- Cleaning up ---

const CHUNK = 1000;

/** The first line written at `time` or later. Numbers grow with time, so it is found by halving, without an index. */
function firstLineSince(db: DbLike, time: number): number {
  const edge = (order: "min" | "max") => db.get<{ id: number | null }>(sql`SELECT ${sql.raw(order)}(id) AS id FROM row_changes`)!.id ?? 0;
  let [low, high] = [edge("min"), edge("max") + 1];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const line = db
      .select({ id: rowChanges.id, at: rowChanges.at })
      .from(rowChanges)
      .where(sql`${rowChanges.id} >= ${middle}`)
      .orderBy(rowChanges.id)
      .limit(1)
      .get();
    if (!line || line.at >= time) high = middle;
    else low = line.id + 1;
  }
  return low;
}

/**
 * Deletes the lines that are older than the history limit of their space allows, once an owner has begun a review of old
 * history there and its grace period is over (history-retention.ts). In small portions, with room for others in between.
 */
export async function cleanRowChanges(db: DbLike, graceDays = DEFAULT_HISTORY_RETENTION_GRACE_DAYS, now = Date.now()): Promise<number> {
  let removed = 0;
  for (const { workspaceId } of db.select({ workspaceId: historyRetentionReviews.workspaceId }).from(historyRetentionReviews).all()) {
    const cutoff = recordCutoff(db, workspaceId, graceDays, now);
    if (cutoff === null) continue;
    const first = firstLineSince(db, cutoff);
    const databases = db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.workspaceId, workspaceId), eq(pages.kind, "database")))
      .all();
    for (const { id } of databases) {
      for (;;) {
        const changes = db.transaction((tx) => {
          const old = tx
            .select({ id: rowChanges.id })
            .from(rowChanges)
            // A row that handlers still have to hear of needs its line.
            .where(
              and(
                eq(rowChanges.databaseId, id),
                lt(rowChanges.id, first),
                notInArray(rowChanges.id, tx.select({ id: unannouncedRows.changeId }).from(unannouncedRows)),
              ),
            )
            .orderBy(rowChanges.id)
            .limit(CHUNK);
          const { changes } = tx.delete(rowChanges).where(inArray(rowChanges.id, old)).run();
          if (changes) {
            tx.insert(rowChangeStarts)
              .values({ databaseId: id, since: cutoff })
              .onConflictDoUpdate({ target: rowChangeStarts.databaseId, set: { since: sql`max(${rowChangeStarts.since}, excluded.since)` } })
              .run();
            // Each part can bring files back into the section "Files" of their rows, and the date is the same after all of them: a
            // device that asked between two parts has the whole copy compared once more (`projectDelta`).
            tx.run(sql`INSERT INTO mobile_database_delta_events (database_id) VALUES (${id})`);
            // Without a new revision a device is told that nothing changed, until somebody edits the database.
            tx.run(sql`UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1`);
            tx.run(sql`INSERT INTO mobile_database_revisions (database_id, seq) SELECT ${id}, seq FROM mobile_database_clock WHERE id = 1
              ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq`);
          }
          return changes;
        });
        removed += changes;
        if (changes < CHUNK) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
  return removed;
}
