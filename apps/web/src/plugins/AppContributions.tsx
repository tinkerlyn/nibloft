import { memo, type ComponentType } from "react";
import type { SidebarItem } from "@nibloft/shared";
import { useCloseSidebar } from "../components/SidebarLayout";
import { useRegisterActions } from "../lib/actions";
import { PluginBoundary } from "./PluginBoundary";
import { appWidgets, pluginActions, pluginSidebarItems, useAppPluginsVersion, type PluginSidebarItem } from "./registry";

/** Widgets and commands belong to the whole app, outside both panes. */
export function PluginAppWidgets() {
  useAppPluginsVersion();
  useRegisterActions(pluginActions);
  return appWidgets().map(([id, Widget]) => <WidgetSlot key={id} Widget={Widget} />);
}

/**
 * One plugin's widget. Memoized: the app's frame re-renders on every navigation, and a widget that registers
 * something from an effect would otherwise be drawn again, register again, and so on.
 */
const WidgetSlot = memo(function WidgetSlot({ Widget }: { Widget: ComponentType<Record<string, never>> }) {
  return (
    <div className="print:hidden">
      <PluginBoundary resetOn={Widget}>
        <Widget />
      </PluginBoundary>
    </div>
  );
});

export function PluginSidebarItems({ hidden }: { hidden: ReadonlySet<SidebarItem> }) {
  useAppPluginsVersion();
  return pluginSidebarItems()
    .filter(([id]) => !hidden.has(`plugin:${id}`))
    .map(([id, item]) => (
      <PluginBoundary key={id} resetOn={item}>
        <PluginSidebarButton id={id} item={item} />
      </PluginBoundary>
    ));
}

function PluginSidebarButton({ id, item }: { id: string; item: PluginSidebarItem }) {
  const close = useCloseSidebar();
  const { Badge } = item;
  if (item.visible && !item.visible()) return null;
  return (
    <button
      type="button"
      data-plugin-sidebar-item={id}
      className="mx-2 mb-1 flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200/50 dark:text-neutral-400 dark:hover:bg-neutral-800/60"
      onClick={() => {
        close();
        item.onClick();
      }}
    >
      <span className="w-4 shrink-0 text-center" aria-hidden>
        {item.icon}
      </span>
      <span className="truncate">{item.label}</span>
      {Badge && (
        <span className="ml-auto shrink-0">
          <PluginBoundary resetOn={Badge}>
            <Badge />
          </PluginBoundary>
        </span>
      )}
    </button>
  );
}
