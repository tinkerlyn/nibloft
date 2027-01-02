import type { CellValue, DatabaseProperty, DatabaseRow, LinkChange, RowPlace } from "../reuse/database";
import { advancedCells, scopedCellReason } from "./cells/advanced/registry";
import { cellWriteReason, createReason, writeReason } from "./cells/core/value";
import { rowDefaults } from "./defaults";
import { withProject, type AskProject } from "./newRow";
import type { DatabaseModel, DatabaseSelection, RelatedRowDraft, RowCreate, ViewInfo } from "./model";
import type { NewOption } from "./offers";
import type { PageFrame } from "../sync/types";
import type { PluginCatalog } from "../plugins/fallback/catalog";
import { EditRefused } from "./refusals";
import { canConfigureProperties } from "./schema/choices";

export function canEditCatalogRow(frame: Pick<PageFrame, "locked" | "role"> | undefined) {
  return !frame?.locked && (!frame || frame.role === "full" || frame.role === "editor");
}

export async function commitDatabaseCell(
  model: Pick<DatabaseModel, "setCells"> & Partial<Pick<DatabaseModel, "protectViewing">>,
  selection: DatabaseSelection,
  info: ViewInfo,
  canEdit: boolean,
  rowId: string,
  prop: DatabaseProperty,
  value: CellValue,
  previous: CellValue = value,
  expected?: CellValue,
  relatedRows?: readonly RelatedRowDraft[],
  /** A file cell's merged draft: the value the cell must still hold, local edits included, or `CellChanged` is thrown. */
  live?: CellValue,
  /** What it changes in a relation, sent in place of the list. */
  links?: LinkChange,
) {
  const reason =
    prop.type === "plugin" ? writeReason(info, canEdit) : (scopedCellReason(prop.type, !!selection.rowId) ?? cellWriteReason(info, canEdit, prop, previous));
  if (reason || (prop.type === "plugin" && expected === undefined))
    throw new EditRefused(reason ?? "mobileDatabase.propertyReadOnly", "This cell cannot be edited.");
  const release = model.protectViewing?.(selection);
  try {
    const values = { [prop.id]: value };
    if (advancedCells.has(prop.type))
      await model.setCells(selection, rowId, values, {
        checkAdvancedChoices: true,
        ...(relatedRows?.length && { relatedRows: { propertyId: prop.id, rows: relatedRows } }),
        ...(links && { links: { [prop.id]: links } }),
        ...(prop.type === "file" && live !== undefined && { live: { [prop.id]: live } }),
      });
    else if (expected !== undefined) await model.setCells(selection, rowId, values, { expected: { [prop.id]: expected } });
    else await model.setCells(selection, rowId, values);
  } finally {
    release?.();
  }
}

export type RowMove = {
  rowId: string;
  /** The cells that take it to another column, another row of columns or another day. */
  writes?: readonly { prop: DatabaseProperty; value: CellValue; previous: CellValue; links?: LinkChange }[];
  /** Beside which row it goes in the manual order. */
  place?: RowPlace;
};

/** Moves a row to other groups and to another place: one edit, that is made whole or not at all. */
export async function commitRowMove(
  model: Pick<DatabaseModel, "setCells"> & Partial<Pick<DatabaseModel, "protectViewing">>,
  selection: DatabaseSelection,
  info: ViewInfo,
  canEdit: boolean,
  { rowId, writes = [], place }: RowMove,
) {
  // The order belongs to the database: a row that is locked itself can still be put elsewhere in it.
  if (place && !info.canReorder) throw new EditRefused("mobileDatabase.reorderUnavailable", "Rows can't be put in order here.");
  for (const { prop, previous } of writes) {
    const reason =
      prop.type === "plugin" ? writeReason(info, canEdit) : (scopedCellReason(prop.type, !!selection.rowId) ?? cellWriteReason(info, canEdit, prop, previous));
    if (reason) throw new EditRefused(reason, "This cell cannot be edited.");
  }
  if (!writes.length && !place) return;
  const plugins = writes.filter(({ prop }) => prop.type === "plugin");
  const release = model.protectViewing?.(selection);
  try {
    await model.setCells(selection, rowId, Object.fromEntries(writes.map(({ prop, value }) => [prop.id, value])), {
      ...(place && { place }),
      ...(writes.some(({ links }) => links) && { links: Object.fromEntries(writes.flatMap(({ prop, links }) => (links ? [[prop.id, links]] : []))) }),
      ...(writes.some(({ prop }) => advancedCells.has(prop.type)) && { checkAdvancedChoices: true }),
      ...(plugins.length && { expected: Object.fromEntries(plugins.map(({ prop, previous }) => [prop.id, previous])) }),
    });
  } finally {
    release?.();
  }
}

export async function createDatabaseRow(
  model: Pick<DatabaseModel, "createRow">,
  selection: DatabaseSelection,
  info: ViewInfo,
  accountId: string,
  weekStartsOn: 0 | 1,
  makeId: () => string,
  {
    after,
    group,
    lane,
    plugins,
    pageType,
    values,
    ask,
    near,
  }: {
    after?: string;
    group?: string;
    lane?: string;
    plugins?: PluginCatalog;
    pageType?: RowCreate["pageType"];
    /** Values over the view's defaults: a calendar's new row takes the day it was added on, as on the web. */
    values?: Record<string, CellValue>;
    /** Asks for the project of somebody who may make rows in some only. */
    ask?: AskProject;
    /** The row it goes below. */
    near?: DatabaseRow;
  } = {},
) {
  if (createReason(info)) return;
  const defaults = rowDefaults(info, accountId, weekStartsOn, group, plugins, lane);
  const draft = await withProject(info, { ...defaults, ...(values && { values: { ...defaults.values, ...values } }) }, ask, near);
  if (!draft) return;
  const id = makeId();
  await model.createRow(selection, { id, ...draft, after, pageType: pageType ?? draft.pageType });
  return id;
}

/** The sidebar can target a database that has no mounted view. Use its cached view first. */
export async function createSidebarRow(
  model: DatabaseModel,
  databaseId: string,
  pageType: NonNullable<RowCreate["pageType"]>,
  accountId: string,
  weekStartsOn: 0 | 1,
  makeId: () => string,
  options: { online: boolean; viewId?: string; plugins?: PluginCatalog },
) {
  const selection = { databaseId };
  const release = await model.retainForViewing(selection);
  const view = model.openView(selection, { viewId: options.viewId, weekStartsOn, fallbackToFirst: true });
  try {
    let snapshot = await view.read(0, 0);
    if (!snapshot && options.online) {
      await model.refreshForViewing(selection);
      snapshot = await view.read(0, 0);
    }
    if (!snapshot) return;
    return await createDatabaseRow(model, selection, snapshot.info, accountId, weekStartsOn, makeId, { pageType, plugins: options.plugins });
  } finally {
    view.close();
    release();
  }
}

/** Resolves once the property, as the replica shows it, holds the option; the server must apply it first. */
export async function waitForOption(read: () => DatabaseProperty | undefined, optionId: string, timeout = 20_000, step = 200) {
  for (let waited = 0; ; waited += step) {
    if (read()?.config.options?.some((option) => option.id === optionId)) return;
    if (waited >= timeout) throw new Error("The new option has not arrived from the server.");
    await new Promise((resolve) => setTimeout(resolve, step));
  }
}

export function optionCreator(
  model: Pick<DatabaseModel, "addOption" | "supportsPropertyCommands"> | undefined,
  selection: DatabaseSelection,
  info: ViewInfo,
  latest: () => ViewInfo | undefined,
  makeId: () => string,
  send: () => void,
) {
  return (prop: DatabaseProperty) => {
    if (!model?.supportsPropertyCommands() || !canConfigureProperties(selection, info.schema)) return;
    if (prop.type !== "select" && prop.type !== "multi_select" && prop.type !== "status") return;
    return async (name: string, option?: NewOption) => {
      const id = await model.addOption(selection, prop, name, makeId, option);
      send();
      await waitForOption(() => latest()?.schema.properties.find((entry) => entry.id === prop.id), id);
      return id;
    };
  };
}
