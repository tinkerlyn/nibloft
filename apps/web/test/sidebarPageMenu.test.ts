import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type PageSummary } from "@nibloft/shared";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { PageMenu } from "../src/components/PageMenu";
import { keys } from "../src/lib/queries";

vi.mock("../src/database/Popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({
  BrandLogo: () => null,
  useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }),
}));
vi.mock("../src/lib/capabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/capabilities")>(),
  useCapabilities: () => ({ creatable: [] }),
}));
vi.mock("../src/lib/tabs", async (importOriginal) => {
  const tabs = await importOriginal<typeof import("../src/lib/tabs")>();
  return { ...tabs, useTabs: () => tabs.EMPTY };
});

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])("offers Move for a full share only when the tree is editable (%s)", (editable) => {
  vi.stubGlobal("HTMLElement", class {});
  const page: PageSummary = {
    id: "shared-page",
    pageType: "document",
    kind: "page",
    workspaceId: "space",
    parentId: null,
    title: "Shared page",
    icon: null,
    position: 0,
  };
  const client = new QueryClient();
  client.setQueryData(keys.page(page.id), { ...page, role: "full" });
  const menu = renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(
        MemoryRouter,
        null,
        createElement(PageMenu, { page, all: [page], anchor: { x: 0, y: 0 }, editable, onClose: () => {}, onRename: () => {} }),
      ),
    }),
  );
  expect(menu).toContain(t("page.copyLink"));
  expect(menu.includes(t("page.moveTo"))).toBe(editable);
});
