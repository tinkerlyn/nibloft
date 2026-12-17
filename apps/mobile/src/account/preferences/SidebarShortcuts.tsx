import { useState } from "react";
import { View } from "react-native";
import { NativeSidebarGrid, type ShortcutEvent } from "../../../modules/shell";
import { accountKey } from "../../connection/types";
import { layout, space } from "../../design/tokens";
import { useTimer } from "../../plugins/timer/core/TimerProvider";
import { sidebarShortcuts, type Shortcut } from "../../sidebar/shortcuts";
import { useAccountPreferences, useAccountPresentation } from "./AccountProvider";
import { SettingsSwitch, SettingsText } from "./SettingsUI";
import { useShortcutLayout } from "./sidebarShortcutLayout";

function Grid({ items, hidden, fullWidth, edit }: { items: Shortcut[]; hidden: boolean; fullWidth: boolean; edit: (event: ShortcutEvent) => void }) {
  const { t } = useAccountPresentation();
  const { columnMinWidth, minRowHeight, gap, inset } = layout.sidebarShortcuts;
  const columns = fullWidth ? 1 : Math.max(1, Math.floor((layout.sidebar.width - 2 * inset + gap) / (columnMinWidth + gap)));
  const rows = Math.ceil(items.length / columns);
  const estimatedHeight = 2 * inset + rows * minRowHeight + Math.max(0, rows - 1) * gap;
  const [height, setHeight] = useState<number>();
  return (
    <NativeSidebarGrid
      style={{ height: height ?? estimatedHeight, alignSelf: "center", width: "100%", maxWidth: layout.sidebar.width }}
      configuration={JSON.stringify({
        items,
        hidden,
        fullWidth,
        action: t(hidden ? "common.show" : "mobileSidebar.hideShortcut"),
        earlier: t("mobileSidebar.earlier"),
        later: t("mobileSidebar.later"),
      })}
      onGridHeight={({ nativeEvent }) => setHeight(nativeEvent.height)}
      onShortcut={({ nativeEvent }) => edit(nativeEvent)}
    />
  );
}

export function SidebarShortcuts({ guest, save }: { guest: boolean; save: (work: Promise<unknown>) => void }) {
  const { t } = useAccountPresentation();
  const {
    view: { preferences, store },
    session,
    account,
  } = useAccountPreferences();
  const [fullWidth, setFullWidth] = useShortcutLayout(account && accountKey(account.identity));
  const { snapshot: timer } = useTimer();
  const [pending, setPending] = useState<Record<string, { show: boolean }>>({});
  if (!preferences.ready || !session || !store) return <SettingsText kind="detail">{t("common.loading")}</SettingsText>;
  const items = sidebarShortcuts({
    t,
    guest,
    timer: timer.enabled,
    hidden: preferences.values.sidebarHidden,
    order: preferences.shortcutOrder,
  });
  for (const tile of items) {
    const tap = pending[tile.id];
    if (tap) tile.hidden = !tap.show;
  }
  const visible = items.filter((item) => !item.hidden);
  const hidden = items.filter((item) => item.hidden);
  function edit(event: ShortcutEvent) {
    // A native menu or drag can outlive a permission, visibility or plugin change.
    const source = items.find(({ id }) => id === event.id);
    if (!source || !session || !store) return;
    if (event.action !== "move") {
      const show = event.action === "show";
      if (source.hidden !== show) return;
      // Apply each tap immediately, then hand back to the published SQLite snapshot.
      // An older write completing must never undo a newer tap on this shortcut.
      const tap = { show };
      setPending((current) => ({ ...current, [source.id]: tap }));
      save(
        session.setSidebar(source.item, show).finally(() =>
          setPending((current) => {
            if (current[source.id] !== tap) return current;
            const next = { ...current };
            delete next[source.id];
            return next;
          }),
        ),
      );
      return;
    }
    const target = visible.find(({ id }) => id === event.targetId);
    if (!target || source.hidden || source === target) return;
    save(
      store.moveShortcut({
        id: source.id,
        target: target.id,
        before: visible.indexOf(source) > visible.indexOf(target),
        visible: visible.map(({ id }) => id),
      }),
    );
  }

  return (
    <View style={{ gap: space[2] }}>
      <SettingsSwitch label={t("account.sidebarFullWidth")} value={fullWidth} onChange={setFullWidth} />
      <SettingsText kind="detail">{t("mobileSidebar.shortcutHelp")}</SettingsText>
      {!!visible.length && <Grid items={visible} hidden={false} fullWidth={fullWidth} edit={edit} />}
      {!!hidden.length && (
        <>
          <SettingsText kind="header">{t("mobileSidebar.hiddenShortcuts")}</SettingsText>
          <Grid items={hidden} hidden fullWidth={fullWidth} edit={edit} />
        </>
      )}
    </View>
  );
}
