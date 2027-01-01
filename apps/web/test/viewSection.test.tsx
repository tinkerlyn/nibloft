import type { DatabaseData } from "@nibloft/shared";
import type { KnownSection } from "@nibloft/shared/presentation";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PluginSections } from "../src/components/PluginSections";
import { ViewSections } from "../src/database/ViewSlot";
import type { RowPage } from "../src/database/rowPage";
import { ApiError } from "../src/lib/api";
import type { TinyNode } from "./tinyDom";

/** The sections of an item's page that show a view of a database, and what stands for a plugin. */

const { state } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { state: { paper: false, asked: [] as unknown[], read: {} as object, seen: undefined as undefined | (() => void) } };
});
vi.mock("../src/lib/print", async (original) => ({ ...(await original<object>()), usePrinting: () => state.paper }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/database/hooks", () => ({ useDatabase: (id: string, at: object) => (state.asked.push([id, at]), state.read) }));
vi.mock("../src/database/DatabaseTable", () => ({
  DatabaseTable: ({ id, owner }: { id: string; owner: { pageId: string } }) => <i data-rows={`${id} on ${owner.pageId}`} />,
}));

// Read once before, so that no test waits for the code of the section.
beforeAll(() => import("../src/database/ViewSection"));

let root: Root;
let shown: TinyNode;
beforeEach(() => {
  Object.assign(state, { paper: false, asked: [], seen: undefined, read: { data: items() } });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(told: (entries: object[]) => void) {
        state.seen = () => told([{ isIntersecting: true }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(() => act(() => root.unmount()));

const items = (more: Partial<DatabaseData> = {}) =>
  ({ id: "items", title: "Items", icon: null, properties: [{ id: "project", type: "relation" }], views: [{ id: "v1" }], ...more }) as unknown as DatabaseData;
const view = { id: "s", kind: "view", title: "", folded: false, databaseId: "items", viewId: "v1", within: "project" } as KnownSection;
const row = { rowId: "website", watch: () => ({}) } as unknown as RowPage;
const draw = (sections = [view], of = row) =>
  act(async () => {
    root.render(
      <MemoryRouter>
        <ViewSections sections={sections} row={of} />
      </MemoryRouter>,
    );
    await vi.dynamicImportSettled();
  });
const come = () =>
  act(async () => {
    state.seen!();
    await vi.dynamicImportSettled();
  });

it("asks for the rows once the section comes near the screen, for this page and section", async () => {
  await draw();
  expect(state.asked).toEqual([]);
  await come();
  expect(state.asked[0]).toEqual(["items", { pageId: "website", blockId: "s", section: "v1 project" }]);
  expect(shown.querySelector("[data-rows]")?.attributes["data-rows"]).toBe("items on website");
  expect(shown.textContent).toContain("Items");
});

it("keeps the page from being arranged anew while somebody edits in it", async () => {
  const watch = vi.fn((_key: string, _hidden: boolean) => ({ "data-watched": "" }));
  await draw([view], { rowId: "website", watch } as unknown as RowPage);
  expect(watch).toHaveBeenCalledWith("view s", false);
  await come();
  expect(shown.querySelector("[data-watched]")?.querySelector("[data-rows]")).not.toBeNull();
});

it("is there at once on paper, whole", async () => {
  state.paper = true;
  await draw();
  expect(shown.querySelector("[data-rows]")).not.toBeNull();
  expect(shown.querySelector("[data-view-box]")?.attributes.class ?? "").not.toContain("max-h");
});

it("leaves nothing for somebody who lost the database, also what was read before", async () => {
  await draw();
  state.read = { data: items(), error: new ApiError(404, "not_found", "Not found.") };
  await come();
  expect(state.asked).not.toEqual([]);
  expect(shown.textContent).toBe("");
  expect(shown.querySelector("[data-rows]")).toBeNull();
});

it.each([
  ["the view", { views: [] }, "view"],
  ["the column that names the page", { properties: [] }, "column"],
])("says that %s was deleted, instead of showing other rows", async (_what, more, word) => {
  state.read = { data: items(more) };
  await draw();
  await come();
  expect(shown.querySelector("[data-rows]")).toBeNull();
  expect(shown.textContent.toLowerCase()).toContain(word);
});

it("names a plugin that isn't there, with its own sentence if it has one", async () => {
  const plugin = (more: object) =>
    ({ id: "p", kind: "plugin", title: "", folded: false, pluginId: "github", name: "pulls", fallback: "", ...more }) as KnownSection;
  const client = new QueryClient();
  client.setQueryData(["workspaces"], [{ id: "w" }]);
  const text = async (section: KnownSection) => {
    await act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <PluginSections sections={[section]} row={row} workspaceId="w" canEdit />
        </QueryClientProvider>,
      ),
    );
    return shown.textContent;
  };
  expect(await text(plugin({ title: "Pull requests" }))).toBe("Pull requests“Pull requests” is not available.");
  expect(await text(plugin({ fallback: "Switch GitHub on." }))).toBe("githubSwitch GitHub on.");
});
