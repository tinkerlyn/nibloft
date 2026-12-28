import type { DatabaseData, ViewConfig, ViewFilter } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FilterBar } from "../src/database/Filters";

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
