import { useState } from "react";
import { View } from "react-native";
import { MenuButton, type MenuItem } from "../../../modules/controls";
import { NativeSidebarGrid, type ShortcutEvent } from "../../../modules/shell";
import { hitTarget, layout, space } from "../../design/tokens";
import { useTimer } from "../../plugins/timer/core/TimerProvider";
import { sidebarShortcuts, type Shortcut } from "../../sidebar/shortcuts";
import { useAccountPreferences, useAccountPresentation } from "./AccountProvider";
import { SettingsText } from "./SettingsUI";

function Grid({ items, hidden, edit }: { items: Shortcut[]; hidden: boolean; edit: (event: ShortcutEvent) => void }) {
  const { t } = useAccountPresentation();
  const [height, setHeight] = useState(16 + Math.ceil(items.length / 3) * 50);
  return (
    <NativeSidebarGrid
      style={{ height, alignSelf: "center", width: "100%", maxWidth: layout.sidebar.width }}
      configuration={JSON.stringify({
        items,
        hidden,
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
  } = useAccountPreferences();
  const { snapshot: timer } = useTimer();
  const [pending, setPending] = useState<Record<string, { show: boolean }>>({});
  if (!preferences.ready || !session || !store) return <SettingsText kind="detail">{t("common.loading")}</SettingsText>;
  const items = sidebarShortcuts({
    t,
    guest,
    inbox: preferences.hasInbox,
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
    const target = visible.find(({ id }) => id === event.target);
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

  const moves = new Map<string, ShortcutEvent>();
  const menu = visible.map(({ id, title, symbol }, index): MenuItem => ({
    type: "menu",
    title,
    symbol,
    children: [-1, 1].flatMap((step) => {
      const target = visible[index + step];
      if (!target) return [];
      const key = id + "." + target.id;
      moves.set(key, { action: "move", id, target: target.id });
      return [{ id: key, title: t(step < 0 ? "mobileSidebar.earlier" : "mobileSidebar.later"), symbol: step < 0 ? "arrow.up" : "arrow.down" }];
    }),
  }));
  return (
    <View style={{ gap: space[2] }}>
      <SettingsText kind="detail">{t("mobileSidebar.shortcutHelp")}</SettingsText>
      {!!visible.length && <Grid items={visible} hidden={false} edit={edit} />}
      {visible.length > 1 && (
        <MenuButton
          title={t("mobileSidebar.reorder")}
          symbol="arrow.up.arrow.down"
          items={menu}
          style={{ alignSelf: "center", minHeight: hitTarget.min, maxWidth: "100%" }}
          onPick={(key) => {
            const move = moves.get(key);
            if (move) edit(move);
          }}
        />
      )}
      {!!hidden.length && (
        <>
          <SettingsText kind="header">{t("mobileSidebar.hiddenShortcuts")}</SettingsText>
          <Grid items={hidden} hidden edit={edit} />
        </>
      )}
    </View>
  );
}
