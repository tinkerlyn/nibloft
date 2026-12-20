import { describe, expect, it, vi } from "vitest";
import { tIn } from "../reuse/i18n";
import type { PageTree } from "../sync";
import { administrationUrl } from "./administration";
import { buildSidebar, emptyTree, type SidebarOptions, type Translate } from "./model";
import { sidebarUpdate } from "./updates";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Linking: { openURL: vi.fn() } }));

const t: Translate = (key, vars) => tIn("en", key, vars);
type Sidebar = NonNullable<PageTree["sidebar"]>;
const sidebar = (extra: Partial<Sidebar> = {}): Sidebar => ({
  type: "sidebar",
  hidden: [],
  homePageId: null,
  inboxPageId: null,
  captureTargetPageId: null,
  ...extra,
});
const options = (tree: PageTree, extra: Partial<SidebarOptions> = {}): SidebarOptions => ({
  tree,
  t,
  open: new Set(),
  closed: new Set(),
  guest: false,
  account: "Pat",
  commands: true,
  creatable: ["document"],
  timer: true,
  ...extra,
});
const plugins: Sidebar["plugins"] = [
  { id: "timer", title: "Timer", icon: "⏱️", enabled: true },
  { id: "example_nav", title: "A third-party item", icon: "☀", enabled: true },
  { id: "switched_off", title: "Turned off", icon: "🌙", enabled: false },
  { id: "unnamed", title: "  ", icon: null, enabled: true },
  { id: "local_file", title: "Local", icon: "file:///private/var/icon.png", enabled: true },
];

describe("plugin sidebar items", () => {
  it("lists the browser's enabled third-party items after the shortcuts, inert, with the browser hint, and keeps the Timer shortcut", () => {
    const model = buildSidebar(options({ ...emptyTree, sidebar: sidebar({ plugins }) }));
    const top = model.rows.slice(0, model.bodyStart);
    const items = top.filter(({ kind }) => kind === "plugin");
    expect(items.map(({ id, title, icon, note, actions, target }) => ({ id, title, icon, note, actions, target }))).toEqual([
      { id: "plugin:example_nav", title: "A third-party item", icon: "☀", note: "Available in the browser", actions: [], target: undefined },
      { id: "plugin:unnamed", title: "unnamed", icon: null, note: "Available in the browser", actions: [], target: undefined },
      // A plugin may not point the iPad at a file on disk.
      { id: "plugin:local_file", title: "Local", icon: null, note: "Available in the browser", actions: [], target: undefined },
    ]);
    expect(top.find(({ id }) => id === "timer")).toMatchObject({ kind: "tool", symbol: "timer" });
    expect(top.findIndex(({ kind }) => kind === "plugin")).toBeGreaterThan(top.findIndex(({ id }) => id === "timer"));
  });

  it("leaves out items hidden in the browser, and every item for guests", () => {
    const hidden = buildSidebar(options({ ...emptyTree, sidebar: sidebar({ plugins, hidden: ["plugin:example_nav"] }) }));
    expect(hidden.rows.filter(({ kind }) => kind === "plugin").map(({ id }) => id)).toEqual(["plugin:unnamed", "plugin:local_file"]);
    const guest = buildSidebar(options({ ...emptyTree, sidebar: sidebar({ plugins }) }, { guest: true }));
    expect(guest.rows.some(({ kind }) => kind === "plugin")).toBe(false);
  });

  it("shows nothing for a server that sends no plugin list", () => {
    for (const tree of [emptyTree, { ...emptyTree, sidebar: sidebar() }]) {
      expect(buildSidebar(options(tree)).rows.some(({ kind }) => kind === "plugin")).toBe(false);
    }
  });

  it("sends a renamed or removed item to the native sidebar", () => {
    const before = buildSidebar(options({ ...emptyTree, sidebar: sidebar({ plugins }) }));
    const renamed = buildSidebar(options({ ...emptyTree, sidebar: sidebar({ plugins: [{ ...plugins![1]!, title: "Renamed" }] }) }));
    const update = sidebarUpdate(before, renamed)!;
    expect(update.rows.map(({ id, title }) => ({ id, title }))).toEqual([{ id: "plugin:example_nav", title: "Renamed" }]);
    expect(update.order?.ids).toEqual([]);
    expect(update.order?.remove).toBe(2);
  });
});

describe("administration update warning", () => {
  const profile = (model: ReturnType<typeof buildSidebar>) => model.rows.find(({ id }) => id === "profile")!;

  it("adds Administration to the account menu with the browser's warning when the server sends a newer version", () => {
    const row = profile(buildSidebar(options({ ...emptyTree, sidebar: sidebar({ updateWarning: "3.2.0" }) }, { version: "3.1.0" })));
    expect(row.warning).toBe("Nibloft 3.2.0 is available");
    expect(row.actions.map(({ id }) => id)).toEqual(["account", "offline", "administration", "newSpace", "logout"]);
    expect(row.actions.find(({ id }) => id === "administration")).toEqual({ id: "administration", title: "Administration" });
    expect(row.note).toBe("v3.1.0");
  });

  it("shows nothing when the server sends no warning, as for members and older servers", () => {
    for (const tree of [emptyTree, { ...emptyTree, sidebar: sidebar() }, { ...emptyTree, sidebar: sidebar({ updateWarning: "" }) }]) {
      const row = profile(buildSidebar(options(tree)));
      expect(row.warning).toBeUndefined();
      expect(row.actions.map(({ id }) => id)).not.toContain("administration");
    }
  });

  it("never shows it to a guest", () => {
    const row = profile(buildSidebar(options({ ...emptyTree, sidebar: sidebar({ updateWarning: "3.2.0" }) }, { guest: true })));
    expect(row.warning).toBeUndefined();
    expect(row.actions.map(({ id }) => id)).not.toContain("administration");
  });

  it("updates the account row when the warning appears, changes or is dismissed", () => {
    const build = (updateWarning?: string) => buildSidebar(options({ ...emptyTree, sidebar: sidebar(updateWarning ? { updateWarning } : {}) }));
    const none = build();
    const first = build("3.2.0");
    const next = build("3.3.0");
    expect(sidebarUpdate(none, first)!.rows.map(({ id }) => id)).toEqual(["profile"]);
    expect(sidebarUpdate(first, next)!.rows.map(({ id, warning }) => ({ id, warning }))).toEqual([{ id: "profile", warning: "Nibloft 3.3.0 is available" }]);
    expect(sidebarUpdate(next, build())!.rows.map(({ id, warning }) => ({ id, warning }))).toEqual([{ id: "profile", warning: undefined }]);
  });

  it("opens the browser's Administration page on the account's server", () => {
    expect(administrationUrl("https://notes.example.org")).toBe("https://notes.example.org/admin");
    expect(administrationUrl("https://example.org/nibloft/")).toBe("https://example.org/nibloft/admin");
  });
});
