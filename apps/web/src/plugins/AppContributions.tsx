import { Timer } from "lucide-react";
import { memo, type ComponentType } from "react";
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

/** One plugin's shortcut button, unless the plugin is gone or left it out for now. */
export function PluginSidebarShortcut({ id, wide }: { id: string; wide?: boolean }) {
  useAppPluginsVersion();
  const item = pluginSidebarItems().find(([key]) => key === id)?.[1];
  if (!item) return null;
  return (
    <PluginBoundary resetOn={item}>
      <PluginSidebarButton id={id} item={item} wide={wide} />
    </PluginBoundary>
  );
}

function PluginSidebarButton({ id, item, wide }: { id: string; item: PluginSidebarItem; wide?: boolean }) {
  const close = useCloseSidebar();
  const { Badge } = item;
  if (item.visible && !item.visible()) return null;
  return (
    <button
      type="button"
      data-plugin-sidebar-item={id}
      data-shortcut={`plugin:${id}`}
      title={item.label}
      aria-label={item.label}
      onClick={() => {
        close();
        item.onClick();
      }}
    >
      {id === "timer" ? (
        <Timer size={18} />
      ) : (
        <span aria-hidden className="text-base leading-none">
          {item.icon}
        </span>
      )}
      <span className={wide ? "min-w-0 truncate" : "hidden touch:block"}>{item.label}</span>
      {Badge && (
        <span className="nt-sidebar-badge">
          <PluginBoundary resetOn={Badge}>
            <Badge />
          </PluginBoundary>
        </span>
      )}
    </button>
  );
}
