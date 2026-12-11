import { ActionSheetIOS, Alert } from "react-native";
import type { CellValue, DatabaseProperty, DatabaseRow } from "../reuse/database";
import type { useAccountPresentation } from "../account/preferences/AccountProvider";
import { createReason, reorderReason } from "./cells/core/value";
import type { RelatedRowDraft, ViewInfo, ViewRow } from "./model";
import type { CellDraftSlot } from "./cells/core/drafts";

export type RowActions = {
  open(rowId: string): void;
  inspect(rowId: string): void;
  create(after?: string, group?: string): Promise<void>;
  commit(rowId: string, prop: DatabaseProperty, value: CellValue, expected?: CellValue, relatedRows?: readonly RelatedRowDraft[]): Promise<void>;
  canEdit(rowId: string): boolean;
  duplicate?: (row: DatabaseRow) => (() => void) | undefined;
  retainDraft?: () => () => void;
  draft?: (rowId: string, propertyId: string) => CellDraftSlot | undefined;
};

type MenuAction = { label: string; run: () => void };
type MenuItem = { label: string; run?: () => void; disabled?: boolean };

export function rowMenu(
  t: ReturnType<typeof useAccountPresentation>["t"],
  info: ViewInfo,
  row: ViewRow,
  actions: RowActions,
  group?: string,
  editTitle?: MenuAction,
) {
  const { id } = row.row;
  const duplicate = actions.duplicate?.(row.row);
  const createDisabled = createReason(info);
  const reorderDisabled = reorderReason(info);
  const items: MenuItem[] = [
    { label: t("database.openFull"), run: () => actions.open(id) },
    { label: t("mobileDatabase.openInspector"), run: () => actions.inspect(id) },
    ...(editTitle ? [editTitle] : []),
    ...(duplicate ? [{ label: t("page.duplicate"), run: duplicate }] : []),
    {
      label: t("table.addRowBelow"),
      disabled: !!createDisabled,
      run: () => {
        void actions.create(id, group).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
      },
    },
    { label: t("mobileDatabase.reorder"), disabled: !!reorderDisabled },
    { label: t("common.cancel") },
  ];
  return {
    actions: items.flatMap(({ label, run, disabled }) => (run && !disabled ? [{ label, run }] : [])),
    show: () =>
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: items.map(({ label }) => label),
          title: row.row.title || t("common.untitled"),
          message: [...new Set([createDisabled, reorderDisabled])]
            .filter((key) => key !== undefined)
            .map((key) => t(key))
            .join("\n"),
          cancelButtonIndex: items.length - 1,
          disabledButtonIndices: items.flatMap(({ disabled }, index) => (disabled ? [index] : [])),
        },
        (index) => {
          const item = items[index];
          if (!item?.disabled) item?.run?.();
        },
      ),
  };
}
