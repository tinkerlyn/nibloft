import { subItemProps, type CellValue, type DatabaseProperty, type DatabaseRow } from "../reuse/database";
import type { useAccountPresentation } from "../account/preferences/AccountProvider";
import { pageTypeGlyph } from "../design/tokens";
import type { NativeMenuItem } from "../../modules/popover";
import { createReason, reorderReason } from "./cells/core/value";
import type { RelatedRowDraft, ViewInfo, ViewRow } from "./model";
import type { CellDraftSlot } from "./cells/core/drafts";

export type RowActions = {
  open(rowId: string): void;
  inspect(rowId: string): void;
  /** `lane`: a board's row of columns (sub-group) the new row is added to. */
  create?: (group?: string, lane?: string) => void;
  createBelow(after: string, group?: string): void;
  /** Creates a sub-item of a row, as "Add a sub-item" on the web; absent when rows can't be created. */
  addSubItem?: (row: DatabaseRow) => void;
  commit(
    rowId: string,
    prop: DatabaseProperty,
    value: CellValue,
    expected?: CellValue,
    relatedRows?: readonly RelatedRowDraft[],
    live?: CellValue,
  ): Promise<void>;
  canEdit(rowId: string): boolean;
  duplicate?: (row: DatabaseRow) => (() => void) | undefined;
  retainDraft?: () => () => void;
  draft?: (rowId: string, propertyId: string) => CellDraftSlot | undefined;
  /** Adds an option to a select, status or multi-select property and returns its id. */
  createOption?: (prop: DatabaseProperty) => ((name: string) => Promise<string | undefined>) | undefined;
};

/** “Add row below” omits PDFs because the file picker can only append a row. */
export function newRowChoices(t: ReturnType<typeof useAccountPresentation>["t"], types: readonly string[], includeFile = false) {
  const surfaces = (["notebook", "whiteboard"] as const).filter((type) => types.includes(type));
  return [
    { id: "document" as const, title: t("table.newRow"), symbol: "plus" },
    ...surfaces.map((type) => ({ id: type, title: t(`pageType.${type}`), symbol: pageTypeGlyph[type].sfSymbol })),
    ...(includeFile ? [{ id: "file" as const, title: t("typedCreate.file"), symbol: pageTypeGlyph.file.sfSymbol }] : []),
  ];
}

type MenuAction = { label: string; run: () => void };
export type RowMenuItem = NativeMenuItem & { run?: () => void };
type Item = RowMenuItem;

/**
 * The row's actions as a native UIMenu: anchored to the row's "⋯" button and shown as its context menu.
 * Unavailable actions stay in the menu, disabled, with the reason as their subtitle.
 */
export function rowMenu(
  t: ReturnType<typeof useAccountPresentation>["t"],
  info: ViewInfo,
  row: ViewRow,
  actions: RowActions,
  group?: string,
  editTitle?: MenuAction,
  /** A view's own items (a board's "Move to…"), and the standard ones it leaves out. */
  { omit = [], extra = [] }: { omit?: readonly string[]; extra?: readonly RowMenuItem[] } = {},
) {
  const { id } = row.row;
  const duplicate = actions.duplicate?.(row.row);
  const createDisabled = createReason(info);
  const reorderDisabled = reorderReason(info);
  const items: Item[] = [
    { id: "open", title: t("database.openFull"), symbol: "arrow.up.left.and.arrow.down.right", group: "open", run: () => actions.open(id) },
    { id: "inspect", title: t("mobileDatabase.openInspector"), symbol: "sidebar.trailing", group: "open", run: () => actions.inspect(id) },
    ...(editTitle ? [{ id: "rename", title: editTitle.label, symbol: "pencil", group: "edit", run: editTitle.run }] : []),
    ...(duplicate ? [{ id: "duplicate", title: t("page.duplicate"), symbol: "plus.square.on.square", group: "edit", run: duplicate }] : []),
    {
      id: "below",
      title: t("table.addRowBelow"),
      symbol: "text.insert",
      group: "edit",
      disabled: !!createDisabled,
      subtitle: createDisabled && t(createDisabled),
      run: () => actions.createBelow(id, group),
    },
    ...(actions.addSubItem && subItemProps(info.schema.properties) && actions.canEdit(id)
      ? [{ id: "subItem", title: t("subItems.add"), symbol: "arrow.turn.down.right", group: "edit", run: () => actions.addSubItem!(row.row) }]
      : []),
    {
      id: "reorder",
      title: t("mobileDatabase.reorder"),
      symbol: "arrow.up.arrow.down",
      group: "edit",
      disabled: !!reorderDisabled,
      subtitle: reorderDisabled && t(reorderDisabled),
    },
  ].filter((item) => !omit.includes(item.id));
  items.push(...extra);
  const enabled = items.filter((item) => item.run && !item.disabled);
  return {
    /** Accessibility custom actions. */
    actions: enabled.map(({ title, run }) => ({ label: title, run: run! })),
    /** JSON for a native menu. */
    menu: JSON.stringify(items.map(({ run: _run, ...item }) => item)),
    run(itemId: string) {
      const item = enabled.find((entry) => entry.id === itemId);
      item?.run?.();
    },
  };
}
