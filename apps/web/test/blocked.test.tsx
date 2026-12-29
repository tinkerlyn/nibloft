import type { DatabaseData, DatabaseRow, ViewConfig, ViewFilter } from "@nibloft/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BlockedMark, BlockersContext, blockersOf } from "../src/database/blocked";
import { AddFilterMenu, FilterBar } from "../src/database/Filters";

vi.mock("../src/lib/session", () => ({ getSessionUser: () => undefined }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/queries", () => ({ useUserDirectory: () => ({}) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const relation = (role: "blockedBy" | "blocks", twinPropertyId: string) => ({
  id: role,
  name: role,
  type: "relation",
  config: { databaseId: "db", role, twinPropertyId },
});
const options = [
  { id: "todo", name: "To do", group: "todo" },
  { id: "done", name: "Done", group: "done" },
];
const row = (n: number, status: string, blockedBy: string[] = []) =>
  ({ id: `r${n}`, title: `Item ${n}`, values: { status, blockedBy, id: n } }) as unknown as DatabaseRow;
const database = (rows: DatabaseRow[], more: object = {}) =>
  ({
    properties: [
      { id: "id", name: "ID", type: "unique_id", config: { prefix: "WEB" } },
      { id: "status", name: "Status", type: "status", config: { options } },
      relation("blockedBy", "blocks"),
      relation("blocks", "blockedBy"),
    ],
    rows,
    related: {},
    ...more,
  }) as unknown as DatabaseData;
const mark = (data: DatabaseData, rowId: string, isPublic = false) =>
  renderToStaticMarkup(
    <BlockersContext.Provider value={blockersOf(data, isPublic)}>
      <BlockedMark rowId={rowId} />
    </BlockersContext.Provider>,
  );
const text = (html: string) => html.replace(/<[^>]*>/g, "");

it("marks a row while a blocker isn't done, naming those by key and title, also for screen readers", () => {
  const rows = (one: string, two: string) => database([row(1, one), row(2, two), row(3, "todo", ["r1", "r2"])]);
  const both = mark(rows("todo", "todo"), "r3");
  expect(both).toContain('role="img" aria-label="Blocked by WEB-1 Item 1, WEB-2 Item 2" title="Blocked by WEB-1 Item 1, WEB-2 Item 2"');
  expect(mark(rows("done", "todo"), "r3")).toContain('aria-label="Blocked by WEB-2 Item 2"');
  expect(mark(rows("done", "done"), "r3")).toBe("");
  expect(mark(rows("todo", "todo"), "r1")).toBe("");
});

it("names a blocker by its key from its project, and never by a made-up one", () => {
  const blocker = { ...row(1, "todo"), keys: { id: "APP-7" } };
  const data = database([blocker, row(2, "todo"), row(3, "todo", ["r1", "r2"])]);
  data.properties[0] = { ...data.properties[0]!, config: { prefix: "WEB", numberBy: { propertyId: "project" } } } as never;
  expect(mark(data, "r3")).toContain('aria-label="Blocked by APP-7 Item 1, 2 Item 2"');
});

it("names five of many, and none that the reader hasn't got", () => {
  const many = Array.from({ length: 7 }, (_, i) => row(i + 1, "todo"));
  const waits = row(9, "todo", [...many.map(({ id }) => id), "hidden"]);
  expect(mark(database([...many, waits]), "r9")).toContain("WEB-5 Item 5, …");
  const hidden = mark(database([many[0]!, row(9, "todo", ["r1", "hidden"])]), "r9");
  expect(hidden).toContain('"Blocked by WEB-1 Item 1"');
  expect(mark(database([row(9, "todo", ["hidden"])]), "r9")).toBe("");
});

it("goes by the server's word on a public page, whatever the columns there look like", () => {
  const rows = [row(1, "todo"), row(3, "todo", ["r1"])];
  expect(mark(database(rows), "r3", true)).toBe("");
  expect(mark(database(rows, { blockers: { r3: ["r1"] } }), "r3", true)).toContain("Blocked by WEB-1 Item 1");
});

const isBlocked: ViewFilter = { propertyId: "$blocked", operator: "checked", value: null };
const bar = (data: DatabaseData, config: ViewConfig) =>
  renderToStaticMarkup(<FilterBar data={data} config={config} editable={false} onChange={vi.fn()} focus={null} setFocus={vi.fn()} />);
const menu = (data: DatabaseData) =>
  renderToStaticMarkup(<AddFilterMenu anchor={null as never} data={data} config={{}} onClose={vi.fn()} onAdd={vi.fn()} onAdvanced={vi.fn()} />);

it("is offered as a filter only in a database with dependencies", () => {
  const data = database([]);
  const choices = (html: string) => [...html.matchAll(/role="option".*?<span class="truncate">(.*?)<\/span>/g)].map(([, name]) => name);
  expect(choices(menu(data))).toEqual(["ID", "Status", "blockedBy", "blocks", "Blocked"]);
  expect(choices(menu({ ...data, properties: data.properties.slice(0, 2) }))).toEqual(["ID", "Status"]);
});

it("reads as one phrase on the chip, and leaves the bar when dependencies are off", () => {
  const data = database([]);
  expect(text(bar(data, { simpleFilters: [isBlocked] }))).toBe("is blocked");
  expect(text(bar(data, { simpleFilters: [{ ...isBlocked, operator: "unchecked" }] }))).toBe("is not blocked");
  expect(text(bar({ ...data, properties: data.properties.slice(0, 2) }, { simpleFilters: [isBlocked] }))).toBe("");
});
