import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PageSummary } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { PageTree } from "../src/components/PageTree";

vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/components/PageMenu", () => ({ PageMenu: () => null }));
vi.mock("../src/components/SpaceMove", () => ({ DRAG_SPACE_TYPE: "space", PendingSpaceMoveDialog: () => null, readDraggedSpace: () => null }));
vi.mock("../src/components/TypedCreation", () => ({ NewPageControl: () => null }));

const page = (id: string, parentId: string | null = null): PageSummary => ({
  id,
  pageType: "document",
  kind: "page",
  workspaceId: "space",
  parentId,
  title: `Page ${id}`,
  icon: null,
  position: 0,
});
const tree = (at: string) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[at]}>
        <PageTree pages={[page("a"), page("b"), page("c", "b")]} workspaceId="space" editable />
      </MemoryRouter>
    </QueryClientProvider>,
  );

it.each([
  ["/page/a", ["/page/a"]],
  ["/page/a#block-1", ["/page/a"]],
  ["/page/b", ["/page/b"]],
  // A folded page above the current one is not marked itself.
  ["/page/c", []],
  ["/tasks", []],
])("marks only the page on screen at %s", (at, marked) => {
  const links = [...tree(at).matchAll(/<a [^>]*>/g)].map(([link]) => link);
  expect(links.map((link) => /href="([^"]*)"/.exec(link)![1])).toEqual(["/page/a", "/page/b"]);
  expect(links.filter((link) => link.includes('aria-current="page"')).map((link) => /href="([^"]*)"/.exec(link)![1])).toEqual(marked);
});
