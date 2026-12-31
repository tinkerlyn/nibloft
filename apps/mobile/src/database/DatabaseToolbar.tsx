import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { NativeSegmented, type NativeMenuItem } from "../../modules/popover";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { PageAction, PageMenu } from "../design/PageAction";
import { colors, hitTarget, space, typeScale } from "../design/tokens";
import type { ViewInfo } from "./model";

type Props = {
  info: Pick<ViewInfo, "views" | "view">;
  scale: number;
  selectView(id: string): void;
  addView?: () => void;
  rowChoices: readonly NativeMenuItem[];
  disabledReason?: string;
  insert(id: string): void;
  moreMenu: string;
  showPanel(id: string): void;
  /** In the place of the views, where there is one alone. */
  lead?: ReactNode;
  /** Whether one watches the view that is open. */
  bell?: ReactNode;
};

export function DatabaseToolbar({ info, scale, selectView, addView, rowChoices, disabledReason, insert, moreMenu, showPanel, lead, bell }: Props) {
  const { scheme, t } = useAccountPresentation();
  const inset = usePageInsetStyle();
  const [row, setRow] = useState(0);
  const [actions, setActions] = useState(0);
  const [measured, setMeasured] = useState<{ items: string; scale: number; width: number }>();
  const views = info.views.map((view) => ({ id: view.id, title: view.name || t(`view.${view.type}`) }));
  const items = JSON.stringify(views);
  // The room beside the actions, whether they are there or on a second line.
  const available = row - actions - space[1];
  // Size against this pane's remaining space. UIKit can refine the estimate, but its
  // initial width event may precede mounting. Never squeeze segments to fit.
  const estimate = views.length * Math.max(hitTarget.min, ...views.map((view) => space[6] + view.title.length * 9 * scale));
  const width = measured?.items === items && measured.scale === scale ? Math.max(views.length * hitTarget.min, measured.width) : estimate;
  const segmented = views.length <= 4 && scale < typeScale.accessibility && width <= available;
  const current = info.view?.id;
  const title = info.view ? info.view.name || t(`view.${info.view.type}`) : t("view.tabs");
  const pick = (id: string) => {
    if (id !== current) selectView(id);
  };
  const create = { scheme, title: t("table.newRow"), label: t("table.newRow"), symbol: "plus" };

  return (
    <View style={[styles.controls, inset, { borderColor: colors.separator[scheme] }]}>
      <View style={styles.row} onLayout={({ nativeEvent }) => setRow(nativeEvent.layout.width)}>
        {lead && <View style={styles.views}>{lead}</View>}
        {!!views.length && (
          <View style={styles.views}>
            {segmented ? (
              <NativeSegmented
                accessibilityLabel={t("view.tabs")}
                items={items}
                selected={current ?? ""}
                onSelect={({ nativeEvent }) => pick(nativeEvent.id)}
                onContentWidth={({ nativeEvent }) => setMeasured({ items, scale, width: nativeEvent.width })}
                style={{ height: hitTarget.min, width, maxWidth: "100%" }}
              />
            ) : (
              <PageMenu
                scheme={scheme}
                label={info.view ? t("view.tabs") + ", " + title : title}
                title={title}
                symbol="chevron.down"
                menu={JSON.stringify([
                  ...views.map((view) => ({ ...view, symbol: view.id === current ? "checkmark" : undefined, group: "views" })),
                  ...(addView ? [{ id: "add-view", title: t("view.add"), symbol: "plus", group: "add", disabled: views.length >= 64 }] : []),
                ])}
                onPick={(id) => (id === "add-view" ? addView?.() : pick(id))}
              />
            )}
          </View>
        )}
        <View style={styles.actions} onLayout={({ nativeEvent }) => setActions(nativeEvent.layout.width)}>
          {rowChoices.length > 1 && disabledReason === undefined ? (
            <PageMenu {...create} menu={JSON.stringify(rowChoices)} onPick={insert} />
          ) : (
            <PageAction {...create} disabled={disabledReason !== undefined} hint={disabledReason} onPress={() => insert("document")} />
          )}
          {bell}
          {moreMenu !== "[]" && <PageMenu scheme={scheme} label={t("mobileSidebar.more")} symbol="ellipsis" menu={moreMenu} onPick={showPanel} />}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  controls: { paddingHorizontal: space[2], paddingVertical: space[1], borderBottomWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[1] },
  // As wide as its names: what doesn't fit beside them goes to a second line before a name is cut. Not `flexShrink`: with
  // it Yoga cuts the name and keeps one line.
  views: { flexGrow: 1, flexBasis: "auto", minWidth: 144, maxWidth: "100%", alignItems: "flex-start" },
  actions: { flexDirection: "row", alignItems: "center", gap: space[1], maxWidth: "100%", marginStart: "auto" },
});
