import { QueryClient, QueryClientProvider, replaceEqualDeep } from "@tanstack/react-query";
import { setDateOrder, setLocaleResolver, type DatabaseData, type PageSummary } from "@nibloft/shared";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { PageTree } from "../src/components/PageTree";
import { DatabaseViews, TableView } from "../src/database/DatabaseTable";

// What the entries of the sidebar, and the rows and cells of a table, are given each time they could be drawn again.
const { given } = vi.hoisted(() => ({ given: [] as { name: string; props: Record<string, unknown> }[] }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const memo = (Component: ComponentType<Record<string, unknown>>) => (props: Record<string, unknown>) => {
    given.push({ name: Component.name, props });
    return react.createElement(Component, props);
  };
  return { ...react, memo };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false, useIsTouch: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/components/PageMenu", () => ({ PageMenu: () => null }));
vi.mock("../src/components/SpaceMove", () => ({ DRAG_SPACE_TYPE: "space", PendingSpaceMoveDialog: () => null, readDraggedSpace: () => null }));
vi.mock("../src/components/TypedCreation", () => ({ NewPageControl: () => null }));
vi.mock("../src/database/NewRowControl", () => ({ NewRowControl: () => null }));

const row = { id: "a", title: "First", pageType: "document", icon: null, values: { name: "First", day: { start: "2026-03-04" } }, cover: null, coverPosition: 0, createdAt: "", updatedAt: "", createdBy: null };
const data: DatabaseData = {
  id: "db",
  title: "Roadmap",
  icon: null,
  role: "editor",
  locked: false,
  properties: [
    { id: "name", name: "Name", type: "title", config: {}, position: 0 },
    { id: "day", name: "Day", type: "date", config: {}, position: 1 },
  ],
  views: [{ id: "v", name: "All", type: "table", config: {}, position: 0 }],
  rows: [row],
  people: {},
  related: {},
  rollupTargets: {},
  templates: [],
  defaultTemplateId: null,
};
const page = (): PageSummary => ({ id: "a", pageType: "document", kind: "page", workspaceId: "space", parentId: null, title: "Page", icon: null, position: 0 });
const rowHref = () => "/page/a";
const ctx = { ...data, me: null };
const screens = {
  // Each read of the list of pages brings new objects.
  "the sidebar": () => <PageTree pages={[page()]} workspaceId="space" editable />,
  "a table": () => <TableView data={data} actions={{} as never} rowHref={rowHref} view={data.views[0]} ctx={ctx} rows={data.rows} />,
};

function draw(screen: keyof typeof screens) {
  given.length = 0;
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{screens[screen]()}</MemoryRouter>
    </QueryClientProvider>,
  );
  return given.filter(({ name }) => ["PageTreeItem", "TableRow", "TableCell"].includes(name));
}
/** The props that say something else from one drawing to the next (a function is only equal to itself). */
function changed(screen: keyof typeof screens, between = () => {}) {
  const before = draw(screen);
  between();
  const after = draw(screen);
  expect(after.length).toBe(before.length);
  return after.map(({ name, props }, i) => [name, Object.keys(props).filter((key) => replaceEqualDeep(before[i]!.props[key], props[key]) !== before[i]!.props[key])]);
}

it("a table says beside a row how many of its sub-items are done, without the cancelled ones", () => {
  const link = (id: string, role: "parent" | "children", twinPropertyId: string) => ({ id, name: id, type: "relation" as const, config: { databaseId: "db", role, twinPropertyId }, position: 2 });
  const options = (["todo", "done", "cancelled"] as const).map((group) => ({ id: group, name: group, color: "gray" as const, group }));
  const properties = [data.properties[0]!, { id: "status", name: "Status", type: "status" as const, config: { options }, position: 1 }, link("up", "parent", "down"), link("down", "children", "up")];
  const badge = (...states: string[]) => {
    const kids = states.map((status, i) => ({ ...row, id: `kid${i}`, title: `Kid ${i}`, values: { status, up: ["a"] } }));
    const rows = [{ ...row, values: { down: kids.map(({ id }) => id) } }, ...kids];
    const tracker = { ...data, properties, rows };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TableView data={tracker} actions={{} as never} rowHref={rowHref} view={data.views[0]!} ctx={{ ...tracker, me: null }} rows={rows} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return html.match(/data-sub-progress[^>]*>(.*?)<\/span>/)?.[1]?.replace(/<!-- -->/g, "");
  };
  expect(badge("done", "done", "cancelled", "todo")).toBe("2/3");
  expect(badge("done", "cancelled")).toBe("1/1");
  expect(badge("cancelled")).toBeUndefined();
});

it("a section on the page of a row shows only the rows that name the page", () => {
  const relation = { id: "in", name: "Project", type: "relation" as const, config: { databaseId: "projects" }, position: 2 };
  const rows = ["web", "shop"].map((project) => ({ ...row, id: project, title: `Of the ${project}`, values: { in: [project] } }));
  const shownOn = (pageId: string, within?: string) => {
    const shown = { ...data, properties: [...data.properties, relation], rows, linked: { pageId, blockId: "s", canEditViews: false, section: { shared: true, within } } };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <DatabaseViews data={shown} rowHref={rowHref} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return ["web", "shop"].filter((project) => html.includes(`Of the ${project}`));
  };
  expect([shownOn("web", "in"), shownOn("shop", "in"), shownOn("other", "in"), shownOn("web")]).toEqual([["web"], ["shop"], [], ["web", "shop"]]);
});

afterEach(() => {
  setLocaleResolver(() => "en");
  setDateOrder(null);
});

// `tree` and `on` are refs: the same objects for as long as the sidebar or the table is on screen.
it("gives entries, rows and cells nothing new when nothing changed", () => {
  expect(changed("the sidebar")).toEqual([["PageTreeItem", ["tree"]]]);
  expect(changed("a table")).toEqual([["TableRow", ["on"]], ["TableCell", ["on"]], ["TableCell", ["on"]]]);
});

it("draws them again in a language chosen in another tab", () => {
  const french = () => setLocaleResolver(() => "fr");
  expect(changed("the sidebar", french)).toEqual([["PageTreeItem", ["locale", "tree"]]]);
  setLocaleResolver(() => "en");
  expect(changed("a table", french)).toEqual([["TableRow", ["locale", "on"]], ["TableCell", ["locale", "on"]], ["TableCell", ["locale", "on"]]]);
});

it("draws rows and cells again with an order of dates chosen in another tab", () => {
  expect(changed("a table", () => setDateOrder("dmy"))).toEqual([["TableRow", ["locale", "on"]], ["TableCell", ["locale", "on"]], ["TableCell", ["locale", "on"]]]);
});
