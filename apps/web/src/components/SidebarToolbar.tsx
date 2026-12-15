import { Bell, Home, Inbox, Library, ListChecks, Search, Share2, SquarePen, Waypoints } from "lucide-react";
import { NavLink } from "react-router-dom";
import { t, type SidebarItem } from "@nibloft/shared";
import { PluginSidebarItems } from "../plugins/AppContributions";
import { captureShortcutLabel, isMac } from "./QuickCapture";

interface Props {
  guest: boolean;
  hidden: ReadonlySet<SidebarItem>;
  due: number;
  search: () => void;
  capture: () => void;
}

/** Only destinations get a persistent selection. Tools leave the current page in place. */
export function SidebarToolbar({ guest, hidden, due, search, capture }: Props) {
  const links = [
    ["home", "/", guest ? Share2 : Home, guest ? t("sidebar.shared") : t("home.title")],
    ["inbox", "/inbox", Inbox, t("inbox.title")],
    ["tasks", "/tasks", ListChecks, t("tasks.title")],
    ["reminders", "/reminders", Bell, t("reminders.title")],
    ["library", "/pages", Library, t("library.title")],
    ["graph", "/graph", Waypoints, t("graph.title")],
  ] as const;
  const searchLabel = t("search.button");
  const captureLabel = t("inbox.capture");
  return (
    <div className="nt-sidebar-toolbar">
      <div className="nt-sidebar-group">
        {links.map(([item, to, Icon, label]) => {
          if (hidden.has(item) || (guest && item !== "home" && item !== "reminders")) return null;
          const count = item === "reminders" && due > 0 ? due : 0;
          const title = count ? `${label} (${count})` : label;
          return (
            <NavLink key={item} to={to} end={to === "/"} title={title} aria-label={title}>
              <Icon size={18} />
              <span className="hidden touch:block">{label}</span>
              {count > 0 && (
                <span
                  data-reminders-due
                  className="absolute -top-1 -right-0.5 min-w-4 rounded-full bg-red-600 px-1 text-[10px] leading-4 font-semibold text-white"
                >
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </NavLink>
          );
        })}
      </div>
      <div className="nt-sidebar-group">
        {!hidden.has("search") && (
          <button type="button" onClick={search} title={`${searchLabel} (${isMac() ? "⌘K" : "Ctrl K"})`} aria-label={searchLabel}>
            <Search size={18} />
            <span className="hidden touch:block">{searchLabel}</span>
          </button>
        )}
        {!guest && !hidden.has("capture") && (
          <button type="button" onClick={capture} title={`${captureLabel} (${captureShortcutLabel()})`} aria-label={captureLabel} data-quick-capture-button>
            <SquarePen size={18} />
            <span className="hidden touch:block">{captureLabel}</span>
          </button>
        )}
        {!guest && <PluginSidebarItems hidden={hidden} />}
      </div>
    </div>
  );
}
