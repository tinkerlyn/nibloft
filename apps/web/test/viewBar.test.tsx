import type { DatabaseData, DatabaseViewInfo } from "@nibloft/shared";
import { t } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ViewBar } from "../src/database/ViewBar";

const seen = vi.hoisted(() => ({ first: undefined as unknown }));
// The menu that is open, the first state of the bar. These tests run without a browser.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const useState = (initial: unknown) => {
    const { first } = seen;
    seen.first = undefined;
    return react.useState(first ?? initial);
  };
  return { ...react, useState };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/plugins/registry", () => ({}));
vi.mock("../src/components/LateDialogs", () => ({}));
vi.mock("../src/database/Filters", () => ({}));
vi.mock("../src/database/TemplatesMenu", () => ({}));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: ReactNode }) => children }));

/** The "⋯" menu of a bar whose views may be changed. */
function menu(data: Partial<DatabaseData>) {
  const view = { id: "v", name: "Table", type: "table", config: {} } as DatabaseViewInfo;
  seen.first = { kind: "more", anchor: {} };
  const actions = { setStructure: {}, updateView: {} };
  const props = { data: { id: "db", properties: [], rows: [], templates: [], views: [view], ...data }, view, onSelect() {}, actions, editable: true };
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ViewBar, props as unknown as Parameters<typeof ViewBar>[0])),
  );
  return { taskList: html.includes(t("taskList.use")), linkKinds: html.includes("data-link-kind"), exports: html.includes(t("view.exportJson")) };
}

it("offers a task list and kinds of links only to people who may change the columns of the database", () => {
  for (const role of ["editor", "full"] as const) expect(menu({ role })).toEqual({ taskList: true, linkKinds: true, exports: true });
  // A linked view on a page they may edit, of a database that they only read.
  for (const role of ["viewer", "commenter"] as const) expect(menu({ role })).toEqual({ taskList: false, linkKinds: false, exports: true });
  for (const role of ["editor", "full"] as const) expect(menu({ role, locked: true })).toEqual({ taskList: false, linkKinds: false, exports: true });
});
