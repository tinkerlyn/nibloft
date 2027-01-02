import type { DatabaseRow } from "../reuse/database";
import { mayAddTo, mayMakeRows, type Making } from "../reuse/rowRights";
import type { ReadTransaction, Task } from "../storage";

/*
 * What the kept copies of databases say that somebody may do. The catalog lists a database with one role, for the whole of it. Of
 * somebody who has one project of it, or edits one project of a database they may read, the copy says more: which rows they may
 * change, and in which projects they may make some. A copy is followed only in the catalog it was fetched under: an end or a
 * change of a share clears it (`clearDatabaseProjections`), and until it is fetched again nobody has more than the catalog's role.
 */

// Most rows have no catalog frame. Only the current source database projection can
// stand in for one. Related labels and linked views do not grant access to a body.
// Start with the small selection table so each lookup can use database_frame_subject.
export const sourceTables = `FROM database_selections s
  JOIN sync_catalog current ON current.singleton = 1 AND current.reset IS NULL
    AND current.session = s.session AND current.watermark->>'incarnation' = s.generation
  JOIN sync_frames db ON db.key = 'page:' || s.database_id AND db.frame->>'kind' = 'database'`;
export const sourceScope = `s.state IS NOT NULL AND s.owner_page IS NULL AND s.row_scope IS NULL`;
export const readableRows = `${sourceTables}
  CROSS JOIN database_frames r ON r.selection = s.key AND r.kind = 'row' AND r.source = s.database_id
  WHERE ${sourceScope}`;

const writes = (role: string) => `coalesce(${role} IN ('full', 'editor'), 0)`;
/** Somebody's role on a row of `readableRows`: the copy names it where it is more than that on the database. */
export const rowRole = `coalesce(r.body->>'$.row.role', db.frame->>'role')`;
export const rowWritable = writes(rowRole);

const makings = `SELECT s.database_id AS id, db.frame->>'role' AS role, coalesce(f.body->'$.part', f.body->'$.rights') AS beside
  ${sourceTables} CROSS JOIN database_frames f ON f.selection = s.key AND f.kind = 'schema' AND f.source = s.database_id
  WHERE ${sourceScope} AND NOT ${writes("db.frame->>'role'")}`;

type MakingRow = { id: string; role: Making["role"]; beside: string | null };
const asMaking = ({ role, beside }: MakingRow): Making => ({ role, ...(beside !== null && (JSON.parse(beside) as Pick<Making, "createIn" | "accessPropertyId">)) });

export type NewRow = { databaseId: string; values?: Record<string, unknown>; links?: Record<string, string[]> };

/** What the copies add to the catalog, for the rows and databases that changes wait for. */
export type CopyRights = {
  role(rowId: string, databaseId: string): Making["role"] | undefined;
  /** Whether a row can be made as it is, by somebody who can't edit the whole database. Undefined: no copy tells. */
  makes(row: NewRow): boolean | undefined;
  /** Whether a copy of this row can be made, beside it. */
  copies(rowId: string, databaseId: string): boolean;
};

export const noCopyRights: CopyRights = { role: () => undefined, makes: () => undefined, copies: () => false };

export function* readCopyRights(tx: ReadTransaction, rows: readonly string[]): Task<CopyRights> {
  const making = new Map((yield* tx.all<MakingRow>(makings)).map((row) => [row.id, asMaking(row)]));
  if (!making.size) return noCopyRights;
  const named = yield* tx.all<{ id: string; database: string; role: Making["role"]; cells: string | null }>(
    `SELECT r.subject AS id, r.source AS database, ${rowRole} AS role, r.body->'$.row.values' AS cells ${readableRows}
       AND r.subject IN (SELECT value FROM json_each(?))`,
    [JSON.stringify([...new Set(rows)])],
  );
  // The server has it, and its copy hasn't come yet: whoever made a row may change it.
  const made = yield* tx.all<{ id: string; database: string }>(
    `SELECT o.command->>'$.payload.id' AS id, o.command->>'$.payload.databaseId' AS database
     FROM sync_outbox o JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL AND c.session = o.session AND c.watermark->>'incarnation' = o.generation
     WHERE o.state = 'applied' AND o.command->>'type' = 'row.create' AND o.command->>'$.payload.id' IN (SELECT value FROM json_each(?))`,
    [JSON.stringify([...new Set(rows)])],
  );
  const roles = new Map<string, Making["role"]>(made.flatMap(({ id, database }) => (making.has(database) ? [[database + " " + id, "editor"]] : [])));
  const copied = new Set<string>();
  for (const { id, database, role, cells } of named) {
    roles.set(database + " " + id, role);
    const entry = making.get(database);
    if (entry && mayAddTo(entry, { values: cells ? (JSON.parse(cells) as DatabaseRow["values"]) : {} })) copied.add(database + " " + id);
  }
  return {
    role: (rowId, databaseId) => roles.get(databaseId + " " + rowId),
    makes: makesIn(making),
    copies: (rowId, databaseId) => copied.has(databaseId + " " + rowId),
  };
}

/** The databases in whose copies some rows have a role of their own: one that is more than that on the database. */
export function* partlyGranted(tx: ReadTransaction): Task<string[]> {
  return (yield* tx.all<{ id: string }>(
    `SELECT DISTINCT s.database_id AS id FROM database_selections s WHERE s.row_scope IS NULL AND EXISTS (
       SELECT 1 FROM database_frames r WHERE r.selection = s.key AND r.kind = 'row' AND r.source = s.database_id AND r.body->>'$.row.role' IS NOT NULL)`,
  )).map(({ id }) => id);
}

/** The database that a row not listed in the catalog is reached by, where only its copy says what somebody may do with the row. */
export function* copiedFrom(tx: ReadTransaction, rowId: string): Task<string | undefined> {
  const [row] = yield* tx.all<{ id: string }>(
    `SELECT r.source AS id ${readableRows} AND r.subject = ? AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || r.subject)
       AND (r.body->>'$.row.role' IS NOT NULL
         OR EXISTS (SELECT 1 FROM database_frames f WHERE f.selection = s.key AND f.kind = 'schema' AND coalesce(f.body->'$.part', f.body->'$.rights') IS NOT NULL))
     LIMIT 1`,
    [rowId],
  );
  return row?.id;
}

/**
 * Whether a row that the catalog doesn't list can be edited by what the copy of its database says of this row, or is still to be made
 * where it may be. Asked while a new catalog is stored, so the role on the whole database is the caller's to look at.
 */
export function* rowStands(tx: ReadTransaction, rowId: string, databaseId: string): Task<boolean> {
  if ((yield* tx.all(`SELECT 1 ${readableRows} AND s.database_id = ? AND r.subject = ? AND ${writes("r.body->>'$.row.role'")} LIMIT 1`, [databaseId, rowId])).length) return true;
  const [create] = yield* tx.all<{ payload: string }>(
    `SELECT command->'$.payload' AS payload FROM sync_outbox WHERE command->>'type' = 'row.create' AND command->>'$.payload.id' = ?
       AND command->>'$.payload.databaseId' = ? AND state IN ('queued', 'sent')`, [rowId, databaseId]);
  return !!create && (yield* readCopyRights(tx, [])).makes(JSON.parse(create.payload) as NewRow) === true;
}

const makesIn = (making: ReadonlyMap<string, Making>) => ({ databaseId, values, links }: NewRow) => {
  const entry = making.get(databaseId);
  if (!entry) return;
  const column = entry.accessPropertyId;
  return mayMakeRows(entry) && mayAddTo(entry, { values: column ? { [column]: (values?.[column] ?? links?.[column] ?? null) as never } : {} });
};
