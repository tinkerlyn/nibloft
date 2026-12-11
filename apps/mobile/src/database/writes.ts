import type { CellValue, DatabaseProperty } from "../reuse/database";
import { advancedCells, scopedCellReason } from "./cells/advanced/registry";
import { cellWriteReason, createReason, writeReason } from "./cells/core/value";
import { rowDefaults } from "./defaults";
import type { DatabaseModel, DatabaseSelection, RelatedRowDraft, ViewInfo } from "./model";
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
  relatedRows?: readonly RelatedRowDraft[],
) {
  const reason =
    prop.type === "plugin" ? writeReason(info, canEdit) : (scopedCellReason(prop.type, !!selection.rowId) ?? cellWriteReason(info, canEdit, prop, previous));
  if (reason || (prop.type === "plugin" && expected === undefined)) throw new Error("This cell cannot be edited.");
  const release = model.protectViewing?.(selection);
  try {
    const values = { [prop.id]: value };
    if (advancedCells.has(prop.type))
      await model.setCells(selection, rowId, values, {
        checkAdvancedChoices: true,
        ...(relatedRows?.length && { relatedRows: { propertyId: prop.id, rows: relatedRows } }),
      });
    else if (expected !== undefined) await model.setCells(selection, rowId, values, { expected: { [prop.id]: expected } });
    else await model.setCells(selection, rowId, values);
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
