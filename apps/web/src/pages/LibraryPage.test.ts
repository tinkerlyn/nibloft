import { librarySpaces, selectLibraryPages } from "@nibloft/shared";
import { expect, it } from "vitest";
import { libraryPages } from "../../../../packages/shared/test/fixtures/discovery.json";

const titleOf = (title: string) => title.trim() || "Untitled";

it("keeps the web Library sort order, folded title and workspace filters", () => {
  const base = { query: "", kind: "all", space: "all", sort: "updated" } as const;
  const ids = (filters = {}) => selectLibraryPages(libraryPages, { ...base, ...filters }, titleOf, "en").map(({ id }) => id);
  expect(ids()).toEqual(["d", "a", "b", "c"]);
  expect(ids({ sort: "created" })).toEqual(["b", "d", "c", "a"]);
  expect(ids({ sort: "title" })).toEqual(["a", "c", "b", "d"]);
  expect(ids({ query: "  ECoLE " })).toEqual(["b", "c"]);
  expect(ids({ query: "ecole", kind: "page", space: "north" })).toEqual(["c"]);
  expect(ids({ kind: "database", space: "north" })).toEqual([]);
  expect(ids({ query: "untitled" })).toEqual(["d"]);
  expect(librarySpaces(libraryPages, () => "Personal")).toEqual([
    ["north", "North"],
    ["south", "Personal"],
  ]);
});
