import type { DatabaseData, DatabaseProperty, DatabaseRow, DatabaseViewInfo, PageRole, ViewConfig, ViewType } from "@nibloft/shared";
import { t, UNSAVED_VIEW } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseViews } from "../src/database/DatabaseTable";
import { rowFromDatabase, useDatabaseActions } from "../src/database/hooks";

/** What somebody sees of a database they have only a part of, and what they can do with it. */

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../src/lib/api", async (original) => ({ ...(await original<object>()), api }));
vi.mock("../src/components/Toasts", () => ({ toastError: () => {} }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ weekStart: 1 }) }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "guest" } }), getSessionUser: () => null, setSessionExpiredHandler() {} }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));

const property = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}) => ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const properties = [
  property("Name", "title"),
  property("State", "select", { options: [{ id: "todo", name: "To do", color: "gray" }, { id: "done", name: "Done", color: "green" }] }),
  property("Done", "checkbox"),
  property("Due", "date"),
];
const today = new Date();
const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
const row = (id: string, role?: PageRole) =>
  ({ id, title: id, icon: null, pageType: "document", createdAt: day, updatedAt: day, createdBy: null, values: { Name: id, State: "todo", Done: false, Due: { start: day, end: null } }, ...(role && { role }) }) as unknown as DatabaseRow;

/** The items of two projects: of one they are an editor. */
const items = (more: Partial<DatabaseData> = {}): DatabaseData =>
  ({
    id: "items",
    title: "Items",
    icon: null,
    role: "viewer",
    partial: true,
    locked: false,
    properties,
    views: [{ id: UNSAVED_VIEW, name: "", type: "table", config: {} }],
    rows: [row("read"), row("change", "editor")],
    templates: [],
    people: {},
    related: {},
    rollupTargets: {},
    linked: { pageId: "website", blockId: "b", canEditViews: false },
    ...more,
  }) as unknown as DatabaseData;

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient();
  api.mockReset();
});

function Shown({ data }: { data: DatabaseData }) {
  const actions = useDatabaseActions(data.id, { pageId: "website", blockId: "b" });
  return <DatabaseViews data={data} actions={actions} compact rowHref={(r) => `/page/${r.id}`} />;
}
const draw = (data: DatabaseData) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <Shown data={data} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
const drawAs = (type: ViewType, config: ViewConfig = {}, more: Partial<DatabaseData> = {}) => draw(items({ views: [{ id: "v", name: "Mine", type, config } as DatabaseViewInfo], ...more }));

describe("a part of a database", () => {
  it("shows a view that isn't stored by the name of its kind", () => {
    expect(draw(items())).toContain(`>${t("view.table")}</span>`);
  });

  it("lets only the rows be changed whose role allows it", () => {
    const boxes = (html: string) => (html.match(/<input[^>]*aria-label="Done"[^>]*>/g) ?? []).map((box) => !box.includes("disabled"));
    expect(boxes(draw(items()))).toEqual([false, true]);
    expect(boxes(draw(items({ partial: undefined, role: "editor", rows: [row("a"), row("b")] })))).toEqual([true, true]);
    expect(boxes(draw(items({ partial: undefined, rows: [row("a"), row("b")] })))).toEqual([false, false]);
  });

  it("has no buttons for what takes the whole database", () => {
    const words = [t("table.addRowBelow"), t("template.button"), t("automation.button"), t("table.newRow")];
    const at = (canEditViews: boolean) => ({ linked: { pageId: "website", blockId: "b", canEditViews } as DatabaseData["linked"] });
    const named = (html: string) => words.filter((word) => html.includes(word));
    expect(named(drawAs("table", {}, { ...at(true), partial: undefined, role: "editor" }))).toEqual(words);
    for (const canEditViews of [false, true])
      for (const type of ["table", "board", "list", "gallery", "calendar", "timeline"] as const) {
        const html = drawAs(type, type === "board" ? { groupBy: "State" } : {}, at(canEditViews));
        expect(html, type).toContain("change");
        expect(named(html), type).toEqual([]);
      }
  });

  it("lets somebody with a project add rows, where the view names none of another", () => {
    const project = property("Project", "relation", { databaseId: "projects" });
    const template = (id: string, of: string) => ({ id, title: id, icon: null, project: of }) as DatabaseData["templates"][number];
    const maker = (templates: DatabaseData["templates"] = []) => ({ createIn: ["a"], accessPropertyId: "Project", properties: [...properties, project], templates });
    const [add, templates, automations] = [t("table.newRow"), t("template.button"), t("automation.button")];
    const html = drawAs("table", {}, maker([template("Bug", "a")]));
    expect([add, templates, automations].map((word) => html.includes(word))).toEqual([true, true, false]);
    expect(drawAs("table", {}, maker([template("Bug", "b")]))).not.toContain(templates);
    const filtered = (rowId: string) => drawAs("table", { filters: [{ id: "f", propertyId: "Project", operator: "contains", rowIds: [rowId] }] } as unknown as ViewConfig, maker());
    expect([filtered("a"), filtered("b")].map((shown) => shown.includes(add))).toEqual([true, false]);
    for (const [type, config, words] of [["board", { groupBy: "State" }, t("board.new")], ["list", {}, t("board.new")], ["gallery", {}, t("board.new")]] as const) {
      expect(drawAs(type, config, maker()), type).toContain(words);
      expect(drawAs(type, config), type).not.toContain(words);
    }
  });

  it("lets nobody write the cells that aren't theirs to change", () => {
    const box = (limits?: DatabaseData["limits"]) => /<input[^>]*aria-label="Done"[^>]*>/.exec(draw(items({ rows: [row("change", "editor")], limits })))![0].includes("disabled");
    expect([box(), box({ kept: ["Done"] }), box({ fixed: ["Done"] })]).toEqual([false, false, true]);
  });

  it("lets the view be arranged only by somebody who may change it", () => {
    const sort = t("view.sort");
    expect(drawAs("table")).not.toContain(sort);
    expect(drawAs("table", {}, { linked: { pageId: "website", blockId: "b", canEditViews: true } as DatabaseData["linked"] })).toContain(sort);
  });

  it("moves the cards of the rows that can be changed", () => {
    const cards = drawAs("board", { groupBy: "State" }).match(/draggable="(true|false)"/g);
    expect(cards).toEqual(['draggable="false"', 'draggable="true"']);
  });

  it("names the role on the row, for its page", () => {
    qc.setQueryData(["database", "items"], items());
    expect(rowFromDatabase(qc, "items", "read")?.role).toBe("viewer");
    expect(rowFromDatabase(qc, "items", "change")?.role).toBe("editor");
    // And to the editor what they can do with it, as the server sends it beside the row.
    const rights = { createIn: ["a"], accessPropertyId: "Project", limits: { fixed: ["Done"] } };
    qc.setQueryData(["database", "items"], items(rights));
    expect(rowFromDatabase(qc, "items", "read")).not.toHaveProperty("limits");
    expect(rowFromDatabase(qc, "items", "change")).toMatchObject(rights);
  });
});

describe("the first change of a view that isn't stored", () => {
  const linked = { pageId: "website", blockId: "b", canEditViews: true } as NonNullable<DatabaseData["linked"]>;
  const key = ["database", "items", "website", "b"];
  let actions: ReturnType<typeof useDatabaseActions>;
  const Take = () => ((actions = useDatabaseActions("items", { pageId: "website", blockId: "b" })), null);
  const views = () => qc.getQueryData<DatabaseData>(key)!.views;
  const sent = () => api.mock.calls.map(([path, { method, body }]) => [method, path, body]);
  beforeEach(() => {
    qc.setQueryData(key, items({ linked }));
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Take />
      </QueryClientProvider>,
    );
  });

  it("stores it with that change, where it is shown", async () => {
    api.mockResolvedValueOnce({ view: { id: "new", name: "Table", type: "board", config: {} } });
    await actions.updateView.mutateAsync({ viewId: UNSAVED_VIEW, type: "board", config: { groupBy: "State" } });
    expect(sent()).toEqual([["POST", "/databases/items/views", { name: t("view.board"), type: "board", config: { groupBy: "State" }, owner: { pageId: "website", blockId: "b" } }]]);
    expect(views()).toMatchObject([{ id: "new", type: "board", config: { groupBy: "State" } }]);
  });

  it("makes one view of two quick changes", async () => {
    let stored!: (answer: object) => void;
    api.mockReturnValueOnce(new Promise((resolve) => (stored = resolve))).mockResolvedValue({});
    const first = actions.updateView.mutateAsync({ viewId: UNSAVED_VIEW, config: { hideColumnNames: true } as ViewConfig });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    const second = actions.updateView.mutateAsync({ viewId: UNSAVED_VIEW, config: { groupBy: "State" } });
    await vi.waitFor(() => expect(views()[0]!.config).toEqual({ groupBy: "State" }));
    stored({ view: { id: "new", name: "Table", type: "table", config: {} } });
    await Promise.all([first, second]);
    expect(sent().map(([method, path]) => `${method} ${path}`)).toEqual(["POST /databases/items/views", "PATCH /databases/items/views/new"]);
    expect(sent()[1]![2]).toEqual({ config: { groupBy: "State" } });
    expect(views()).toMatchObject([{ id: "new", config: { groupBy: "State" } }]);
  });

  it("keeps it beside a new view", async () => {
    api.mockResolvedValueOnce({ view: { id: "shown", name: "Table", type: "table", config: {} } }).mockResolvedValueOnce({ view: { id: "new", name: "Board", type: "board", config: {} } });
    await actions.createView.mutateAsync({ name: "Board", type: "board" });
    expect(views().map((view) => view.id)).toEqual(["shown", "new"]);
  });

  it("changes a stored view as ever", async () => {
    qc.setQueryData(key, items({ linked, views: [{ id: "v", name: "Mine", type: "table", config: {} } as DatabaseViewInfo] }));
    api.mockResolvedValue({});
    await actions.updateView.mutateAsync({ viewId: "v", name: "Other" });
    expect(sent()).toEqual([["PATCH", "/databases/items/views/v", { name: "Other" }]]);
  });
});
