import { eq } from "drizzle-orm";
import { withStartingStatus, type CellValue } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { queueRowCreation } from "./automations.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { findRowTemplate, listsOfOwnedRows } from "./databases.js";
import { notFound } from "./http.js";
import { withoutNumbers } from "./item-keys.js";
import { assertJsonPageType } from "./page-creation.js";
import { initJsonBody } from "./page-types.js";
import { nextPosition } from "./pages.js";
import { recordChanges } from "./row-changes.js";
import { finishRow, insertRow, prepareRow, projectWanted, type NewRow } from "./row-creation.js";
import { keepPresetLinks, projectIn, requireRowMaker } from "./row-rights.js";
import { checkRoleLinks } from "./subitems.js";
import { newUnreservedPageId } from "./page-ids.js";
import { copyTree } from "./templates.js";

export type StandardRow = Omit<NewRow, "id"> & { templateId?: string | null };
export type StandardRowWrite = (tx: DbLike) => string;
type Commit<T> = { value: T; created: boolean };

/**
 * The template a new row is made from. Somebody who may make rows in some projects only has the templates of these projects, each
 * for rows of its own project (`templateProject`), and is not told of any other. The default one is left out where it isn't one.
 */
export function standardRowTemplate(db: DbLike, input: StandardRow) {
  const { page: database, within } = requireRowMaker(db, input.userId, input.databaseId, input.whole);
  assertJsonPageType(db, input.pageType, input.templateId);
  const templateId = input.templateId === undefined && !input.pageType ? database.defaultTemplateId : input.templateId;
  const template = templateId ? findRowTemplate(db, database.id, templateId) : undefined;
  if (input.templateId && !template) throw notFound();
  if (!within || !template) return { database, template };
  const templateProject = projectIn(within.column, db.select({ props: pages.props }).from(pages).where(eq(pages.id, template.id)).get()?.props);
  const theirs = templateProject !== null && within.projects.has(templateProject);
  if (input.templateId) {
    if (!theirs) throw notFound();
    return { database, template, templateProject };
  }
  // Nobody named this one: it doesn't choose the project either.
  if (!theirs || projectWanted(db, { ...input, id: "" }, within) !== templateProject) return { database, template: undefined };
  return { database, template, templateProject };
}

export function writeStandardBlankRow(tx: DbLike, input: StandardRow, id?: string) {
  requireRowMaker(tx, input.userId, input.databaseId, input.whole);
  assertJsonPageType(tx, input.pageType, input.templateId);
  const page = insertRow(tx, { ...input, id: id ?? newUnreservedPageId(tx) });
  initJsonBody(tx, page);
  return page.id;
}

export function templateRowValues(
  tx: DbLike,
  userId: string,
  databaseId: string,
  { properties, sent }: Pick<ReturnType<typeof prepareRow>, "properties" | "sent">,
  defaults: Record<string, CellValue> | null,
  values: Record<string, CellValue>,
) {
  const props = withoutNumbers(properties, defaults ?? {});
  // Rows that belong to one row at a time (sub-items, a project's items) don't move to each row made from a template.
  for (const { id } of listsOfOwnedRows(tx, properties)) delete props[id];
  for (const [key, value] of Object.entries(values)) {
    if (value === null) delete props[key];
    else props[key] = value;
  }
  keepPresetLinks(tx, userId, databaseId, properties, props);
  return withStartingStatus(sent, props, new Set([...Object.keys(props), ...Object.keys(values)]));
}

/** Stage optional template files, then use the same row write in the caller's transaction. */
export async function withStandardRowCreation<T>(
  app: FastifyInstance,
  input: StandardRow,
  change: ChangeContext,
  notify: boolean,
  commit: (write: StandardRowWrite) => Commit<T>,
  rootId?: string,
) {
  const { db } = app;
  const { userId, databaseId } = input;
  const { database, template, templateProject } = standardRowTemplate(db, input);
  const finish = (tx: DbLike, id: string) => {
    if (notify) queueRowCreation(tx, databaseId, id);
    return id;
  };
  if (!template) {
    return commit((tx) => recordChanges(tx, change, () => finish(tx, writeStandardBlankRow(tx, input, rootId)))).value;
  }
  prepareRow(db, { ...input, id: rootId ?? newUnreservedPageId(db), templateProject });
  let result!: Commit<T>;
  let createdId: string;
  await copyTree(db, app.collab, app.config.dataDir, template.id, {
    // A new row, not a copy, for whoever reads the record.
    change,
    workspaceId: database.workspaceId,
    parentId: databaseId,
    rootId,
    position: nextPosition(db, database.workspaceId, databaseId),
    userId,
    requireParent: (tx) => requireRowMaker(tx, userId, databaseId, input.whole).page,
    onFilesCopied: app.extractor.wake,
    onCreate(tx, copiedId) {
      const live = standardRowTemplate(tx, { ...input, templateId: template.id });
      const row = { ...input, id: copiedId, templateProject: live.templateProject };
      const prepared = prepareRow(tx, row);
      const { properties, values, title } = prepared;
      const copy = tx.select({ props: pages.props, title: pages.title }).from(pages).where(eq(pages.id, copiedId)).get()!;
      const props = templateRowValues(tx, userId, databaseId, prepared, copy.props as Record<string, CellValue> | null, values);
      checkRoleLinks(tx, databaseId, properties, copiedId, props);
      tx.update(pages)
        .set({ props, title: title ?? input.title ?? copy.title })
        .where(eq(pages.id, copiedId))
        .run();
      finishRow(tx, row, properties, props);
      createdId = finish(tx, copiedId);
    },
    commitCopy(writeCopy) {
      result = commit((tx) =>
        recordChanges(tx, change, () => {
          writeCopy(tx);
          return createdId;
        }),
      );
      return result.created;
    },
  });
  return result.value;
}

export async function dispatchStandardRowCreation(app: FastifyInstance, req: FastifyRequest) {
  const dispatch = app.automations.drainRowCreations().catch((err) => req.log.warn({ err }, "Couldn't dispatch a row creation"));
  await Promise.race([dispatch, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
}
