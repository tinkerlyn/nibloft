import type { DatabaseData, ViewConfig, ViewFilter } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FilterBar } from "../src/database/Filters";
import { MakeExact, RowsPicker } from "../src/database/RowFilter";

vi.mock("../src/lib/session", () => ({ getSessionUser: () => undefined }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/queries", () => ({ useUserDirectory: () => ({}) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));

const data = {
  properties: [{ id: "sprint", name: "Sprint", type: "relation", config: { databaseId: "sprints" }, position: 0 }],
  rows: [],
  related: { a: { title: "Sprint 1", icon: null, databaseId: "sprints" }, b: { title: "", icon: null, databaseId: "sprints" } },
} as unknown as DatabaseData;
/** The text of the one chip. */
const chip = (filter: Partial<ViewFilter>) => {
  const config: ViewConfig = { simpleFilters: [{ propertyId: "sprint", operator: "contains", ...filter }] };
  return renderToStaticMarkup(<FilterBar data={data} config={config} editable={false} onChange={vi.fn()} focus={null} setFocus={vi.fn()} />).replace(
    /<[^>]*>/g,
    "",
  );
};

it("names the rows of a filter by their titles now, and one that can't be read without a word about it", () => {
  expect(chip({ rowIds: ["a"] })).toBe("Sprint: Sprint 1");
  expect(chip({ rowIds: ["@page", "b"] })).toBe("Sprint: This page, Untitled");
  expect(chip({ rowIds: ["a", "hidden-id"] })).toBe("Sprint: Sprint 1, An item you can’t see");
  expect(chip({ operator: "not_contains", rowIds: ["a"] })).toBe("Sprint: is not Sprint 1");
  expect(chip({ operator: "not_contains", rowIds: ["a", "b"] })).toBe("Sprint: is none of Sprint 1, Untitled");
  // A filter on a title stays one, and one without rows yet is none.
  expect(chip({ value: "Sprint 1" })).toBe("Sprint: Sprint 1");
  expect(chip({ operator: "not_contains", value: "Sprint 1" })).toBe("Sprint: does not contain « Sprint 1 »");
  expect(chip({ value: null })).toBe("Sprint");
});

it("lists rows with their IDs, and offers the one row whose title fits a text", () => {
  const prop = data.properties[0]!;
  const row = (id: string, title: string, key?: string) => ({ id, title, icon: null, pageType: "document", ...(key && { key }) });
  const shown = (found: { rows: object[]; more: boolean }, filter: Partial<ViewFilter>, Part: typeof MakeExact | typeof RowsPicker) => {
    const client = new QueryClient();
    client.setQueryData(["row-search", "sprints", String(filter.value ?? "")], found);
    const related = { a: { title: "Login", icon: null, databaseId: "sprints", keys: { ref: "WEB-1" } } } as unknown as DatabaseData["related"];
    const props = { data: { ...data, related }, prop, filter: { propertyId: "sprint", operator: "contains", ...filter } as ViewFilter, onChange: vi.fn() };
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Part {...props} />
      </QueryClientProvider>,
    ).replace(/<[^>]*>/g, "|");
  };
  const list = shown({ rows: [row("b", "Search", "WEB-12"), row("c", "Plain")], more: false }, { rowIds: ["a"] }, RowsPicker);
  expect(list.split("|").filter((text) => /WEB|Login|Search$|Plain/.test(text))).toEqual(["WEB-1", "Login", "WEB-12", "Search", "Plain"]);
  // "WEB-1" was compared with titles: a row found by its ID alone isn't what the filter shows.
  const exact = (...rows: object[]) => shown({ rows, more: false }, { value: "WEB-1" }, MakeExact);
  expect(exact(row("a", "Login", "WEB-1"))).toBe("");
  expect(exact(row("a", "Login", "WEB-1"), row("d", "About WEB-1", "WEB-2"))).toContain("About WEB-1");
  expect(exact(row("e", "WEB-1 again"), row("d", "About WEB-1"))).toBe("");
});
