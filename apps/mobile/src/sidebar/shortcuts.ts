import type { SidebarItem } from "../reuse/account";
import type { MessageKey } from "../reuse/i18n";
import type { Translate } from "./model";

const shortcuts = {
  home: ["home.title", "house", "destination"],
  inbox: ["inbox.title", "tray", "destination"],
  tasks: ["tasks.title", "checklist", "destination"],
  reminders: ["reminders.title", "bell", "destination"],
  library: ["library.title", "books.vertical", "destination"],
  graph: ["graph.title", "point.3.connected.trianglepath.dotted", "destination"],
  search: ["search.button", "magnifyingglass", "tool"],
  capture: ["inbox.capture", "tray.and.arrow.down", "tool"],
  timer: ["mobileTimer.timer", "timer", "tool"],
} as const satisfies Record<string, readonly [MessageKey, string, "destination" | "tool"]>;

export type ShortcutId = keyof typeof shortcuts;
const defaultOrder = Object.keys(shortcuts) as ShortcutId[];

export function shortcutOrder(saved: unknown): ShortcutId[] {
  const valid = Array.isArray(saved) ? saved.filter((id): id is ShortcutId => defaultOrder.includes(id)) : [];
  return [...new Set([...valid, ...defaultOrder])];
}

export type ShortcutMove = { id: ShortcutId; target: ShortcutId; before: boolean; visible: ShortcutId[] };

// Only move the displayed slots. A hidden shortcut, unavailable plugin or absent Inbox
// keeps its place. Apply the intent to the latest order inside the SQLite transaction.
export function moveShortcut(order: ShortcutId[], { id, target, before, visible }: ShortcutMove) {
  const active = order.filter((key) => visible.includes(key));
  if (id === target || !active.includes(id) || !active.includes(target)) return order;
  active.splice(active.indexOf(id), 1);
  active.splice(active.indexOf(target) + (before ? 0 : 1), 0, id);
  let index = 0;
  return order.map((key) => (visible.includes(key) ? active[index++]! : key));
}

export function sidebarShortcuts(options: {
  t: Translate;
  guest: boolean;
  inbox?: boolean;
  readable?: { home: boolean; inbox: boolean };
  timer?: boolean;
  hidden: readonly string[];
  order?: readonly ShortcutId[];
}) {
  const { guest, t, hidden } = options;
  return shortcutOrder(options.order).flatMap((id) => {
    const restricted = guest && !((id === "home" || id === "inbox") && options.readable?.[id]);
    if (restricted && id !== "home" && id !== "reminders" && id !== "search") return [];
    if ((id === "inbox" && !options.inbox) || (id === "timer" && !options.timer)) return [];
    const [label, symbol, kind] = shortcuts[id];
    const shared = restricted && id === "home";
    const item: SidebarItem = id === "timer" ? "plugin:timer" : id;
    return [{ id, item, kind, title: t(shared ? "sidebar.shared" : label), symbol: shared ? "person.2" : symbol, hidden: hidden.includes(item) }];
  });
}

export type Shortcut = ReturnType<typeof sidebarShortcuts>[number];
