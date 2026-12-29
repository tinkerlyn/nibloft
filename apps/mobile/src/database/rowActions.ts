import { subItemProps, type LinkChange, type OrderStep, type CellValue, type DatabaseProperty, type DatabaseRow } from "../reuse/database";
import type { useAccountPresentation } from "../account/preferences/AccountProvider";
import { pageTypeGlyph } from "../design/tokens";
import type { NativeMenuItem } from "../../modules/popover";
import { createReason, reorderReason } from "./cells/core/value";
import type { RelatedRowDraft, ViewInfo, ViewRow } from "./model";
import type { CreateOption } from "./cells/popover/PopoverCellEditor";
import type { CellDraftSlot } from "./cells/core/drafts";
import { sortedBy, sortNames, STEP_LABELS, STEP_SYMBOLS, stepsFor } from "./ordering";
import type { RowMove } from "./writes";

type Translate = ReturnType<typeof useAccountPresentation>["t"];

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
    links?: LinkChange,
  ): Promise<void>;
  canEdit(rowId: string): boolean;
  duplicate?: (row: DatabaseRow) => (() => void) | undefined;
  retainDraft?: () => () => void;
  draft?: (rowId: string, propertyId: string) => CellDraftSlot | undefined;
  /** Moves a row to other groups, to another place among the rows, or both, in one edit. Absent when rows can't be edited. */
  move?: (move: RowMove) => Promise<void>;
  /** Moves a row one step, or to an end, among those of its group (a group's key, or a `boardCellKey`). */
  step?: (row: ViewRow, step: OrderStep, group?: string) => void;
  /** Adds an option to a select, status or multi-select property and returns its id. */
  createOption?: (prop: DatabaseProperty) => CreateOption | undefined;
};

/** “Add row below” omits PDFs because the file picker can only append a row. */
export function newRowChoices(t: Translate, types: readonly string[], includeFile = false) {
  const surfaces = (["notebook", "whiteboard"] as const).filter((type) => types.includes(type));
  return [
    { id: "document" as const, title: t("table.newRow"), symbol: "plus" },
    ...surfaces.map((type) => ({ id: type, title: t(`pageType.${type}`), symbol: pageTypeGlyph[type].sfSymbol })),
    ...(includeFile ? [{ id: "file" as const, title: t("typedCreate.file"), symbol: pageTypeGlyph.file.sfSymbol }] : []),
  ];
}

/** The steps a row can take in the manual order, for its menu and for VoiceOver. */
export function stepItems(t: Translate, info: ViewInfo, row: ViewRow, actions: Pick<RowActions, "step">, group?: string): RowMenuItem[] {
  const { step: move } = actions;
  if (!move) return [];
  return stepsFor(info, row).map((step) => ({
    id: "order:" + step,
    title: t(STEP_LABELS[step]),
    symbol: STEP_SYMBOLS[step],
    group: "order",
    run: () => move(row, step, group),
  }));
}

type MenuAction = { label: string; run: () => void };
export type RowMenuItem = NativeMenuItem & { run?: () => void };
type Item = RowMenuItem;

/**
 * The row's actions as a native UIMenu: anchored to the row's "⋯" button and shown as its context menu.
 * Unavailable actions stay in the menu, disabled, with the reason as their subtitle.
 */
export function rowMenu(
  t: Translate,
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
  const steps = omit.includes("reorder") ? [] : stepItems(t, info, row, actions, group);
  const reorderDisabled = !steps.length && !omit.includes("reorder") && reorderReason(info);
  const sorts = sortedBy(info);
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
    // The steps, or why there are none. A row that is alone in its group has nowhere to go: nothing to say either.
    ...(reorderDisabled
      ? [
          {
            id: "reorder",
            title: t("mobileDatabase.reorder"),
            symbol: "arrow.up.arrow.down",
            group: "order",
            disabled: true,
            subtitle: reorderDisabled === "order.sortedBy" ? t(reorderDisabled, { names: sortNames(sorts) }) : t(reorderDisabled),
          },
        ]
      : steps),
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
