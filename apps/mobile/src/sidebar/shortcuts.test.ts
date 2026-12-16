import { expect, it } from "vitest";
import { moveShortcut, shortcutOrder, sidebarShortcuts, type ShortcutId } from "./shortcuts";
import { buildSidebar, emptyTree, type Translate } from "./model";
import { sidebarUpdate } from "./updates";

const t: Translate = (key) => key;
const tree = { ...emptyTree, sidebar: { type: "sidebar" as const, inboxPageId: "private-page", homePageId: null, captureTargetPageId: null, hidden: [] } };
const options = { tree, t, open: new Set<string>(), closed: new Set<string>(), commands: true, account: "Pat", creatable: [] };
const hidden = ["newSpace", "plugin:other", "plugin:timer", "graph", "shared"];
const order = shortcutOrder(["capture", "search", "home", "inbox", "timer", "tasks"]);
it("mirrors the editor's visible shortcut identities, symbols, labels and order in the live sidebar", () => {
  for (const guest of [true, false])
    for (const timer of [true, false])
      for (const inbox of [true, false]) {
        const input = { ...options, tree: inbox ? tree : emptyTree, guest, timer, hidden, shortcutOrder: order };
        const grid = sidebarShortcuts({ t, guest, timer, inbox, hidden, order });
        const sidebar = buildSidebar(input);
        const top = sidebar.rows.slice(0, sidebar.bodyStart);
        expect(top.map(({ id, symbol, kind, title }) => ({ id, symbol, kind, title }))).toEqual(
          grid.filter((item) => !item.hidden).map(({ id, symbol, kind, title }) => ({ id, symbol, kind, title })),
        );
        expect(grid.filter((item) => item.hidden).map(({ item }) => item)).toEqual(guest ? [] : timer ? ["plugin:timer", "graph"] : ["graph"]);
        expect(grid.some(({ id }) => id === "inbox")).toBe(inbox && !guest);
        if (guest) {
          expect(top.map(({ id }) => id)).toEqual(["search", "home", "reminders"]);
          expect(top[1]).toMatchObject({ title: "sidebar.shared", symbol: "person.2" });
        }
      }
});

it("applies cross-group moves to the visible slots and sends an order-only patch to UIKit", () => {
  const saved = shortcutOrder(["timer", "timer", "newSpace", "future"]);
  expect(saved).toEqual(["timer", "home", "inbox", "tasks", "reminders", "library", "graph", "search", "capture"]);
  const visible: ShortcutId[] = ["home", "tasks", "search"];
  const moved = moveShortcut(saved, { id: "search", target: "home", before: true, visible });
  expect(moved).toEqual(["timer", "search", "inbox", "home", "reminders", "library", "graph", "tasks", "capture"]);
  expect(moveShortcut(moved, { id: "search", target: "tasks", before: false, visible })).toEqual(saved);
  expect(moveShortcut(moved, { id: "timer", target: "tasks", before: true, visible })).toEqual(moved);
  const input = { ...options, guest: false, hidden: ["plugin:timer", "inbox", "reminders", "library", "graph", "capture"] };
  const patch = sidebarUpdate(buildSidebar(input), buildSidebar({ ...input, shortcutOrder: moved }));
  expect(patch).toMatchObject({ rows: [], order: { ids: ["search", "home", "tasks"], remove: 3 } });
});

it("limits offline account shortcuts to granted pages without enabling member actions", () => {
  const sidebar = buildSidebar({ ...options, guest: true, readable: { home: true, inbox: true }, timer: true });
  const shortcuts = sidebar.rows.slice(0, sidebar.bodyStart);
  expect(shortcuts.map(({ id }) => id)).toEqual(["home", "inbox", "reminders", "search"]);
  expect(shortcuts[0]).toMatchObject({ title: "home.title", symbol: "house" });
  expect(shortcuts[1]?.target).toEqual({ type: "page", id: "private-page" });
  expect(sidebar.rows.flatMap(({ actions }) => actions.map(({ id }) => id))).not.toContain("newSpace");
  const homeOnly = buildSidebar({ ...options, guest: true, readable: { home: true, inbox: false } });
  expect(homeOnly.rows.some(({ id }) => id === "inbox")).toBe(false);
});
