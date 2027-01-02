// Rows of task lists in the Tasks place, beside the to-dos written in pages, and in its widget.
import { t, type SelectOption, type TaskEntry } from "@nibloft/shared";
import { ROW_TASKS_STEP, type RowTask, type RowTasksResponse } from "@nibloft/shared/row-tasks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { NodeViewProps } from "@tiptap/react";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { groupsOf, TasksPage } from "../src/tasks/TasksPage";
import { TasksListView } from "../src/tasks/TasksWidget";
import { TinyNode } from "./tinyDom";

const { world } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
  return {
    world: {
      asked: [] as string[],
      written: [] as [path: string, body: unknown][],
      todos: [] as unknown[],
      rows: undefined as unknown,
      write: (() => null) as () => unknown,
    },
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string) => {
    world.asked.push(path);
    if (path === "/workspaces") return { workspaces: [] };
    if (!path.startsWith("/tasks/rows")) return { tasks: world.todos, done: [], truncated: false };
    if (world.rows instanceof Error) throw world.rows;
    return world.rows;
  },
}));
vi.mock("../src/lib/offline", async (original) => ({
  ...(await original<object>()),
  sendOrQueue: async (path: string, body: unknown) => {
    world.written.push([path, body]);
    return world.write();
  },
}));
vi.mock("../src/components/Toasts", () => ({ toast() {}, toastError() {} }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: ReactNode }) => <aside>{children}</aside> }));
vi.mock("@tiptap/react", async (original) => ({
  ...(await original<object>()),
  NodeViewWrapper: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../src/editor/HomeWidgets", () => ({
  empty: "",
  isPublic: () => false,
  Widget: ({ children, tools }: { children: ReactNode; tools: ReactNode }) => (
    <section>
      {tools}
      {children}
    </section>
  ),
}));

const option = (id: string, group: SelectOption["group"]): SelectOption => ({ id, name: id, color: "gray", group });
const garden = { id: "garden", title: "Garden", icon: null };
const website = { id: "website", title: "Website", icon: null };
const row = (id: string, more: Partial<RowTask> = {}): RowTask => ({
  ...{ id, databaseId: "garden", workspaceId: "s", title: `Row ${id}`, icon: null, statusId: "state", due: null, done: false },
  ...{ canEdit: true, finish: [option("Ready", "done")], database: garden },
  ...more,
});
const todo = (text: string, date: string | null = null): TaskEntry => ({
  ...{ pageId: "page", pageTitle: "Minutes", pageIcon: null, workspaceId: "s", key: `b:${text}`, text, checked: false, date },
  ...{ mentionsMe: false, repeat: null, checkedAt: null, canEdit: true },
});
const answer = (tasks: RowTask[], more: Partial<RowTasksResponse> = {}): RowTasksResponse => ({ tasks, done: [], more: false, ...more });

let root: Root;
let shown: TinyNode;
beforeEach(() => {
  Object.assign(world, { asked: [], written: [], todos: [], rows: answer([]), write: () => null });
  localStorage.setItem("nibloft.tasks.groupBy", "page");
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));
async function open(what: ReactNode = <TasksPage />) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>{what}</MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
type Props = Record<string, any>;
const propsOf = (node: TinyNode) => (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props;
const lines = () => shown.all().filter((node) => "data-row-task" in node.attributes || "data-task" in node.attributes);
const line = (id: string) => lines().find((node) => node.attributes["data-row-task"] === id)!;
const boxIn = (node: TinyNode) => propsOf(node.all().find(({ nodeName }) => nodeName === "INPUT")!);
const tick = async (id: string) => {
  await act(async () => void boxIn(line(id)).onChange({ target: { checked: true } }));
  await settle();
};
const button = (text: string) => shown.all().find((node) => node.nodeName === "BUTTON" && node.textContent === text);
const press = async (text: string) => {
  await act(async () => void propsOf(button(text)!).onClick());
  await settle();
};
const headings = () =>
  shown
    .all()
    .filter(({ nodeName }) => nodeName === "H2")
    .map((node) => node.textContent);

describe("the place", () => {
  it("shows the rows of each database, with key, status, date and project, before the to-dos of pages", async () => {
    world.rows = answer([row("one", { key: "GRD-1", status: option("Busy", "in_progress"), due: "2020-01-02", project: website })]);
    world.todos = [todo("Call the gardener")];
    await open();
    expect(headings()).toEqual(["Garden1", "Minutes1"]);
    expect(line("one").textContent).toMatch(/^GRD-1 Row oneBusy.+2020Website$/);
    expect(
      line("one")
        .all()
        .filter(({ nodeName }) => nodeName === "A")
        .map((node) => node.attributes.href),
    ).toEqual(["/page/one", "/page/website"]);
    expect(shown.textContent).toContain(t("tasks.count", { count: 2 }));
    expect(button(t("tasks.byPlace"))).toBeTruthy();
  });

  it("is as before for who is responsible for nothing", async () => {
    world.todos = [todo("Call the gardener")];
    await open();
    expect(button(t("tasks.byPage"))).toBeTruthy();
    expect(button(t("tasks.byProject"))).toBeUndefined();
    expect(headings()).toEqual(["Minutes1"]);
  });

  it("still shows the to-dos when the rows can't be read", async () => {
    world.todos = [todo("Call the gardener")];
    world.rows = new ApiError(500, "internal", "No.");
    await open();
    expect(headings()).toEqual(["Minutes1"]);
  });

  it("groups by project, and remembers it", async () => {
    world.rows = answer([row("none"), row("of", { project: website })]);
    world.todos = [todo("Call the gardener")];
    await open();
    await press(t("tasks.byProject"));
    expect(headings()).toEqual(["Website1", `${t("tasks.noProject")} 2`]);
    expect(localStorage.getItem("nibloft.tasks.groupBy")).toBe("project");
    expect(line("of").textContent).toContain("Garden");
  });

  it("says that there are more, and shows them on request", async () => {
    world.rows = answer([row("one")], { more: true });
    await open();
    expect(shown.textContent).toContain(t("tasks.countMore", { count: 1 }));
    world.rows = answer([row("one"), row("two")]);
    await press(t("itemActivity.showMore"));
    expect(world.asked.at(-1)).toBe(`/tasks/rows?limit=${2 * ROW_TASKS_STEP}`);
    expect(lines()).toHaveLength(2);
    expect(shown.textContent).toContain(t("tasks.count", { count: 2 }));
  });
});

describe("ticking a row", () => {
  it("sets the one status that counts as done, as the cell in the database does", async () => {
    world.rows = answer([row("one")]);
    await open();
    world.rows = answer([], { done: [row("one", { done: true, status: option("Ready", "done"), reopen: option("Open", "todo") })] });
    await tick("one");
    expect(world.written).toEqual([["/databases/garden/rows/one", { values: { state: "Ready" } }]]);
    expect(boxIn(line("one")).checked).toBe(true);
    await tick("one");
    expect(world.written.at(-1)).toEqual(["/databases/garden/rows/one", { values: { state: "Open" } }]);
  });

  it("asks which one where there are several", async () => {
    world.rows = answer([row("one", { finish: [option("Ready", "done"), option("Shipped", "done")] })]);
    await open();
    await tick("one");
    expect(world.written).toEqual([]);
    expect(boxIn(line("one")).checked).toBe(false);
    await press("Shipped");
    expect(world.written).toEqual([["/databases/garden/rows/one", { values: { state: "Shipped" } }]]);
  });

  it("puts it back when the server refuses", async () => {
    world.rows = answer([row("one")]);
    await open();
    world.write = () => {
      throw new ApiError(404, "not_found", "Not found.");
    };
    await tick("one");
    expect(boxIn(line("one")).checked).toBe(false);
  });

  it("isn't offered to who can't edit it, nor where nothing counts as done, and says why", async () => {
    world.rows = answer([row("read", { canEdit: false, finish: [] }), row("endless", { finish: [] })]);
    await open();
    expect(boxIn(line("read"))).toMatchObject({ disabled: true, title: t("tasks.rowReadOnly") });
    expect(boxIn(line("endless"))).toMatchObject({ disabled: true, title: t("tasks.rowNoDone") });
  });
});

it("puts rows and to-dos together by date, and rows of no database that can be named under one heading", () => {
  const rows = [row("late", { due: "2027-01-01" }), row("today", { due: "2027-01-02T10:00", database: undefined }), row("never", { database: undefined })];
  const todos = [todo("earlier", "2026-12-01"), todo("whenever")];
  const named = (groupBy: "date" | "page") =>
    groupsOf(groupBy, rows, todos, "2027-01-02").map(({ id, list }) => [id, ...list.map((entry) => entry.row?.id ?? entry.todo!.text)]);
  expect(named("date")).toEqual([
    ["overdue", "earlier", "late"],
    ["today", "today"],
    ["none", "never", "whenever"],
  ]);
  expect(named("page")).toEqual([
    ["garden", "late"],
    ["shared", "today", "never"],
    ["page", "earlier", "whenever"],
  ]);
});

it("the widget has the first of both, soonest first", async () => {
  world.rows = answer([row("one", { due: "2027-02-01" }), row("two")]);
  world.todos = [todo("Call the gardener", "2027-01-01")];
  await open(<TasksListView {...({ node: { attrs: { limit: 2 } }, extension: {} } as unknown as NodeViewProps)} />);
  expect(lines().map((node) => node.attributes["data-row-task"] ?? "to-do")).toEqual(["to-do", "one"]);
  expect(shown.textContent).toContain(t("tasks.more", { count: 1 }));
});
