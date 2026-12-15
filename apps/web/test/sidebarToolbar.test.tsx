import { t, type SidebarItem } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { SidebarToolbar } from "../src/components/SidebarToolbar";
import { SidebarLayout } from "../src/components/SidebarLayout";

vi.mock("../src/components/QuickCapture", () => ({ isMac: () => true, captureShortcutLabel: () => "⌘⌥N" }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/panes", () => ({ usePane: () => "main" }));
vi.mock("../src/plugins/registry", () => ({
  useAppPluginsVersion: () => {},
  pluginSidebarItems: () => [["timer", { label: "Timer", icon: "⏱️", onClick: () => {}, Badge: () => <span>12:34</span> }]],
}));

function sidebar(hidden: SidebarItem[], guest = false, due = 0) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={["/tasks"]}>
      <SidebarLayout shortcuts={<SidebarToolbar guest={guest} hidden={new Set(hidden)} due={due} search={() => {}} capture={() => {}} />} sidebar={<nav />}>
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
