import type { CellValue, DatabaseProperty } from "../reuse/database";
import { cellWriteReason, createReason } from "./cells/core/value";
import { rowDefaults } from "./defaults";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "./model";
import type { PageFrame } from "../sync/types";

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
) {
  if (cellWriteReason(info, canEdit, prop, previous)) throw new Error("This cell cannot be edited.");
  const release = model.protectViewing?.(selection);
  try {
    await model.setCells(selection, rowId, { [prop.id]: value });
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
) {
  if (createReason(info)) return;
  const id = makeId();
  await model.createRow(selection, { id, ...rowDefaults(info, accountId, weekStartsOn, group), after });
  return id;
}
