import { Timer } from "lucide-react";
import { memo, useEffect, useRef, useSyncExternalStore, type ComponentType } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { useCloseSidebar } from "../components/SidebarLayout";
import { dismissToast, toast } from "../components/Toasts";
import { useRegisterActions } from "../lib/actions";
import { observePluginDenial, pluginPolicy, refreshClientPolicy, subscribeClientPolicy } from "../lib/client-policy";
import { PluginBoundary } from "./PluginBoundary";
import { appWidgets, capturePluginAccess, pluginActions, pluginSidebarItems, useAppPluginsVersion, type PluginSidebarItem } from "./registry";

/** Widgets and commands belong to the whole app, outside both panes. */
export function PluginAppWidgets() {
  useAppPluginsVersion();
  useRegisterActions(pluginActions);
  const policy = useSyncExternalStore(subscribeClientPolicy, pluginPolicy);
  const previous = useRef(policy);
  const qc = useQueryClient();
  useEffect(() => {
    window.addEventListener("storage", observePluginDenial);
    const focus = () => {
      if (!document.hidden) void refreshClientPolicy();
    };
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("storage", observePluginDenial);
      window.removeEventListener("focus", focus);
    };
  }, []);
  useEffect(() => {
    const before = previous.current;
    previous.current = policy;
    if (!policy) return;
    if (!policy.denied && before?.accountId === policy.accountId && before.denied) {
      void qc.invalidateQueries({ queryKey: ["plugins", policy.accountId] });
    }
    if (policy.denied) {
      const refresh = () => void refreshClientPolicy();
      const foreground = () => {
        if (!document.hidden) refresh();
      };
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", foreground);
      const notice = before?.accountId === policy.accountId && !before.denied ? toast({ text: t("policy.pluginsOff") }) : undefined;
      return () => {
        window.removeEventListener("focus", refresh);
        document.removeEventListener("visibilitychange", foreground);
        if (notice !== undefined) dismissToast(notice);
      };
    }
  }, [policy, qc]);
  return appWidgets().map(([id, Widget]) => <WidgetSlot key={`${id}:${policy?.generation}`} Widget={Widget} />);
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
  const allowed = capturePluginAccess(id);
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
        if (!allowed()) return;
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
