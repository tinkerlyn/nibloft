import { eq } from "drizzle-orm";
import { ROW_TEXT, withStartingStatus, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { queueRowCreation } from "./automations.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { findRowTemplate, listsOfOwnedRows } from "./databases.js";
import { notFound } from "./http.js";
import { withoutNumbers } from "./item-keys.js";
import { assertJsonPageType } from "./page-creation.js";
import { initJsonBody, isTypedPage } from "./page-types.js";
import { nextPosition } from "./pages.js";
import { recordChanges } from "./row-changes.js";
import { finishRow, insertRow, prepareRow, projectWanted, type NewRow } from "./row-creation.js";
import { keepPresetLinks, projectIn, requireRowMaker } from "./row-rights.js";
import { checkRoleLinks } from "./subitems.js";
import { newUnreservedPageId } from "./page-ids.js";
import { copyTree } from "./templates.js";

export type StandardRow = Omit<NewRow, "id"> & {
  templateId?: string | null;
  /**
   * For a row that a device has already, as a Document: the fields written there since it was made (`title`, `p:<column>`,
   * `ROW_TEXT`), which follow it. They win, so a template leaves them out, and its text too where the page has some. One that
   * is no Document gives its cells only.
   */
  written?: readonly string[];
};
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

/** Whether the title of a row was written on its device: by itself, or as the cell it also is. */
const titleWritten = ({ written }: StandardRow, properties: DatabaseProperty[]) =>
  !!written && (written.includes("title") || properties.some(({ id, type }) => type === "title" && written.includes("p:" + id)));

/** The cells of a template without those written on the row meanwhile. */
function presetCells({ written }: StandardRow, props: unknown) {
  const cells = { ...(props as Record<string, CellValue> | null) };
  for (const field of written ?? []) if (field.startsWith("p:")) delete cells[field.slice(2)];
  return cells;
}

/** What `withStandardRowCreation` copies of a template for a row that a device has already. All of it: undefined. */
function partOf(db: DbLike, { written }: StandardRow, templateId: string): "frame" | "cells" | undefined {
  if (!written) return undefined;
  const template = db.select({ kind: pages.kind, pageType: pages.pageType }).from(pages).where(eq(pages.id, templateId)).get()!;
  return isTypedPage(template) ? "cells" : written.includes(ROW_TEXT) ? "frame" : undefined;
}

/** The cells a row gets with its template, before it is there. */
export function plannedRowValues(tx: DbLike, row: StandardRow & { templateId: string }, prepared: ReturnType<typeof prepareRow>) {
  const template = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, row.templateId)).get();
  return templateRowValues(tx, row.userId, row.databaseId, prepared, presetCells(row, template?.props), prepared.values);
}

/** A row with the cells of its template, for when the rest of it can't be copied: without text, cover and files. */
export function writeTemplateCells(tx: DbLike, row: StandardRow & { templateId: string }, id: string) {
  const prepared = prepareRow(tx, { ...row, id });
  const { properties } = prepared;
  const values = plannedRowValues(tx, row, prepared);
  for (const prop of properties) if (prop.type === "file" && !Object.hasOwn(prepared.values, prop.id)) delete values[prop.id];
  checkRoleLinks(tx, row.databaseId, properties, id, values);
  const title = row.title ?? (titleWritten(row, properties) ? undefined : findRowTemplate(tx, row.databaseId, row.templateId)?.title);
  insertRow(tx, { ...row, id, title }, { ...prepared, values: { ...prepared.values, ...values } });
  return id;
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
    only: partOf(db, input, template.id),
    requireParent: (tx) => requireRowMaker(tx, userId, databaseId, input.whole).page,
    onFilesCopied: app.extractor.wake,
    onCreate(tx, copiedId) {
      const live = standardRowTemplate(tx, { ...input, templateId: template.id });
      const row = { ...input, id: copiedId, templateProject: live.templateProject };
      const prepared = prepareRow(tx, row);
      const { properties, values, title } = prepared;
      const copy = tx.select({ props: pages.props, title: pages.title }).from(pages).where(eq(pages.id, copiedId)).get()!;
      const props = templateRowValues(tx, userId, databaseId, prepared, presetCells(input, copy.props), values);
      checkRoleLinks(tx, databaseId, properties, copiedId, props);
      tx.update(pages)
        .set({ props, title: title ?? input.title ?? (titleWritten(input, properties) ? "" : copy.title) })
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
