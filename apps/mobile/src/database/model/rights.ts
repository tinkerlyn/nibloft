import type { DatabaseRow } from "../../reuse/database";
import { mayChange, mayMakeRows, type Making } from "../../reuse/rowRights";
import { atLeast } from "../../reuse/sharing";
import type { ReadTransaction, Task } from "../../storage";
import type { DatabaseSchema, RowFrame } from "./types";

/*
 * What somebody may do with a database, from the copy. `schema.role` is the role on the whole of it: it decides about its columns,
 * its views and how its pages are arranged. About a row, the row decides: with one project of a database, or one item, somebody
 * edits some rows of a database that they may only read, or that they aren't shown the rest of.
 */

/** What they may do beside their role. Undefined for editors of the whole database, and for those who only read. */
export const rightsBeside = (schema: DatabaseSchema) => schema.part ?? schema.rights;

export const making = (schema: DatabaseSchema): Making => ({ role: schema.role, ...rightsBeside(schema) });

/** Columns, views and the arrangement of the pages. In the copy of a single row: that row. */
export const editsDatabase = ({ role }: Pick<DatabaseSchema, "role">) => atLeast(role, "editor");

/** Whether there can be a row here that they may change. Which one, `mayChangeRow` says. */
export const editsSomeRows = (schema: DatabaseSchema) => {
  const beside = rightsBeside(schema);
  return editsDatabase(schema) || !!beside?.limits || !!beside?.createIn.length;
};

/** The projects in which they can make rows, as far as this iPad knows what they are called: in the order of `createIn`. */
export function* readProjects(tx: ReadTransaction, schema: DatabaseSchema): Task<{ id: string; title: string; databaseId: string }[] | undefined> {
  const beside = editsDatabase(schema) ? undefined : rightsBeside(schema);
  const column = schema.properties.find(({ id }) => id === beside?.accessPropertyId);
  if (!beside?.createIn.length || !column) return;
  const databaseId = column.config.databaseId ?? "";
  const rows = yield* tx.all<{ id: string; title: string }>(
    `SELECT j.value AS id, coalesce(f.frame->>'title', (
       SELECT coalesce(body->>'$.row.title', body->>'$.label.title') FROM database_frames
       WHERE subject = j.value AND source = ? AND kind IN ('row', 'relatedRow') LIMIT 1
     )) AS title FROM json_each(?) j LEFT JOIN sync_frames f ON f.key = 'page:' || j.value ORDER BY j.key`,
    [databaseId, JSON.stringify(beside.createIn)],
  );
  return rows.flatMap(({ id, title }) => (title === null ? [] : [{ id, title, databaseId }]));
}

export const mayChangeRow = (schema: DatabaseSchema, row: Pick<DatabaseRow, "role">) => mayChange(schema, row);

/** Whether a row can be written, as it is kept here. One that was made here is its maker's. */
export const mayWriteRow = (schema: DatabaseSchema, frame: Pick<RowFrame, "row"> | undefined, madeHere: boolean) =>
  editsDatabase(schema) || (frame ? mayChangeRow(schema, frame.row) : madeHere);

/** Where they can add rows, they can put those they may change in order. */
export const ordersRows = (schema: DatabaseSchema) => mayMakeRows(making(schema));

/** A row without a frame was made here, and the server hasn't said yet what its maker may do with it. */
export const madeHere = (schema: DatabaseSchema, frame: RowFrame | undefined, row: DatabaseRow): DatabaseRow =>
  frame || editsDatabase(schema) ? row : { ...row, role: "editor" };

export const fixedCell = (schema: DatabaseSchema, propertyId: string) => !!rightsBeside(schema)?.limits?.fixed?.includes(propertyId);
/** A relation from which nothing can be taken out: an entry can be added, or take the place of another. */
export const keptCell = (schema: DatabaseSchema, propertyId: string) => !!rightsBeside(schema)?.limits?.kept?.includes(propertyId);
