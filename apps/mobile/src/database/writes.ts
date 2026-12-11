import type { CellValue, DatabaseProperty } from "../reuse/database";
import { cellWriteReason, createReason, writeReason } from "./cells/core/value";
import { rowDefaults } from "./defaults";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "./model";
import type { PageFrame } from "../sync/types";
import type { PluginCatalog } from "../plugins/fallback/catalog";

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
) {
  if (prop.type === "plugin" ? writeReason(info, canEdit) || expected === undefined : cellWriteReason(info, canEdit, prop, previous)) {
    throw new Error("This cell cannot be edited.");
  }
  const release = model.protectViewing?.(selection);
  try {
    const values = { [prop.id]: value };
    if (expected === undefined) await model.setCells(selection, rowId, values);
    else await model.setCells(selection, rowId, values, { expected: { [prop.id]: expected } });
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
  after?: string,
  group?: string,
  plugins?: PluginCatalog,
) {
  if (createReason(info)) return;
  const id = makeId();
  await model.createRow(selection, { id, ...rowDefaults(info, accountId, weekStartsOn, group, plugins), after });
  return id;
}
