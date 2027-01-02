import type { ReadTransaction, Task } from "../../storage";
import type { PageFrame } from "../../sync/types";
import { frameBodies, frameKey, readableProjection, type ProjectionState } from "../model/replica";
import { selectionKey } from "../model/selection";
import type { DatabaseSchema, DatabaseSelection } from "../model/types";
import type { SchemaChoices } from "./definition";

export function canWriteProperties(frame: Pick<PageFrame, "kind" | "role" | "locked"> | undefined) {
  return frame?.kind === "database" && !frame.locked && (frame.role === "full" || frame.role === "editor");
}

export function canConfigureProperties(selection: DatabaseSelection, schema: DatabaseSchema) {
  return !selection.rowId && !selection.owner && !schema.database?.locked && (schema.role === "editor" || schema.role === "full");
}

/** The databases that this person can open, by title. One of which they have some projects only is no place to choose. */
export function* readableDatabases(tx: ReadTransaction): Task<PageFrame[]> {
  const pages = yield* tx.all<{ frame: string }>(
    `SELECT frame FROM sync_frames
       LEFT JOIN database_selections ON database_selections.key = json_array(json_extract(frame, '$.id'), NULL, NULL, NULL)
       WHERE sync_frames.key LIKE 'page:%' AND json_extract(frame, '$.kind') = 'database'
       AND json_extract(frame, '$.partial') IS NULL
       AND (COALESCE(database_selections.fence, 0) = 0 OR database_selections.state IS NOT NULL)
       ORDER BY json_extract(frame, '$.title'), sync_frames.key`,
  );
  return pages.map(({ frame }) => JSON.parse(frame) as PageFrame);
}

export function* readPropertyChoices(tx: ReadTransaction, state: ProjectionState, schema: DatabaseSchema): Task<SchemaChoices> {
  const databases = (yield* readableDatabases(tx)).map((page) => ({ id: page.id, title: page.title, twoWay: canWriteProperties(page) }));
  const relations: SchemaChoices["relations"] = [];
  for (const property of schema.properties) {
    const databaseId = property.config.databaseId;
    if (property.type !== "relation" || !databaseId || !databases.some(({ id }) => id === databaseId)) continue;
    const target = yield* readableProjection(tx, selectionKey({ databaseId }));
    const [frame] =
      target && target.session === state.session && target.generation === state.generation
        ? yield* frameBodies(tx, target.key, ["schema"])
        : yield* frameBodies(tx, state.key, [frameKey("relatedSchema", databaseId)]);
    const properties = frame?.type === "schema" || frame?.type === "relatedSchema" ? frame.properties : [];
    relations.push({ property, targets: properties.filter(({ type }) => type !== "relation" && type !== "rollup") });
  }
  return { databases, relations };
}
