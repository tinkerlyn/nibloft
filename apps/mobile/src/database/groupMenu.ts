import { AccessibilityInfo, ActionSheetIOS, Alert } from "react-native";
import type { useAccountPresentation } from "../account/preferences/AccountProvider";
import { canMoveBetweenGroups, type DatabaseProperty } from "../reuse/database";
import { cellValue, cellWriteReason, writeReason } from "./cells/core/value";
import type { ViewInfo } from "./model";
import { cardMoveWrites } from "./model/board";
import { failureKey } from "./refusals";
import type { RowActions, RowMenuItem } from "./rowActions";
import type { WindowRow } from "./table/window";

type Options = Pick<ReturnType<typeof useAccountPresentation>, "t" | "scheme"> & {
  info: ViewInfo;
  prop: DatabaseProperty;
  item: WindowRow;
  group: string;
  rowActions: RowActions;
};

/** "Move to…" of a line of a grouped list: the other groups, as in its menu on the web. */
export function groupMenu({ t, scheme, info, prop, item: { row }, group, rowActions }: Options): RowMenuItem | undefined {
  const canEdit = rowActions.canEdit(row.row.id);
  const reason = prop.type === "plugin" ? writeReason(info, canEdit) : cellWriteReason(info, canEdit, prop, cellValue(row, prop), row.marks[prop.id]);
  const targets = info.groups.filter(({ key }) => key !== group);
  if (!rowActions.move || reason || info.ordering !== "local" || !canMoveBetweenGroups(prop.type) || !targets.length) return;
  return {
    id: "move",
    title: t("mobileBoard.moveTo"),
    symbol: "arrow.right.square",
    group: "edit",
    run: () =>
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: t("mobileBoard.moveCard", { title: row.row.title || t("common.untitled") }),
          options: [...targets.map(({ label }) => label), t("common.cancel")],
          cancelButtonIndex: targets.length,
          userInterfaceStyle: scheme,
        },
        (index) => {
          const target = targets[index];
          if (!target) return;
          void rowActions.move!({ rowId: row.row.id, writes: cardMoveWrites(row.row, { prop, from: group, to: target.key }, undefined, info.schema.properties) }).then(
            () => AccessibilityInfo.announceForAccessibility(t("mobileBoard.moved", { name: target.label })),
            (error: unknown) => Alert.alert(t(failureKey(error))),
          );
        },
      ),
  };
}
