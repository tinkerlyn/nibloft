import { useLayoutEffect, useRef, type RefObject } from "react";
import { Bell, Home, Library, ListChecks, Search, Share2, SquarePen, Waypoints, type LucideIcon } from "lucide-react";
import { NavLink } from "react-router-dom";
import { t, type SidebarItem } from "@nibloft/shared";
import { PluginSidebarShortcut } from "../plugins/AppContributions";
import { pluginSidebarItems, useAppPluginsVersion } from "../plugins/registry";
import { moduleOn } from "../lib/modules";
import { DEFAULT_SHORTCUTS, useSidebarFullWidth, useSidebarOrder } from "../lib/sidebarShortcuts";
import { balanceShortcutRows, shortcutGrid, shortcutsPerRow } from "../lib/shortcutRows";
import { captureShortcutLabel, isMac } from "./QuickCapture";

interface Props {
  userId: string;
  guest: boolean;
  hidden: ReadonlySet<SidebarItem>;
  due: number;
  search: () => void;
  capture: () => void;
}

/** Where the shortcuts that are destinations lead. */
const PLACES: Partial<Record<string, string>> = { home: "/", tasks: "/tasks", reminders: "/reminders", library: "/pages", graph: "/graph" };

/** The ids of every shortcut button there is now, in their default order: the built-in ones (whose module is on), then the plugins'. */
export function useShortcutIds() {
  useAppPluginsVersion();
  return [...DEFAULT_SHORTCUTS.filter((id) => moduleOn(PLACES[id] ?? id)), ...pluginSidebarItems().map(([id]) => `plugin:${id}`)];
}

/**
 * Compact layout: spreads the buttons that are in `group` over as few rows as fit at its width, evenly (see
 * `balanceShortcutRows`), every row spanning all of it. The group becomes a grid of `--nt-cols` equal tracks and
 * each button spans its row's share of them. The buttons are counted in the document, not from the list: a plugin's
 * button can leave itself out. This runs before the browser paints, and again when the sidebar is resized or a button
 * comes, goes or moves. The order of the buttons in the document, so for the keyboard and screen readers, is untouched.
 */
function useBalancedRows(group: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const element = group.current;
    if (!element) return;
    const clear = () => {
      element.removeAttribute("data-balanced");
      element.style.removeProperty("--nt-cols");
      for (const child of element.children) (child as HTMLElement).style.removeProperty("grid-column");
    };
    if (!enabled) return clear;
    const apply = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      // The gap between buttons, and (touch) the least width a button has, are the ones of the stylesheet.
      const gap = rem * 0.125;
      // The group is a gap wider than the row of buttons: they have half a gap of margin on each side.
      const width = element.clientWidth - gap;
      if (width <= 0) return;
      const touch = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
      const min = touch ? Math.min(rem * 4.5, (width - 2 * gap) / 3) : rem * 2.25;
      const buttons = [...element.children] as HTMLElement[];
      const { columns, spans } = shortcutGrid(balanceShortcutRows(buttons.length, shortcutsPerRow(width, min, gap, touch ? 3 : 1)));
      element.dataset.balanced = "";
      element.style.setProperty("--nt-cols", String(columns));
      buttons.forEach((button, index) => button.style.setProperty("grid-column", `span ${spans[index]}`));
    };
    apply();
    const resize = new ResizeObserver(apply);
    resize.observe(element);
    const changes = new MutationObserver(apply);
    changes.observe(element, { childList: true });
    return () => {
      resize.disconnect();
      changes.disconnect();
      clear();
    };
  }, [group, enabled]);
}

/** Only destinations get a persistent selection. Tools leave the current page in place. */
export function SidebarToolbar({ userId, guest, hidden, due, search, capture }: Props) {
  const order = useSidebarOrder(userId, useShortcutIds());
  const wide = useSidebarFullWidth(userId);
  const group = useRef<HTMLDivElement>(null);
  useBalancedRows(group, !wide);
  const links: Record<string, [LucideIcon, string]> = {
    home: [guest ? Share2 : Home, guest ? t("sidebar.shared") : t("home.title")],
    tasks: [ListChecks, t("tasks.title")],
    reminders: [Bell, t("reminders.title")],
    library: [Library, t("library.title")],
    graph: [Waypoints, t("graph.title")],
  };
  // Hidden shortcuts keep their slot in the order; they are only left out here.
  const label = (text: string) => <span className={wide ? "min-w-0 truncate" : "hidden touch:block"}>{text}</span>;
  const searchLabel = t("search.button");
  const captureLabel = t("capture.capture");

  const shortcut = (id: string) => {
    if (hidden.has(id as SidebarItem)) return null;
    const link = links[id];
    if (link) {
      if (guest && id !== "home" && id !== "reminders") return null;
      const to = PLACES[id]!;
      const [Icon, text] = link;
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
      <div ref={group} className="nt-sidebar-group" data-rows={wide || undefined}>
        {order.map(shortcut)}
      </div>
    </div>
  );
}
