import { Bell, Home, Inbox, Library, ListChecks, Search, Share2, SquarePen, Waypoints, type LucideIcon } from "lucide-react";
import { NavLink } from "react-router-dom";
import { t, type SidebarItem } from "@nibloft/shared";
import { PluginSidebarShortcut } from "../plugins/AppContributions";
import { pluginSidebarItems, useAppPluginsVersion } from "../plugins/registry";
import { DEFAULT_SHORTCUTS, useSidebarFullWidth, useSidebarOrder } from "../lib/sidebarShortcuts";
import { captureShortcutLabel, isMac } from "./QuickCapture";

interface Props {
  userId: string;
  guest: boolean;
  hidden: ReadonlySet<SidebarItem>;
  due: number;
  search: () => void;
  capture: () => void;
}

/** The ids of every shortcut button there is now, in their default order: the built-in ones, then the plugins'. */
export function useShortcutIds() {
  useAppPluginsVersion();
  return [...DEFAULT_SHORTCUTS, ...pluginSidebarItems().map(([id]) => `plugin:${id}`)];
}

/** Only destinations get a persistent selection. Tools leave the current page in place. */
export function SidebarToolbar({ userId, guest, hidden, due, search, capture }: Props) {
  const order = useSidebarOrder(userId, useShortcutIds());
  const wide = useSidebarFullWidth(userId);
  const links: Record<string, [string, LucideIcon, string]> = {
    home: ["/", guest ? Share2 : Home, guest ? t("sidebar.shared") : t("home.title")],
    inbox: ["/inbox", Inbox, t("inbox.title")],
    tasks: ["/tasks", ListChecks, t("tasks.title")],
    reminders: ["/reminders", Bell, t("reminders.title")],
    library: ["/pages", Library, t("library.title")],
    graph: ["/graph", Waypoints, t("graph.title")],
  };
  // Hidden shortcuts keep their slot in the order; they are only left out here.
  const label = (text: string) => <span className={wide ? "min-w-0 truncate" : "hidden touch:block"}>{text}</span>;
  const searchLabel = t("search.button");
  const captureLabel = t("inbox.capture");

  const shortcut = (id: string) => {
    if (hidden.has(id as SidebarItem)) return null;
    const link = links[id];
    if (link) {
      if (guest && id !== "home" && id !== "reminders") return null;
      const [to, Icon, text] = link;
      const count = id === "reminders" && due > 0 ? due : 0;
      const title = count ? `${text} (${count})` : text;
      return (
        <NavLink key={id} to={to} end={to === "/"} title={title} aria-label={title} data-shortcut={id}>
          <Icon size={18} />
          {label(text)}
          {count > 0 && (
            <span
              data-reminders-due
              className={`min-w-4 rounded-full bg-red-600 px-1 text-[10px] leading-4 font-semibold text-white ${wide ? "ml-auto" : "absolute -top-1 -right-0.5"}`}
            >
              {count > 99 ? "99+" : count}
            </span>
          )}
        </NavLink>
      );
    }
    if (id === "search")
      return (
        <button key={id} type="button" onClick={search} title={`${searchLabel} (${isMac() ? "⌘K" : "Ctrl K"})`} aria-label={searchLabel} data-shortcut={id}>
          <Search size={18} />
          {label(searchLabel)}
        </button>
      );
    if (id === "capture")
      return guest ? null : (
        <button
          key={id}
          type="button"
          onClick={capture}
          title={`${captureLabel} (${captureShortcutLabel()})`}
          aria-label={captureLabel}
          data-quick-capture-button
          data-shortcut={id}
        >
          <SquarePen size={18} />
          {label(captureLabel)}
        </button>
      );
    return !guest && id.startsWith("plugin:") ? <PluginSidebarShortcut key={id} id={id.slice(7)} wide={wide} /> : null;
  };

  return (
    <div className="nt-sidebar-toolbar">
      <div className="nt-sidebar-group" data-rows={wide || undefined}>
        {order.map(shortcut)}
      </div>
    </div>
  );
}
