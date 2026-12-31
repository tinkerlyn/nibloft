import type { DatabaseProperty, DatabaseViewInfo } from "../../reuse/database";
import { layoutSections, type PresentationDocument, type ViewSection } from "../../reuse/presentation";
import type { ReadTransaction, Task } from "../../storage";
import { frameBodies, readableProjection } from "../model/replica";
import { selectionKey } from "../model/selection";
import { storedViews } from "../view-config/projection";

/** Of a database whose views the pages of another one can show: what "Customise page" lets somebody choose. */
export type ShownDatabase = {
  /** Those that the server has and that belong to the database. One made for a section isn't among them. */
  views: Pick<DatabaseViewInfo, "id" | "name">[];
  /** The columns in which its rows name rows of some database. */
  relations: DatabaseProperty[];
};

/** Undefined while this iPad has no copy of it. */
export function* readShownDatabase(tx: ReadTransaction, databaseId: string): Task<ShownDatabase | undefined> {
  const projection = yield* readableProjection(tx, selectionKey({ databaseId }));
  const [schema] = projection ? yield* frameBodies(tx, projection.key, ["schema"]) : [];
  if (schema?.type !== "schema") return;
  const views = yield* storedViews(tx, projection!.key);
  return { views: views.map(({ id, name }) => ({ id, name })), relations: schema.properties.filter(({ type }) => type === "relation") };
}

/** What the views and columns are called that these arrangements name in other databases, by their ids: as far as this iPad knows them. */
export function* namesShown(tx: ReadTransaction, documents: readonly (PresentationDocument | null)[]): Task<Record<string, string>> {
  const sections = documents.flatMap((document) => document?.layouts ?? []).flatMap(layoutSections);
  const names: Record<string, string> = {};
  for (const databaseId of new Set(sections.flatMap((section) => (section.kind === "view" ? [(section as ViewSection).databaseId] : [])))) {
    const shown = yield* readShownDatabase(tx, databaseId);
    for (const { id, name } of [...(shown?.views ?? []), ...(shown?.relations ?? [])]) names[id] = name;
  }
  return names;
}
