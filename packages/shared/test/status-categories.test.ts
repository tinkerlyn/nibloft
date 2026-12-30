import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyView,
  defaultStatusOptions,
  groupedBy,
  groupRows,
  groupsByCategory,
  isActiveFilter,
  moveInputs,
  moveToGroup,
  newRowValues,
  normalizeOptions,
  offersOfView,
  openBlockers,
  optionsOfBoard,
  orderedOptions,
  relatedGroupsSchema,
  rowClosed,
  rowDone,
  subItemsOf,
  viewConfigSchema,
  viewFilterSchema,
  withFilterOperator,
  type DatabaseProperty,
  type DatabaseRow,
  type SelectOption,
  type StatusGroup,
  type ViewContext,
  type ViewFilter,
} from "../src/index.js";
import { filterConditionSchema } from "../src/filter-tree.js";
import { closingOptions, linkedRowOf, linkProgress } from "../src/link-kinds.js";

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, type, name: id, config, position: 0 });
const option = (id: string, group?: StatusGroup, when?: SelectOption["when"]): SelectOption => ({ id, name: id, color: "gray", ...(group && { group }), ...(when && { when }) });
const status = column("status", "status", {
  // Not in the order of the categories, as somebody may have stored them.
  options: [option("dropped", "cancelled"), option("shipped", "done"), option("merged", "done"), option("doing", "in_progress"), option("plain"), option("later", "backlog")],
});
const relation = (id: string, role: "parent" | "children" | "blocks" | "blockedBy", twin: string) => column(id, "relation", { databaseId: "db", role, twinPropertyId: twin });
const properties = [
  column("title", "title"),
  status,
  relation("parent", "parent", "children"),
  relation("children", "children", "parent"),
  relation("blockedBy", "blockedBy", "blocks"),
  relation("blocks", "blocks", "blockedBy"),
];
const row = (id: string, state: string | null, values: DatabaseRow["values"] = {}) =>
  ({ id, title: id, icon: null, pageType: "document", values: { status: state, ...values } }) as unknown as DatabaseRow;
const context = (rows: DatabaseRow[], columns = properties): ViewContext => ({ properties: columns, rows, people: {}, related: {}, rollupTargets: {} });
const on = (operator: ViewFilter["operator"], ...categories: StatusGroup[]): ViewFilter => ({ propertyId: "status", operator, categories });
const notClosed = on("is_not", "done", "cancelled");
const each = ["later", "plain", "doing", "shipped", "merged", "dropped"].map((state) => row(state, state));
const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);

test("options follow the five categories, and every one of them is kept", () => {
  const order = ["later", "plain", "doing", "shipped", "merged", "dropped"];
  assert.deepEqual(ids(orderedOptions(status)), order);
  assert.deepEqual(ids(normalizeOptions("status", status.config.options!)), order);
  assert.deepEqual(
    normalizeOptions("status", status.config.options!).map(({ group }) => group),
    ["backlog", "todo", "in_progress", "done", "done", "cancelled"],
  );
});

test("an option of a category this version doesn't know counts as one without a category, and keeps its own", () => {
  const paused = "paused" as StatusGroup;
  const newer = column("status", "status", { options: [option("resting", paused), ...status.config.options!] });
  const order = ["later", "resting", "plain", "doing", "shipped", "merged", "dropped"];
  assert.deepEqual(ids(orderedOptions(newer)), order);
  const kept = normalizeOptions("status", newer.config.options!);
  assert.deepEqual(ids(kept), order);
  assert.equal(kept.find(({ id }) => id === "resting")!.group, paused);
  assert.deepEqual(normalizeOptions("status", kept), kept);
  const resting = row("resting", "resting");
  const one = context([resting], [newer]);
  assert.equal(rowClosed([newer], resting), false);
  assert.deepEqual(ids(applyView(one, { filters: [on("is", "todo")] })), ["resting"]);
});

test("a new status column starts with the three options it always had", () => {
  assert.deepEqual(
    defaultStatusOptions().map(({ id, group }) => [id, group]),
    [["not_started", "todo"], ["in_progress", "in_progress"], ["done", "done"]],
  );
});

test("a cancelled row is closed and isn't done", () => {
  const states = Object.fromEntries([...each, row("none", null), row("gone", "deleted")].map((one) => [one.id, [rowDone(properties, one), rowClosed(properties, one)]]));
  assert.deepEqual(states, {
    later: [false, false],
    plain: [false, false],
    doing: [false, false],
    shipped: [true, true],
    merged: [true, true],
    dropped: [false, true],
    none: [false, false],
    gone: [false, false],
  });
  const checkbox = [column("title", "title"), column("ok", "checkbox")];
  assert.deepEqual([rowDone(checkbox, row("a", null, { ok: true })), rowClosed(checkbox, row("a", null, { ok: true })), rowClosed(checkbox, row("a", null))], [true, true, false]);
  assert.deepEqual([rowDone([properties[0]!], each[0]!), rowClosed([properties[0]!], each[0]!)], [null, null]);
});

test("progress leaves cancelled sub-items out of both numbers", () => {
  const parent = (...children: string[]) => row("parent", "doing", { children });
  const progress = (...children: string[]) => {
    const { items, done, total } = subItemsOf(properties, [parent(...children), ...each], parent(...children));
    assert.deepEqual(linkProgress(items.map((item) => linkedRowOf(properties, item))), { done, total });
    return [done, total, items.length];
  };
  assert.deepEqual(progress("shipped", "merged", "dropped", "plain"), [2, 3, 4]);
  assert.deepEqual(progress("shipped", "dropped"), [1, 1, 2]);
  assert.deepEqual(progress("dropped"), [0, 0, 1]);
  assert.deepEqual(progress(), [0, 0, 0]);
  assert.deepEqual(linkProgress([{ done: null }, { done: true }]), { done: null, total: 2 });
});

test("a cancelled row holds up nothing, and a link to it says so", () => {
  const waits = (blocker: string) => openBlockers(properties, [...each, row("waits", "plain", { blockedBy: [blocker] })]).has("waits");
  assert.deepEqual(["later", "plain", "doing", "shipped", "dropped"].map(waits), [true, true, true, false, false]);
  const linked = (state: string) => (({ done, cancelled, holdsUp }) => ({ done, cancelled, holdsUp }))(linkedRowOf(properties, row(state, state)));
  assert.deepEqual(linked("dropped"), { done: false, cancelled: true, holdsUp: undefined });
  assert.deepEqual(linked("shipped"), { done: true, cancelled: undefined, holdsUp: undefined });
  assert.deepEqual(linked("later"), { done: false, cancelled: undefined, holdsUp: true });
  // A duplicate can be closed either way.
  assert.deepEqual(ids(closingOptions(properties, {})), ["shipped", "merged", "dropped"]);
});

test("a filter on categories is one condition, whichever options there are", () => {
  const rows = [...each, row("none", null), row("gone", "deleted")];
  const shown = (filter: ViewFilter, columns = properties) => ids(applyView(context(rows, columns), { filters: [filter] }));
  assert.deepEqual(shown(on("is", "done")), ["shipped", "merged"]);
  assert.deepEqual(shown(on("is", "backlog", "cancelled")), ["later", "dropped"]);
  assert.deepEqual(shown(notClosed), ["later", "plain", "doing", "none", "gone"]);
  assert.deepEqual([...shown(notClosed), ...shown(on("is", "done", "cancelled"))].sort(), ids(rows).sort());
  // A category without options: no row is in it.
  const three = [properties[0]!, column("status", "status", { options: status.config.options!.filter(({ group }) => group !== "cancelled") })];
  assert.deepEqual(shown(on("is", "cancelled"), three), []);
  // It says nothing of a column that is no status any more.
  assert.equal(isActiveFilter(on("is", "done"), context([], [column("status", "select", status.config)])), false);
});

test("categories go with is and is not, and with nothing else", () => {
  for (const schema of [viewFilterSchema, filterConditionSchema]) {
    const takes = (filter: object) => schema.safeParse(filter).success;
    assert.deepEqual(schema.parse(notClosed), notClosed);
    assert(!takes({ ...notClosed, operator: "contains" }));
    assert(!takes({ ...notClosed, value: "shipped" }));
    assert(!takes({ ...notClosed, rowIds: ["a"] }));
    assert(!takes({ ...notClosed, categories: [] }));
    assert(!takes({ ...notClosed, categories: ["done", "done"] }));
    assert(!takes({ ...notClosed, categories: ["finished"] }));
  }
  assert.deepEqual(viewConfigSchema.parse({ filters: [notClosed], groupCategories: true }), { filters: [notClosed], groupCategories: true });
  // "Open sprints" on a board of sprints.
  assert(relatedGroupsSchema.safeParse({ filters: [notClosed] }).success);
  assert.deepEqual(withFilterOperator(notClosed, "select", "is"), { ...notClosed, operator: "is" });
  assert.deepEqual(withFilterOperator(notClosed, "select", "is_empty"), { propertyId: "status", operator: "is_empty", value: null });
});

test("groups of categories come in the order of the five, for those the column has options of", () => {
  const rows = [...each, row("none", null)];
  const groups = (columns = properties, offered: ReadonlySet<string> | null = null, of = rows) =>
    groupRows(columns[1]!, of, context(of, columns), null, undefined, offered, true).map((group) => [group.key, group.option?.group, ids(group.rows)]);
  assert.deepEqual(groups(), [
    ["$backlog", "backlog", ["later"]],
    ["$todo", "todo", ["plain"]],
    ["$in_progress", "in_progress", ["doing"]],
    ["$done", "done", ["shipped", "merged"]],
    ["$cancelled", "cancelled", ["dropped"]],
    ["", undefined, ["none"]],
  ]);
  const simple = [properties[0]!, column("status", "status", { options: defaultStatusOptions() })];
  assert.deepEqual(groups(simple, null, []).map(([key]) => key), ["$todo", "$in_progress", "$done", ""]);
  // On a board of one project: categories of the options offered there, and of those its cards have.
  assert.deepEqual(groups(properties, new Set(["doing", "merged"]), [each[0]!]).map(([key]) => key), ["$backlog", "$in_progress", "$done", ""]);
});

test("a view says whether it is grouped by category, and forgets it with another column", () => {
  const board = { type: "board" as const, databaseId: "db" };
  const byCategory = groupedBy("groupBy", status, board, true);
  assert(groupsByCategory(status, byCategory));
  assert(!groupsByCategory(status, groupedBy("groupBy", status, board)));
  assert(!groupsByCategory(status, byCategory, "subGroupBy"));
  assert(groupsByCategory(status, groupedBy("subGroupBy", status, board, true), "subGroupBy"));
  const name = column("name", "text");
  assert(!groupsByCategory(name, { ...byCategory, ...groupedBy("groupBy", name, board, true) }));
  // The column became something else, or is gone and the board shows another one.
  assert(!groupsByCategory({ ...status, type: "select" }, byCategory));
  assert(!groupsByCategory({ ...status, id: "other" }, byCategory));
});

const by = (project: string) => ({ propertyId: "project", isAnyOf: [project] });
const project = column("project", "select", { options: [option("app"), option("web")] });
const limited = column("status", "status", { options: [option("todo", "todo"), option("live", "done", by("web")), option("shipped", "done", by("app")), option("merged", "done")] });

test("a row moved to a category gets the first option offered there, and keeps one it has", () => {
  assert.equal(moveToGroup(status, "doing", "$in_progress", "$done"), "shipped");
  assert.equal(moveToGroup(status, "merged", "", "$done"), "merged");
  assert.equal(moveToGroup(status, "merged", "$done", ""), null);
  assert.equal(moveToGroup(status, "doing", "doing", "merged"), "merged");
  const columns = [project, limited];
  const move = (values: DatabaseRow["values"], ...moves: Parameters<typeof moveInputs>[2][number][]) => moveInputs(columns, { values }, moves);
  const toDone = { prop: limited, from: "$todo", to: "$done" };
  assert.deepEqual(move({ project: "app", status: "todo" }, toDone), { status: "shipped" });
  assert.deepEqual(move({ project: null, status: "todo" }, toDone), { status: "merged" });
  // The project it goes to counts, not the one it leaves, whichever of the two is the column of the board.
  const toWeb = { prop: project, from: "app", to: "web" };
  assert.deepEqual(move({ project: "app", status: "todo" }, toDone, toWeb), { project: "web", status: "live" });
  assert.deepEqual(move({ project: "app", status: "todo" }, toWeb, toDone), { project: "web", status: "live" });
  assert.deepEqual(move({ project: "app", status: "todo" }, { ...toDone, to: "$todo" }), {});
});

test("a new row lands in the view it was added to", () => {
  const values = (filters: ViewFilter[], group?: Parameters<typeof newRowValues>[2], columns = [project, limited]) => newRowValues(context([], columns), { filters }, group).values;
  const inApp: ViewFilter = { propertyId: "project", operator: "is", value: "app" };
  assert.deepEqual(values([on("is", "done")]), { status: "merged" });
  assert.deepEqual(values([on("is", "done"), inApp]), { project: "app", status: "shipped" });
  assert.deepEqual(values([on("is", "done"), { propertyId: "status", operator: "is_not", value: "merged" }]), { status: "live" });
  assert.deepEqual(values([on("is", "done", "todo"), notClosed]), { status: "todo" });
  assert.deepEqual(values([notClosed]), {});
  // The status a filter names wins over the first one of the group.
  assert.deepEqual(values([{ propertyId: "status", operator: "is", value: "live" }], { prop: limited, key: "$done" }), { status: "live" });
  assert.deepEqual(values([], [{ prop: limited, key: "$done" }, { prop: project, key: "web" }]), { project: "web", status: "live" });
  assert.deepEqual(values([on("is", "done")], { prop: limited, key: "" }), { status: null });
});

test("a filter on categories says which options, and so which options of other columns, are offered in a view", () => {
  const phase = column("phase", "select", { options: [option("plan", undefined, { propertyId: "status", isAnyOf: ["later"] }), option("review", undefined, { propertyId: "status", isAnyOf: ["shipped"] }), option("any")] });
  const ctx = context([], [status, phase]);
  assert.deepEqual(offersOfView(ctx, { filters: [on("is", "done")] }).only("status"), ["shipped", "merged"]);
  assert.equal(offersOfView(ctx, { filters: [notClosed] }).only("status"), null);
  assert.deepEqual([...optionsOfBoard(ctx, { config: { filters: [on("is", "done")] } }, phase)!], ["review", "any"]);
});
