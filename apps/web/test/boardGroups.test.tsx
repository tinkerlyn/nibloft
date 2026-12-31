import type {
  CellValue,
  DatabaseData,
  DatabaseProperty,
  DatabaseRow,
  DatabaseViewInfo,
  NewRowValues,
  RelatedGroupsPage,
  SelectOption,
  ViewConfig,
} from "@nibloft/shared";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BoardCard, BoardView } from "../src/database/BoardView";
import { MoveCard, type MoveChoice } from "../src/database/MoveCard";
import { SortedNote } from "../src/database/ordering";
import RelatedGroupsSetting from "../src/database/RelatedGroupsSetting";

/*
 * The web tests run without a DOM: the board is called as a function, and what it returns is looked through. Its state is
 * kept here between two calls.
 */
const board = vi.hoisted(() => ({
  slots: [] as unknown[],
  at: 0,
  /** What the server answers for the groups of a property, by its id; undefined: nothing yet. */
  answers: {} as Record<string, { rows: { id: string; title: string }[]; writable?: boolean; readOnly?: string[]; more?: boolean; later?: string[] } | "failed" | undefined>,
  asked: [] as string[],
  next: 0,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = board.at++;
    if (!(at in board.slots)) board.slots[at] = typeof initial === "function" ? initial() : initial;
    return [board.slots[at], (to: unknown) => void (board.slots[at] = typeof to === "function" ? to(board.slots[at]) : to)];
  },
  useMemo: (make: () => unknown) => make(),
  useCallback: (run: unknown) => run,
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../src/database/ordering", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/database/ordering")>()),
  scrollWhileDragging: () => {},
}));
vi.mock("react-router-dom", () => ({ useNavigate: () => () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useInfiniteQuery: ({ queryKey, enabled }: { queryKey: string[]; enabled: boolean }) => {
    const property = queryKey[3]!;
    if (enabled) board.asked.push(property);
    const answer = enabled ? board.answers[property] : undefined;
    const pages =
      typeof answer === "object"
        ? [{ rows: answer.rows, later: answer.later, nextCursor: null, writable: answer.writable ?? true, readOnly: answer.readOnly } as unknown as RelatedGroupsPage]
        : undefined;
    return {
      data: pages && { pages },
      isPending: !pages,
      isError: answer === "failed",
      hasNextPage: typeof answer === "object" && !!answer.more,
      fetchNextPage: () => board.next++,
    };
  },
}));

const property = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}) =>
  ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const properties = [
  property("name", "title"),
  property("sprint", "relation", { databaseId: "sprints", single: true }),
  property("areas", "relation", { databaseId: "areas" }),
  property("parent", "relation", { databaseId: "tasks", single: true, role: "parent" }),
  property("state", "select", { options: [{ id: "todo", name: "To do", color: "gray" }] }),
];
const row = (id: string, values: Record<string, CellValue>) =>
  ({ id, title: id, icon: null, pageType: "document", values: { name: id, ...values } }) as unknown as DatabaseRow;
const sprints = {
  rows: [
    { id: "s12", title: "Sprint 12" },
    { id: "s13", title: "Sprint 13" },
  ],
};
const areas = {
  rows: [
    { id: "web", title: "Web" },
    { id: "app", title: "App" },
    { id: "api", title: "API" },
  ],
};
const cards = [row("A", { sprint: ["s12"], areas: ["web", "app"], state: "todo" }), row("B", { sprint: ["s12"] }), row("C", {})];

const updateCell = vi.fn();
const addRow = vi.fn();
const updateView = vi.fn();
const actions = { updateCell: { mutate: updateCell }, addRow: { mutate: addRow }, updateView: { mutate: updateView } } as never;

let data: DatabaseData;
let config: ViewConfig;
let editable: boolean;
let published: Partial<DatabaseViewInfo>;

beforeEach(() => {
  board.slots = [];
  board.asked = [];
  board.next = 0;
  board.answers = { sprint: sprints, areas };
  vi.clearAllMocks();
  data = {
    id: "tasks",
    title: "Tasks",
    role: "editor",
    locked: false,
    properties,
    rows: cards,
    people: {},
    related: Object.fromEntries([...sprints.rows, ...areas.rows].map(({ id, title }) => [id, { title, icon: null, databaseId: "x" }])),
    rollupTargets: {},
  } as unknown as DatabaseData;
  config = { groupBy: "sprint", relatedGroups: "all" };
  editable = true;
  published = {};
});

type Props = Record<string, any>;
/** Every element of what a component returned; the components in it aren't called. */
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((prop) => elements(prop as ReactNode))];
}
const view = () => ({ id: "v", name: "Board", type: "board", config, position: 0, ...published }) as DatabaseViewInfo;
function draw() {
  board.at = 0;
  const ctx = { properties: data.properties, rows: data.rows, people: {}, related: data.related, rollupTargets: {} };
  return elements(BoardView({ data: { ...data, role: editable ? "editor" : "viewer" }, actions, rowHref: ({ id }) => id, view: view(), ctx, rows: data.rows, editable }));
}
const lanes = () => draw().filter(({ props }) => "data-group" in props);
/** The columns, in one row of columns or in all of them. */
const columns = (lane?: string) =>
  (lane === undefined ? draw() : elements(lanes().find(({ props }) => props["data-group"] === lane)!)).filter(({ props }) => "data-column" in props);
const column = (key: string, lane?: string) => columns(lane).find(({ props }) => props["data-column"] === key)!;
const cardsIn = (section: ReactElement<Props>) => elements(section.props.children).filter(({ type }) => type === BoardCard);
const shown = (lane?: string) => columns(lane).map((section) => [section.props["data-column"], cardsIn(section).map(({ props }) => props.title)]);
const event = (more: object = {}) => ({ dataTransfer: {}, preventDefault: vi.fn(), stopPropagation() {}, currentTarget: {}, ...more });
const rect = (top: number, height: number) => ({ top, height, bottom: top + height });
/** Over a column on the screen, whose cards are 40 high with 10 between them: the pointer is in the gap before card `gap`. */
function over(section: ReactElement<Props>, gap: number) {
  const cards = cardsIn(section).map((_, i) => ({ getBoundingClientRect: () => rect(i * 50, 40) }));
  const line = { style: { top: "" }, hidden: true };
  const list = { querySelectorAll: () => cards, querySelector: () => line, getBoundingClientRect: () => rect(-20, 500), contains: () => false };
  return { ...event({ currentTarget: list, clientY: gap * 50 - 5 }), line };
}
const card = (title: string, key: string, lane?: string) => cardsIn(column(key, lane)).find(({ props }) => props.title === title)!;
/** Drops a card in a gap of a column: below its last card, unless told otherwise. True when the column takes it. */
function drag(title: string, from: [string, string?], to: [string, string?], gap = cardsIn(column(...to)).length) {
  card(title, ...from).props.onDragStart(event());
  const above = over(column(...to), gap);
  column(...to).props.onDragOver(above);
  column(...to).props.onDrop(over(column(...to), gap));
  card(title, ...from).props.onDragEnd();
  return above.preventDefault.mock.calls.length > 0;
}
/** The "+ New" of a column. */
const add = (key: string, lane?: string) => elements(column(key, lane)).find(({ props }) => "prefill" in props);

it("a board of one project has its options as columns, and any other that a card still has; one over all has all", () => {
  const of = (id: string, name: string, project?: string) => ({
    id,
    name,
    color: "gray" as const,
    ...(project && { when: { propertyId: "project", isAnyOf: [project] } }),
  });
  const state = property("state", "select", {
    options: [of("draft", "Draft", "app"), of("idea", "Idea", "web"), of("done", "Done", "app"), of("live", "Done", "web"), of("open", "Open")],
  });
  data = {
    ...data,
    properties: [property("name", "title"), property("project", "relation", { databaseId: "projects", single: true }), state],
    rows: [row("A", { project: ["app"], state: "draft" }), row("Moved", { project: ["app"], state: "idea" })],
    related: Object.fromEntries(["App", "Web"].map((title) => [title.toLowerCase(), { title, icon: null, databaseId: "projects" }])),
  } as unknown as DatabaseData;
  config = { groupBy: "state", filters: [{ propertyId: "project", operator: "contains", rowIds: ["app"] }] };
  expect(shown()).toEqual([
    ["draft", ["A"]],
    ["idea", ["Moved"]],
    ["done", []],
    ["open", []],
    ["", []],
  ]);
  data.rows = data.rows.slice(0, 1);
  expect(shown().map(([key]) => key)).toEqual(["draft", "done", "open", ""]);
  config = { groupBy: "state" };
  expect(shown().map(([key]) => key)).toEqual(["draft", "idea", "done", "live", "open", ""]);
});

it("a board by the categories of a status has a column for each that has options, and a card moved there gets its first", () => {
  const of = (id: string, group: SelectOption["group"]) => ({ id, name: id, color: "gray" as const, group });
  const options = [of("someday", "backlog"), of("open", "todo"), of("next", "todo"), of("shipped", "done"), of("live", "done"), of("dropped", "cancelled")];
  data = {
    ...data,
    properties: [property("name", "title"), property("state", "status", { options })],
    rows: [row("A", { state: "next" }), row("B", { state: "live" }), row("C", { state: "dropped" })],
  } as unknown as DatabaseData;
  config = { groupBy: "state", groupCategories: true };
  expect(shown()).toEqual([
    ["$backlog", []],
    ["$todo", ["A"]],
    ["$done", ["B"]],
    ["$cancelled", ["C"]],
    ["", []],
  ]);
  // The column says the category only, so each card says its status; a column of one option says it for them.
  const said = (key: string) => elements(cardsIn(column(key))[0]!.props.children).flatMap(({ props }) => (props.prop ? [props.prop.id] : []));
  expect(said("$todo")).toEqual(["state"]);
  config = { groupBy: "state" };
  expect(said("next")).toEqual([]);
  config = { groupBy: "state", groupCategories: true };
  expect(add("$done")!.props.prefill()).toMatchObject({ values: { state: "shipped" } });
  expect(drag("A", ["$todo"], ["$done"])).toBe(true);
  expect(updateCell).toHaveBeenCalledWith({ rowId: "A", values: { state: "shipped" }, place: { after: "B" } });
  // The categories of one column say nothing about another.
  config = { groupBy: "gone", groupCategories: true };
  expect(shown().map(([key]) => key)).toEqual([...options.map(({ id }) => id), ""]);
});

describe("a board by a relation", () => {
  it("has a column for a sprint without cards, in the order of the sprints", () => {
    expect(shown()).toEqual([
      ["s12", ["A", "B"]],
      ["s13", []],
      ["", ["C"]],
    ]);
    expect(board.asked).toContain("sprint");
    // Those with cards only: when it says so, and as it was before boards could say it.
    for (const relatedGroups of ["used", undefined] as const) {
      config = { groupBy: "sprint", relatedGroups };
      expect(shown()).toEqual([
        ["s12", ["A", "B"]],
        ["", ["C"]],
      ]);
    }
  });

  it("waits for its columns, and shows those of its cards when they can't be had", () => {
    board.answers = {};
    expect(columns()).toEqual([]);
    expect(draw().some(({ props }) => "data-board-waiting" in props)).toBe(true);
    board.answers = { sprint: "failed" };
    expect(shown()).toEqual([
      ["s12", ["A", "B"]],
      ["", ["C"]],
    ]);
  });

  it("changes the sprint of a card dragged to another column, and empties it", () => {
    // One sprint only: the new one takes the place of the old. Of several, only the links that change are written.
    drag("A", ["s12"], ["s13"]);
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "A", values: { sprint: ["s13"] } });
    drag("A", ["s12"], [""]);
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "A", values: { sprint: { remove: ["s12"] } }, place: { after: "C" } });
    drag("C", [""], ["s13"]);
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "C", values: { sprint: ["s13"] } });
    updateCell.mockClear();
    drag("A", ["s12"], ["s12"], 0);
    drag("A", ["s12"], ["s12"], 1);
    expect(updateCell).not.toHaveBeenCalled();
  });

  it("changes column and row of columns in one request, and only the entry the card left", () => {
    config = { groupBy: "sprint", subGroupBy: "areas", relatedGroups: "all", relatedSubGroups: "all" };
    expect(lanes().map(({ props }) => props["data-group"])).toEqual(["web", "app", "api", ""]);
    expect(shown("api")).toEqual([
      ["s12", []],
      ["s13", []],
      ["", []],
    ]);
    drag("A", ["s12", "web"], ["s13", "api"]);
    expect(updateCell.mock.calls).toEqual([[{ rowId: "A", values: { sprint: ["s13"], areas: { add: ["api"], remove: ["web"] } } }]]);
    updateCell.mockClear();
    drag("A", ["s12", "web"], ["s12", "api"]);
    expect(updateCell.mock.calls).toEqual([[{ rowId: "A", values: { areas: { add: ["api"], remove: ["web"] } } }]]);
  });

  it("gives a new card its column and its row of columns", () => {
    const made = (key: string, lane?: string): NewRowValues => add(key, lane)!.props.prefill();
    expect(made("s13").links).toEqual({ sprint: ["s13"] });
    config = { groupBy: "sprint", subGroupBy: "state", relatedGroups: "all" };
    expect(made("s13", "todo")).toMatchObject({ links: { sprint: ["s13"] }, values: { state: "todo" } });
    // The button makes one with the same.
    add("s13", "todo")!.props.add(made("s13", "todo"));
    expect(addRow).toHaveBeenCalledWith(made("s13", "todo"));
    // One sprint only: the column wins over the filter.
    config = { groupBy: "sprint", relatedGroups: "all", filters: [{ propertyId: "sprint", operator: "contains", rowIds: ["s12"] }] };
    expect(made("s13").links).toEqual({ sprint: ["s13"] });
  });

  it("takes cards and adds some only for the sprints that the person can link, where that isn't all", () => {
    board.answers = { sprint: { ...sprints, readOnly: ["s13"] } };
    expect(drag("A", ["s12"], ["s13"])).toBe(false);
    expect(updateCell).not.toHaveBeenCalled();
    expect([!!add("s12"), !!add("s13"), !!add("")]).toEqual([true, false, true]);
    expect(drag("C", [""], ["s12"])).toBe(true);
    // Taking the sprint away isn't theirs to do either.
    board.answers = { sprint: { ...sprints, readOnly: [""] } };
    expect(drag("A", ["s12"], [""])).toBe(false);
    expect(drag("A", ["s12"], ["s13"])).toBe(true);
  });

  it("takes no cards and adds none where the person can't link a sprint", () => {
    board.answers = { sprint: { ...sprints, writable: false } };
    expect(drag("A", ["s12"], ["s13"])).toBe(false);
    expect(updateCell).not.toHaveBeenCalled();
    // In its own column it can still be put in order; one that is alone there can't go anywhere.
    drag("A", ["s12"], ["s12"]);
    expect(updateCell.mock.calls).toEqual([[{ rowId: "A", values: {}, place: { after: "B" } }]]);
    updateCell.mockClear();
    expect(card("C", "").props.draggable).toBe(false);
    expect(add("s13")).toBeUndefined();
    board.answers = { sprint: sprints };
    editable = false;
    expect(card("A", "s12").props.draggable).toBe(false);
    // The rows of columns alone: cards change column, not row.
    editable = true;
    board.answers = { sprint: sprints, areas: { ...areas, writable: false } };
    config = { groupBy: "sprint", subGroupBy: "areas", relatedGroups: "all", relatedSubGroups: "all" };
    drag("A", ["s12", "web"], ["s13", "api"]);
    expect(updateCell.mock.calls).toEqual([[{ rowId: "A", values: { sprint: ["s13"] } }]]);
    // The same column of another row of columns would show the card where it was.
    expect(drag("A", ["s12", "web"], ["s12", "app"])).toBe(false);
  });

  it("says how many cards a filter on the sprints leaves out", () => {
    config = { groupBy: "sprint", relatedGroups: { filters: [{ propertyId: "open", operator: "checked" }] } };
    board.answers = { sprint: { rows: [sprints.rows[1]!] } };
    expect(shown()).toEqual([
      ["s13", []],
      ["", ["C"]],
    ]);
    expect(draw().find(({ props }) => "data-left-out" in props)!.props.children).toMatch(/^2 /);
  });

  it("has the next sprints behind a button", () => {
    const more = () => draw().find(({ props }) => "data-more-columns" in props);
    expect(more()).toBeUndefined();
    board.answers = { sprint: { ...sprints, more: true } };
    more()!.props.onClick();
    expect(board.next).toBe(1);
  });

  it("keeps the order of more than a hundred sprints before and after the next ones are there", () => {
    // By title they would be the other way round.
    const many = Array.from({ length: 130 }, (_, i) => ({ id: `s${i}`, title: `Sprint ${900 - i}` }));
    const used = many.filter((_, i) => i % 10 !== 5);
    data = {
      ...data,
      rows: used.map(({ id }) => row(`In ${id}`, { sprint: [id] })),
      related: Object.fromEntries(used.map(({ id, title }) => [id, { title, icon: null, databaseId: "sprints" }])),
    };
    const first = { rows: many.slice(0, 100), later: used.filter(({ id }) => Number(id.slice(1)) >= 100).map(({ id }) => id), more: true };
    const keys = () => shown().map(([key]) => key);
    for (const relatedGroups of ["all", "used"] as const) {
      config = { groupBy: "sprint", relatedGroups };
      board.answers = { sprint: first };
      const before = keys();
      expect(before).toEqual([
        ...(relatedGroups === "all" ? many.slice(0, 100) : used.filter(({ id }) => Number(id.slice(1)) < 100)).map(({ id }) => id),
        ...first.later,
        "",
      ]);
      board.answers = { sprint: { ...first, rows: many, more: false } };
      expect(keys().filter((key) => before.includes(key))).toEqual(before);
    }
    // Of its own rows too.
    data = { ...data, rows: [...many].map(({ id, title }, i) => ({ ...row(id, { parent: [`s${129 - i}`] }), title })) };
    data.related = Object.fromEntries(many.map(({ id, title }) => [id, { title, icon: null, databaseId: "tasks" }]));
    config = { groupBy: "parent", relatedGroups: "all" };
    expect(keys()).toEqual([...many.map(({ id }) => id), ""]);
  });

  it("shows the rows of its own database without asking, those with cards unless told otherwise", () => {
    data = { ...data, rows: [row("P", {}), row("Q", { parent: ["P"] })], related: { P: { title: "P", icon: null, databaseId: "tasks" } } };
    config = { groupBy: "parent" };
    expect(shown()).toEqual([
      ["P", ["Q"]],
      ["", ["P"]],
    ]);
    config = { groupBy: "parent", relatedGroups: "all" };
    expect(shown()).toEqual([
      ["P", ["Q"]],
      ["Q", []],
      ["", ["P"]],
    ]);
    expect(board.asked).toEqual([]);
    // More than are shown at first.
    data = { ...data, rows: Array.from({ length: 150 }, (_, i) => row(`R${i}`, {})) };
    expect(shown()).toHaveLength(101);
    draw()
      .find(({ props }) => "data-more-columns" in props)!
      .props.onClick();
    expect(shown()).toHaveLength(151);
  });

  it("shows a visitor the columns the server publishes, and asks for none", () => {
    editable = false;
    published = { rowIds: ["A", "B", "C"], relatedGroups: { groupBy: ["s12"] } };
    expect(shown()).toEqual([
      ["s12", ["A", "B"]],
      ["", ["C"]],
    ]);
    expect(board.asked).toEqual([]);
  });

  it("leaves a board by another column as it was", () => {
    config = { groupBy: "state" };
    expect(shown()).toEqual([
      ["todo", ["A"]],
      ["", ["B", "C"]],
    ]);
    expect(board.asked).toEqual([]);
    drag("A", ["todo"], [""]);
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "A", values: { state: null }, place: { after: "C" } });
    expect(add("todo")!.props.prefill()).toMatchObject({ values: { state: "todo" }, links: {} });
  });
});

describe("the order by hand", () => {
  const todo = { state: "todo" };
  const placed = () => updateCell.mock.calls.map(([{ values, place }]) => [values, place]);
  beforeEach(() => {
    config = { groupBy: "state" };
    data = { ...data, rows: [row("A", todo), row("X", {}), row("B", todo), row("C", todo), row("Y", {})] };
  });

  it("puts a card between two others of its column, first and last", () => {
    drag("C", ["todo"], ["todo"], 1);
    drag("C", ["todo"], ["todo"], 0);
    drag("A", ["todo"], ["todo"], 2);
    drag("A", ["todo"], ["todo"], 3);
    expect(placed()).toEqual([
      [{}, { after: "A" }],
      [{}, { before: "A" }],
      [{}, { after: "B" }],
      [{}, { after: "C" }],
    ]);
    updateCell.mockClear();
    for (const gap of [1, 2]) drag("B", ["todo"], ["todo"], gap);
    expect(placed()).toEqual([]);
  });

  it("changes the column and the place in one request", () => {
    drag("X", [""], ["todo"], 0);
    drag("X", [""], ["todo"], 2);
    expect(updateCell.mock.calls).toEqual([
      [{ rowId: "X", values: todo, place: { before: "A" } }],
      [{ rowId: "X", values: todo, place: { after: "B" } }],
    ]);
  });

  it("goes by the cards that are shown: without filtered ones, and those not reached yet", () => {
    config = { groupBy: "state", filters: [{ propertyId: "name", operator: "not_contains", value: "B" }] } as ViewConfig;
    data = { ...data, rows: Array.from({ length: 60 }, (_, i) => row(`R${i}`, todo)) };
    drag("R0", ["todo"], ["todo"]);
    expect(placed()).toEqual([[{}, { after: "R49" }]]);
  });

  it("marks the gap the card would go to, and nothing where it only changes the column", () => {
    card("C", "todo").props.onDragStart(event());
    const at = (gap: number) => {
      const e = over(column("todo"), gap);
      column("todo").props.onDragOver(e);
      return [e.line.hidden, e.line.style.top];
    };
    // The list starts 20 above its first card.
    expect([0, 1, 3].map(at)).toEqual([
      [false, "17px"],
      [false, "65px"],
      [false, "163px"],
    ]);
    config = { ...config, sorts: [{ propertyId: "name", direction: "asc" }] };
    expect(at(1)).toEqual([true, ""]);
  });

  it("isn't written from a sorted view, which says what sorts it and lets those who may change it stop that", () => {
    config = { groupBy: "state", sorts: [{ propertyId: "sprint", direction: "asc" }] };
    drag("X", [""], ["todo"], 0);
    drag("C", ["todo"], ["todo"], 0);
    expect(updateCell.mock.calls).toEqual([[{ rowId: "X", values: todo }]]);
    const note = () => {
      const found = draw().find(({ type }) => type === SortedNote);
      return found ? elements(SortedNote(found.props as Parameters<typeof SortedNote>[0])) : [];
    };
    const button = () => note().find(({ type }) => type === "button");
    expect(note().some(({ props }) => props.children === "Sorted by sprint")).toBe(true);
    button()!.props.onClick();
    expect(updateView).toHaveBeenCalledWith({ viewId: "v", config: { groupBy: "state", sorts: [] } });
    data = { ...data, locked: true };
    expect(note().length).toBeGreaterThan(0);
    expect(button()).toBeUndefined();
    editable = false;
    expect(note()).toEqual([]);
    // Sorted by a column that is gone is not sorted.
    [editable, config] = [true, { groupBy: "state", sorts: [{ propertyId: "gone", direction: "asc" }] }];
    expect(note()).toEqual([]);
    drag("C", ["todo"], ["todo"], 0);
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "C", values: {}, place: { before: "A" } });
  });

  it("moves with Alt and an arrow, one step in its column", () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const press = (title: string, key: string, altKey = true) => {
      const target = {};
      const e = event({ key, altKey, target, currentTarget: target });
      card(title, "todo").props.onKeyDown(e);
      return e.preventDefault.mock.calls.length;
    };
    expect(press("B", "ArrowUp")).toBe(1);
    expect(press("B", "ArrowDown")).toBe(1);
    expect(placed()).toEqual([
      [{}, { before: "A" }],
      [{}, { after: "C" }],
    ]);
    updateCell.mockClear();
    press("A", "ArrowUp");
    expect(press("B", "ArrowUp", false)).toBe(0);
    config = { ...config, sorts: [{ propertyId: "name", direction: "asc" }] };
    expect(press("B", "ArrowUp")).toBe(0);
    expect(placed()).toEqual([]);
    vi.unstubAllGlobals();
  });
});

describe("without dragging", () => {
  /** A card itself, drawn as often as asked. Its state lies behind that of the board. */
  function drawn(props: Props) {
    board.at = 1000;
    return elements(BoardCard(props as Parameters<typeof BoardCard>[0]));
  }
  const button = (parts: ReactElement<Props>[]) => parts.find(({ props }) => props["aria-haspopup"] === "menu");
  /** The menu of a card, opened with the button on it. */
  function menu(title: string, key: string, lane?: string) {
    const { props } = card(title, key, lane);
    drawn(props)[0]!.props.onPointerEnter?.();
    button(drawn(props))!.props.onClick(event());
    const { choices, onClose } = draw().find(({ props }) => "choices" in props)!.props as { choices: MoveChoice[]; onClose: () => void };
    return elements(MoveCard({ anchor: {} as HTMLElement, choices, onClose })).filter(({ props }) => props.role === "menuitemradio");
  }

  it("a card moves to a column or a row of columns from its menu", () => {
    config = { groupBy: "sprint", subGroupBy: "areas", relatedGroups: "all", relatedSubGroups: "all" };
    const items = menu("A", "s12", "web");
    expect(items.map(({ props }) => props["aria-checked"])).toEqual([true, false, false, true, false, false, false]);
    items[1]!.props.onClick();
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "A", values: { sprint: ["s13"] } });
    menu("A", "s12", "web")[5]!.props.onClick();
    expect(updateCell).toHaveBeenLastCalledWith({ rowId: "A", values: { areas: { add: ["api"], remove: ["web"] } } });
    // Closed once something is chosen.
    expect(draw().some(({ props }) => "choices" in props)).toBe(false);
  });

  it("a card moves up and down from its menu, as far as there is somewhere to go", () => {
    config = { groupBy: "state" };
    data = { ...data, rows: ["A", "B", "C"].map((id) => row(id, { state: "todo" })) };
    const steps = (title: string) => {
      const { props } = card(title, "todo");
      drawn(props)[0]!.props.onPointerEnter?.();
      button(drawn(props))!.props.onClick(event());
      const found = draw().find(({ props }) => "choices" in props)!.props as Parameters<typeof MoveCard>[0];
      return elements(MoveCard(found)).filter(({ props }) => props.role === "menuitem");
    };
    const names = (title: string) => steps(title).map(({ props }) => props.children[1]);
    expect(names("A")).toEqual(["Move down", "Move to the bottom"]);
    expect(names("B")).toEqual(["Move to the top", "Move up", "Move down", "Move to the bottom"]);
    steps("C")[0]!.props.onClick();
    steps("C")[1]!.props.onClick();
    expect(updateCell.mock.calls).toEqual([
      [{ rowId: "C", values: {}, place: { before: "A" } }],
      [{ rowId: "C", values: {}, place: { after: "A" } }],
    ]);
    config = { groupBy: "state", sorts: [{ propertyId: "name", direction: "asc" }] };
    expect(names("B")).toEqual([]);
  });

  it("the button of the menu is drawn once the pointer or the keyboard comes to the card, and for a finger at once", () => {
    const { props } = card("A", "s12");
    for (const come of ["onPointerEnter", "onFocus"]) {
      board.slots = [];
      const [article] = drawn(props);
      expect(button(drawn(props))).toBeUndefined();
      expect(article!.props.tabIndex).toBe(0);
      article!.props[come]();
      expect(button(drawn(props))).toBeDefined();
      // It stays, so that the menu keeps its place and the keyboard gets back to it.
      expect(drawn(props)[0]!.props[come]).toBeUndefined();
    }
    board.slots = [];
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(button(drawn(props))).toBeDefined();
    vi.unstubAllGlobals();
  });

  it("there is no menu on a board that takes no cards", () => {
    editable = false;
    const { props } = card("A", "s12");
    const [article] = drawn(props);
    expect([article!.props.tabIndex, article!.props.onPointerEnter, article!.props.onFocus]).toEqual([undefined, undefined, undefined]);
    expect(button(drawn(props))).toBeUndefined();
  });
});

describe("the setting", () => {
  const options = (axis: "groupBy" | "subGroupBy", onChange = vi.fn(), onEditFilter = vi.fn()) => ({
    onChange,
    onEditFilter,
    radios: elements(RelatedGroupsSetting({ view: view(), axis, onChange, onEditFilter })).filter(({ props }) => props.role === "radio"),
  });
  const checked = (radios: ReactElement<Props>[]) => radios.findIndex(({ props }) => props["aria-checked"]);

  it("is all, those with cards, or a filter; each kind of group has its own", () => {
    expect(checked(options("groupBy").radios)).toBe(0);
    config = { groupBy: "sprint" };
    expect(checked(options("groupBy").radios)).toBe(1);
    config = { groupBy: "sprint", relatedGroups: { filters: [{ propertyId: "open", operator: "checked" }] } };
    const { radios, onChange, onEditFilter } = options("groupBy");
    expect(checked(radios)).toBe(2);
    radios[1]!.props.onClick();
    expect(onChange).toHaveBeenLastCalledWith({ relatedGroups: "used" });
    radios[2]!.props.onClick();
    expect(onEditFilter).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledOnce();
    const lane = options("subGroupBy");
    expect(checked(lane.radios)).toBe(1);
    lane.radios[0]!.props.onClick();
    expect(lane.onChange).toHaveBeenLastCalledWith({ relatedSubGroups: "all" });
  });
});
