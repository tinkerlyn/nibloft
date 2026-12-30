import type { DatabaseData, DatabaseProperty, PropertyType, SelectOption, ViewConfig, ViewFilter } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { AdvancedFilterEditor, FilterBar } from "../src/database/Filters";
import { PropertyMenu } from "../src/database/PropertyMenu";

vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/queries", () => ({ useUserDirectory: () => ({}) }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => ({ id: "me" }), useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [], useAppPluginsVersion: () => 0, propertyCell: () => undefined }));
beforeEach(() => void vi.stubGlobal("document", { documentElement: { style: {} } }));

const option = (id: string, group: SelectOption["group"]): SelectOption => ({ id, name: id, color: "gray", group });
const three = [option("open", "todo"), option("doing", "in_progress"), option("shipped", "done")];
const five = [option("someday", "backlog"), ...three, option("dropped", "cancelled")];
const column = (options: SelectOption[], type: PropertyType = "status"): DatabaseProperty => ({
  id: "status",
  name: "Status",
  type,
  config: { options },
  position: 0,
});
const dataOf = (prop: DatabaseProperty) =>
  ({
    id: "items",
    properties: [prop],
    rows: [],
    views: [],
    people: {},
    related: {},
    rollupTargets: {},
    templates: [],
    role: "editor",
  }) as unknown as DatabaseData;
const html = (node: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
const plain = (markup: string) => markup.replace(/<[^>]+>/g, "");

it("the settings of a status column offer all five categories, in their order, also when it has options of three", () => {
  for (const options of [three, five]) {
    const prop = column(options);
    const props = {
      prop,
      properties: [prop],
      data: dataOf(prop),
      onChangeConfig() {},
      onRename() {},
      onChangeType() {},
      onSetMeaning: async () => {},
      onDelete() {},
    };
    const said = plain(html(<PropertyMenu {...props} />));
    const at = ["Backlog", "To do", "In progress", "Done", "Cancelled"].map((name) => said.indexOf(name));
    expect(at.every((position) => position >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  }
});

/** What a filter on the status can be on, and what is chosen. */
const choices = (options: SelectOption[], filter: Partial<ViewFilter> = { value: null }) => {
  const config: ViewConfig = { filters: [{ propertyId: "status", operator: "is", ...filter }] };
  const markup = html(<AdvancedFilterEditor data={dataOf(column(options))} config={config} onChange={() => {}} onDeleteAll={() => {}} />);
  const select = markup.match(/<select aria-label="Filter value".*?<\/select>/)![0];
  const found = [...select.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)/g)];
  return { names: found.slice(1).map(([, , , name]) => name), chosen: found.find(([, , selected]) => selected)?.[3] };
};

it("a filter offers the categories a column has options of, and “closed” once it tells done from cancelled", () => {
  expect(choices(three).names).toEqual(["open", "doing", "shipped", "Category: To do", "Category: In progress", "Category: Done"]);
  expect(choices(five).names.slice(5)).toEqual([
    "Category: Backlog",
    "Category: To do",
    "Category: In progress",
    "Category: Done",
    "Category: Cancelled",
    "Closed (done or cancelled)",
  ]);
  expect(choices(five, { operator: "is_not", categories: ["done", "cancelled"] }).chosen).toBe("Closed (done or cancelled)");
  // The order they are kept in doesn't matter, and what is asked for already is never missing.
  expect(choices(five, { categories: ["cancelled", "done"] }).chosen).toBe("Closed (done or cancelled)");
  expect(choices(three, { categories: ["backlog", "todo"] }).chosen).toBe("Category: Backlog, To do");
  expect(choices(five, { value: "doing" }).chosen).toBe("doing");
});

it("a filter says what it is on", () => {
  const chip = (filter: Partial<ViewFilter>) => {
    const config: ViewConfig = { simpleFilters: [{ propertyId: "status", operator: "is", ...filter }] };
    return plain(html(<FilterBar data={dataOf(column(five))} config={config} editable={false} onChange={() => {}} focus={null} setFocus={() => {}} />));
  };
  expect(chip({ categories: ["in_progress"] })).toBe("Status: Category: In progress");
  expect(chip({ operator: "is_not", categories: ["done", "cancelled"] })).toBe("Status: is not Closed (done or cancelled)");
  expect(chip({ value: "doing" })).toBe("Status: doing");
});
