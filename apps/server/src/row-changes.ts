import {
  CHANGE_SOURCES,
  RECORD_MAX_TEXT,
  ROW_CHANGE_KINDS,
  textLength,
  type CellChange,
  type ChangeContext,
  type ChangeSource,
  type RowChangeKind,
} from "@nibloft/shared/row-events";
import type Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { atLeastAsFar } from "./event-depth.js";
import { eventHandlers } from "./event-handlers.js";

/**
 * The change record of database rows: who changed what, by which way, one line per changed row and operation. The rules
 * are in docs/TRACKER_CONTRACTS.md, "The change record and events".
 *
 * Whoever starts an operation wraps it in `recordChanges` and says who and by what. Triggers on `pages` tell the recorder
 * the first time a row is touched, by whichever function, and how it was before. At the end it compares that with how the
 * row is then. So several writes to a cell are one entry, and what was rolled back in between leaves nothing.
 *
 * What is written outside an operation is caught by the net: triggers in SQL alone, which know no person and no source.
 *
 * Then each changed row is offered to the event handlers (event-handlers.ts).
 *
 * Reading the record: row-change-log.ts. The context of a request: change-context.ts.
 */

type Cells = Record<string, unknown>;
interface RowState {
  title: string;
  props: string | null;
  databaseId: string | null;
  deletedAt: number | null;
}
interface Recorder {
  client: Database.Database;
  write(operation: Operation): void;
}
interface Operation {
  recorder: Recorder;
  tx: DbLike;
  context: ChangeContext;
  /** That of the context, or of what the server is tidying up at the moment. */
  source: ChangeSource;
  /** `before` is null for a row made in this operation. */
  rows: Map<string, { before: RowState | null; source: ChangeSource }>;
}

/** Writes are synchronous, so there is one operation at a time. */
let current: Operation | null = null;

export const kindNumber = (kind: RowChangeKind) => ROW_CHANGE_KINDS.indexOf(kind);
const sourceNumber = (source: ChangeSource) => CHANGE_SOURCES.indexOf(source);
export const operationBytes = (id: string) => Buffer.from(id.replaceAll("-", ""), "hex");

// --- Writing ---

let asked: Recorder | null = null;
/** The recorder of a connection. A Drizzle transaction doesn't name its connection, so the connection is asked. */
function recorderOf(db: DbLike): Recorder {
  asked = null;
  db.get(sql`SELECT nibloft_recorder()`);
  return asked!;
}

/**
 * Notes every row that `run` changes, in the savepoint of the change: if it fails, or is undone later, nothing is left.
 * An operation started within another one is a part of it. One that a handler of events starts is a reaction, also if its
 * context doesn't say so.
 */
export function recordChanges<T>(tx: DbLike, given: ChangeContext, run: () => T): T {
  const recorder = recorderOf(tx);
  if (current?.recorder === recorder) return run();
  const context = atLeastAsFar(given);
  return recorder.client.transaction(() => {
    const outer = current;
    const operation: Operation = { recorder, tx, context, source: context.source, rows: new Map() };
    current = operation;
    try {
      const result = run();
      recorder.write(operation);
      return result;
    } finally {
      current = outer;
    }
  })();
}

/** What the server writes in other rows because of the change: part of the operation, with a source of its own. */
export function tidying<T>(source: "other_side" | "date_shift" | "column", run: () => T): T {
  const operation = current;
  // Somebody changed the row directly and it was tidied up as well: the direct source stays (`touched`).
  if (!operation || operation.source !== operation.context.source) return run();
  operation.source = source;
  try {
    return run();
  } finally {
    operation.source = operation.context.source;
  }
}

export const isLongText = (value: unknown) => !!value && typeof value === "object" && "length" in value && !Array.isArray(value);
const shortened = (value: unknown) => {
  // `length` counts an emoji twice, so it is never too low.
  if (typeof value !== "string" || value.length <= RECORD_MAX_TEXT) return value;
  const length = textLength(value);
  return length > RECORD_MAX_TEXT ? { length } : value;
};

/** The ids in a list (files are objects with a name). */
const idsIn = (list: unknown[]) => [...new Set(list.map((entry) => (typeof entry === "string" ? entry : String((entry as { id?: unknown } | null)?.id))))];
const isListOrEmpty = (value: unknown): value is unknown[] | null => value === null || Array.isArray(value);

/** `[before, after]` with texts in full: of lists the ids removed and added. Null: nothing changed. */
function fullChange(before: unknown = null, after: unknown = null): [unknown, unknown] | null {
  if (isListOrEmpty(before) && isListOrEmpty(after)) {
    const [was, is] = [idsIn(before ?? []), idsIn(after ?? [])];
    const [wasSet, isSet] = [new Set(was), new Set(is)];
    const [removed, added] = [was.filter((id) => !isSet.has(id)), is.filter((id) => !wasSet.has(id))];
    return removed.length || added.length ? [removed, added] : null;
  }
  if (before === after || JSON.stringify(before) === JSON.stringify(after)) return null;
  return [before, after];
}

/** The same as the record keeps it: of a long text its length. */
export function cellChange(before?: unknown, after?: unknown): [unknown, unknown] | null {
  const change = fullChange(before, after);
  return change && [shortened(change[0]), shortened(change[1])];
}

function prepareWriter(client: Database.Database) {
  const readRow = client.prepare<[string], RowState & { template: number }>(
    "SELECT title, props, parent_id AS databaseId, deleted_at AS deletedAt, template FROM pages WHERE id = ? AND kind = 'row'",
  );
  const readColumn = client.prepare<[string], { name: string; type: string; config: string }>(
    "SELECT name, type, config FROM database_properties WHERE id = ?",
  );
  const readTitleColumn = client.prepare<[string | null], string>("SELECT id FROM database_properties WHERE database_id = ? AND type = 'title'").pluck();
  const insert = client.prepare(`
    INSERT INTO row_changes (at, operation, kind, source, depth, cause, actor_id, executor, database_id, row_id, cells)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const handlers = eventHandlers(client);

  return ({ tx, context, rows }: Operation) => {
    if (!rows.size) return;
    const offer = handlers.askAboutRows(tx, context.depth);
    const { operationId, depth, causeId, actorId, executor } = context;
    const at = Date.now();
    const operation = operationBytes(operationId);
    const by = executor && (executor.id === null ? executor.type : `${executor.type}:${executor.id}`);
    const columns = new Map<string, { name: string; databaseId?: string; options?: Map<string, string> } | null>();
    const columnOf = (id: string) => {
      let column = columns.get(id);
      if (column === undefined) {
        const stored = readColumn.get(id);
        column = null;
        if (stored) {
          const config = JSON.parse(stored.config) as { databaseId?: string; options?: { id: string; name: string }[] };
          column = { name: stored.name };
          if (stored.type === "relation" && config.databaseId) column.databaseId = config.databaseId;
          if (config.options) column.options = new Map(config.options.map((option) => [option.id, option.name]));
        }
        columns.set(id, column);
      }
      return column;
    };
    /** With what the ids meant at this moment, so that the entry still reads well when a column or an option is gone. */
    const labelled = (id: string, before: unknown, after: unknown): CellChange | null => {
      const change = fullChange(before, after);
      const column = change && columnOf(id);
      if (!column) return change as CellChange | null;
      const names: Record<string, string> = {};
      for (const entry of [before, after].flat()) {
        if (typeof entry === "string") {
          const name = column.options?.get(entry);
          if (name !== undefined) names[entry] = name;
        } else if (entry && typeof entry === "object") {
          const file = entry as { id?: unknown; name?: unknown };
          if (typeof file.id === "string" && typeof file.name === "string") names[file.id] = file.name;
        }
      }
      const changed = new Set(change.flat());
      const kept = Object.entries(names).filter(([key]) => changed.has(key));
      return [
        ...change,
        {
          column: column.name,
          ...(kept.length ? { names: Object.fromEntries(kept) } : {}),
          ...(column.databaseId ? { databaseId: column.databaseId } : {}),
        },
      ] as CellChange;
    };

    const titles = new Map<string | null, string>();
    const titleOf = (databaseId: string | null) => {
      let id = titles.get(databaseId);
      if (id === undefined) titles.set(databaseId, (id = readTitleColumn.get(databaseId) ?? "title"));
      return id;
    };
    const cellsOf = ({ title, props, databaseId }: RowState): Cells => ({ ...(JSON.parse(props ?? "{}") as Cells), [titleOf(databaseId)]: title });

    for (const [rowId, { before, source }] of rows) {
      const after = readRow.get(rowId);
      // Deleted for good, or rolled back.
      if (!after?.databaseId || after.template) continue;
      let kind: RowChangeKind = "row.changed";
      let cells: Record<string, CellChange> | null = null;
      if (!before) kind = "row.created";
      else {
        if (before.databaseId !== after.databaseId) kind = "row.moved";
        else if ((before.deletedAt === null) !== (after.deletedAt === null)) kind = after.deletedAt === null ? "row.restored" : "row.trashed";
        const changed: [string, CellChange][] = [];
        if (before.title !== after.title) {
          const id = titleOf(after.databaseId);
          changed.push([id, labelled(id, before.title, after.title)!]);
        }
        if (before.props !== after.props) {
          const [was, is] = [JSON.parse(before.props ?? "{}") as Cells, JSON.parse(after.props ?? "{}") as Cells];
          for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) {
            const change = labelled(id, was[id], is[id]);
            if (change) changed.push([id, change]);
          }
        }
        if (changed.length) cells = Object.fromEntries(changed);
        else if (kind === "row.changed") continue;
      }
      const kept = cells && Object.fromEntries(Object.entries(cells).map(([id, [was, is, ...labels]]) => [id, [shortened(was), shortened(is), ...labels]]));
      const line = insert.run(
        at,
        operation,
        kindNumber(kind),
        sourceNumber(source),
        depth,
        causeId,
        actorId,
        by,
        after.databaseId,
        rowId,
        kept && JSON.stringify(kept),
      );
      if (!offer) continue;
      let [all, earlier]: [Cells | undefined, Cells | undefined] = [undefined, undefined];
      offer({
        ...context,
        source,
        changeId: Number(line.lastInsertRowid),
        at,
        kind,
        databaseId: after.databaseId,
        rowId,
        cells,
        get before() {
          return before && (earlier ??= cellsOf(before));
        },
        get after() {
          return (all ??= cellsOf(after));
        },
      });
    }
  };
}

/** A value of `json_each` as JSON, a long text as its length. */
const jsonValue = (row: string) => `
  CASE ${row}.type WHEN 'text' THEN CASE WHEN length(${row}.value) > ${RECORD_MAX_TEXT} THEN json_object('length', length(${row}.value)) ELSE json_quote(${row}.value) END
    WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE coalesce(${row}.value, 'null') END`;
const jsonText = (text: string) => `CASE WHEN length(${text}) > ${RECORD_MAX_TEXT} THEN json_object('length', length(${text})) ELSE json_quote(${text}) END`;

/** Installs the recorder and the net on a connection. Temporary triggers: they live with it, and need no migration. */
export function installRowChangeRecorder(client: Database.Database) {
  // The tests of older migrations open a database from before the record.
  if (!client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'row_changes'").get()) return;
  const recorder: Recorder = { client, write: prepareWriter(client) };
  const operation = () => (current?.recorder === recorder ? current : null);
  /** 1: the recorder wants to know how the row was. */
  const touched = (rowId: string) => {
    const { rows, source, context } = operation()!;
    const row = rows.get(rowId);
    if (!row) return 1;
    if (source === context.source) row.source = source;
    return 0;
  };
  const noted = (rowId: string, title: string, props: string | null, databaseId: string | null, deletedAt: number | null) => {
    const { rows, source } = operation()!;
    rows.set(rowId, { before: { title, props, databaseId, deletedAt }, source });
    return null;
  };
  const made = (rowId: string) => {
    const { rows, source } = operation()!;
    if (!rows.has(rowId)) rows.set(rowId, { before: null, source });
    return null;
  };
  client.function("nibloft_recorder", () => ((asked = recorder), null));
  client.function("nibloft_recording", () => (operation() ? 1 : 0));
  client.function("nibloft_row_touched", touched as never);
  client.function("nibloft_row_noted", noted as never);
  client.function("nibloft_row_made", made as never);

  const isRow = "NEW.kind = 'row' AND NEW.template = 0 AND NEW.parent_id IS NOT NULL";
  const watched = ["title", "props", "parent_id", "deleted_at"];
  const updated = `${isRow} AND (${watched.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")})`;
  const line = "INSERT INTO row_changes (at, operation, kind, source, depth, database_id, row_id, cells)";
  const head = "CAST(unixepoch('subsec') * 1000 AS INTEGER), randomblob(16)";
  const unknown = sourceNumber("unknown");
  client.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS row_change_start AFTER INSERT ON main.pages WHEN NEW.kind = 'database'
      BEGIN INSERT INTO row_change_starts (database_id, since) VALUES (NEW.id, CAST(unixepoch('subsec') * 1000 AS INTEGER)); END;
    CREATE TEMP TRIGGER IF NOT EXISTS row_change_made AFTER INSERT ON main.pages WHEN ${isRow} AND nibloft_recording() = 1
      BEGIN SELECT nibloft_row_made(NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS row_change_noted AFTER UPDATE OF ${watched} ON main.pages WHEN ${updated} AND nibloft_recording() = 1
      BEGIN SELECT CASE nibloft_row_touched(NEW.id) WHEN 1 THEN nibloft_row_noted(NEW.id, OLD.title, OLD.props, OLD.parent_id, OLD.deleted_at) END; END;
    CREATE TEMP TRIGGER IF NOT EXISTS row_change_net_made AFTER INSERT ON main.pages WHEN ${isRow} AND nibloft_recording() = 0
      BEGIN ${line} VALUES (${head}, ${kindNumber("row.created")}, ${unknown}, 0, NEW.parent_id, NEW.id, NULL); END;
    CREATE TEMP TRIGGER IF NOT EXISTS row_change_net AFTER UPDATE OF ${watched} ON main.pages WHEN ${updated} AND nibloft_recording() = 0
      BEGIN
        ${line}
        SELECT ${head}, kind, ${unknown}, 0, NEW.parent_id, NEW.id, cells FROM (
          SELECT
            CASE WHEN OLD.parent_id IS NOT NEW.parent_id THEN ${kindNumber("row.moved")}
              WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN ${kindNumber("row.trashed")}
              WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN ${kindNumber("row.restored")}
              ELSE ${kindNumber("row.changed")} END AS kind,
            (SELECT CASE WHEN count(*) THEN json_group_object(id, json_array(json(was), json(now))) END FROM (
              SELECT coalesce((SELECT id FROM database_properties WHERE database_id = NEW.parent_id AND type = 'title'), 'title') AS id,
                ${jsonText("OLD.title")} AS was, ${jsonText("NEW.title")} AS now
              WHERE OLD.title IS NOT NEW.title
              UNION ALL
              SELECT coalesce(o.key, n.key), ${jsonValue("o")}, ${jsonValue("n")}
              FROM json_each(OLD.props) o FULL JOIN json_each(NEW.props) n ON n.key = o.key
              WHERE o.value IS NOT n.value OR coalesce(o.type, 'null') <> coalesce(n.type, 'null')
            )) AS cells
          LIMIT 1
        ) WHERE cells IS NOT NULL OR kind <> ${kindNumber("row.changed")};
      END;
  `);
}
