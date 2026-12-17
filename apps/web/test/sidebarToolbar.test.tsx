import { t, type SidebarItem } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarToolbar } from "../src/components/SidebarToolbar";
import { SidebarLayout } from "../src/components/SidebarLayout";

vi.mock("../src/components/QuickCapture", () => ({ isMac: () => true, captureShortcutLabel: () => "⌘⌥N" }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/panes", () => ({ usePane: () => "main" }));
vi.mock("../src/plugins/registry", () => ({
  useAppPluginsVersion: () => {},
  pluginSidebarItems: () => [["timer", { label: "Timer", icon: "⏱️", onClick: () => {}, Badge: () => <span>12:34</span> }]],
}));

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => saved.set(key, value),
  removeItem: (key: string) => saved.delete(key),
});
afterEach(() => saved.clear());

function sidebar(hidden: SidebarItem[], guest = false, due = 0, userId = "a") {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={["/tasks"]}>
      <SidebarLayout
        shortcuts={<SidebarToolbar userId={userId} guest={guest} hidden={new Set(hidden)} due={due} search={() => {}} capture={() => {}} />}
        sidebar={<nav />}
      >
        <div />
      </SidebarLayout>
    </MemoryRouter>,
  );
}

it("puts destinations before tools, with one active page and separate collapse and resize controls", () => {
  const html = sidebar(["library", "graph"], false, 2);
  const items = [...html.matchAll(/<(?:a|button) [^>]*aria-label="([^"]+)"/g)].map((match) => match[1]);
  expect(items).toEqual([
    t("home.title"),
    t("inbox.title"),
    t("tasks.title"),
    t("reminders.title") + " (2)",
    t("search.button"),
    t("inbox.capture"),
    "Timer",
    t("sidebar.collapse"),
  ]);
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  expect(html).toMatch(/<a [^>]*aria-current="page"[^>]*href="\/tasks"/);
  expect(html).toContain("⌘K");
  expect(html).toContain("⌘⌥N");
  expect(html).toContain("12:34");
  expect(html).toContain("data-sidebar-toggle");
  expect(html).toContain("data-sidebar-resize");
});

it("respects hidden shortcuts, keeps optional pages and exposes the full reminder count", () => {
  const html = sidebar(["home", "inbox", "search", "capture", "plugin:timer"], false, 123);
  expect(html).not.toContain('href="/"');
  expect(html).not.toContain('href="/inbox"');
  expect(html).not.toContain(t("search.button"));
  expect(html).not.toContain("data-quick-capture-button");
  expect(html).not.toContain("data-plugin-sidebar-item");
  expect(html).toContain('href="/pages"');
  expect(html).toContain('href="/graph"');
  expect(html).toContain("99+");
  expect(html).toContain(t("reminders.title") + " (123)");
});

it("limits guest shortcuts to Shared, Notifications and Search", () => {
  const html = sidebar([], true);
  expect(html).toContain(t("sidebar.shared"));
  expect(html).toContain('href="/reminders"');
  expect(html).toContain(t("search.button"));
  expect(html).not.toMatch(/data-plugin-sidebar-item|data-quick-capture-button|data-reminders-due|href="\/(inbox|tasks|pages|graph)"/);
});

const names = (html: string) => [...html.matchAll(/<(?:a|button) [^>]*data-shortcut="([^"]+)"/g)].map((match) => match[1]);

it("shows the shortcuts in the order this account chose, hidden ones keeping their slot and unknown ones their default place", () => {
  expect(names(sidebar([]))).toEqual(["home", "inbox", "tasks", "reminders", "library", "graph", "search", "capture", "plugin:timer"]);
  // "removed" is no longer a shortcut; the plugin isn't in the saved order.
  saved.set("nibloft-sidebar-order:a", JSON.stringify(["graph", "removed", "capture", "home", "inbox", "search", "tasks", "reminders", "library"]));
  expect(names(sidebar([]))).toEqual(["graph", "capture", "plugin:timer", "home", "inbox", "search", "tasks", "reminders", "library"]);
  expect(names(sidebar(["home", "plugin:timer"]))).toEqual(["graph", "capture", "inbox", "search", "tasks", "reminders", "library"]);
  // Another account of this browser keeps the default.
  expect(names(sidebar([], false, 0, "b"))).toEqual(["home", "inbox", "tasks", "reminders", "library", "graph", "search", "capture", "plugin:timer"]);
});

it("is a compact grid of icon buttons, or one full-width row with the name for each shortcut", () => {
  const compact = sidebar([]);
  expect(compact).not.toContain("data-rows");
  expect(compact.match(/class="hidden touch:block"/g)).toHaveLength(9);
  saved.set("nibloft-sidebar-layout:a", "rows");
  const rows = sidebar([], false, 3);
  expect(rows).toContain("data-rows");
  expect(rows).not.toContain("hidden touch:block");
  // The name is always visible, and the count of reminders sits on the row rather than over the icon.
  expect(rows).toMatch(/<span class="min-w-0 truncate">Tasks<\/span>/);
  expect(rows).toMatch(/data-reminders-due="true" class="[^"]*ml-auto[^"]*">3</);
  expect(rows).not.toContain("-top-1");
});

it("keeps the guests' shortcuts in the same order", () => {
  saved.set("nibloft-sidebar-order:a", JSON.stringify(["search", "reminders", "home"]));
  expect(names(sidebar([], true))).toEqual(["search", "reminders", "home"]);
});

it("puts the brand header first, level with the collapse button, and falls back to the toolbar's rule without it", () => {
  const layout = (brand: React.ReactNode) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <SidebarLayout brand={brand} shortcuts={<div data-toolbar />} sidebar={<nav />}>
          <div />
        </SidebarLayout>
      </MemoryRouter>,
    );
  const withBrand = layout(<div data-brand />);
  expect(withBrand.indexOf("data-brand")).toBeGreaterThan(-1);
  expect(withBrand.indexOf("data-brand")).toBeLessThan(withBrand.indexOf("data-toolbar"));
  expect(withBrand).toMatch(/data-sidebar-toggle[^>]*class="[^"]*top-3/);
  const without = layout(null);
  expect(without).not.toMatch(/data-sidebar-toggle[^>]*class="[^"]*top-3/);
  expect(without).toMatch(/data-sidebar-toggle[^>]*class="[^"]*bottom-0 translate-y-1\/2/);
});
