import assert from "node:assert/strict";
import test from "node:test";
import {
  conditionOfNewOption,
  controllingColumn,
  groupRows,
  namedOption,
  newRowValues,
  offeredOptions,
  offersOfView,
  optionsOfBoard,
  propertyConfigSchema,
  THIS_PAGE,
  updatePropertyInput,
  withStartingStatus,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type PropertyType,
  type SelectOption,
  type ViewContext,
  type ViewFilter,
} from "../src/index.js";
import { closingOptions, linkedRowOf, newLinkedValues } from "../src/link-kinds.js";
import { readableOptions, withUnsentOptions } from "../src/narrow-database.js";

type When = SelectOption["when"];
const by = (propertyId: string, ...isAnyOf: string[]): When => ({ propertyId, isAnyOf });
const option = (id: string, when?: When, group?: SelectOption["group"], name = id): SelectOption => ({
  id,
  name,
  color: "gray",
  ...(group && { group }),
  ...(when && { when }),
});
const column = (id: string, type: PropertyType, config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });

const project = column("project", "relation", { databaseId: "projects", single: true });
const teams = column("teams", "relation", { databaseId: "teams" });
const area = column("area", "select", {
  options: [option("ui", by("project", "app")), option("api"), option("css", by("project", "web")), option("lost", by("project", "deleted"))],
});
const labels = column("labels", "multi_select", { options: [option("bug"), option("ios", by("project", "app")), option("seo", by("project", "web"))] });
const status = column("status", "status", {
  options: [
    option("live", by("project", "web"), "done"),
    option("idea", by("project", "web"), "todo"),
    option("draft", by("project", "app"), "todo"),
    option("open", undefined, "todo"),
    option("shipped", by("project", "app", "ops"), "done"),
    option("gone", by("removed", "x"), "in_progress"),
  ],
});
const urgent = column("urgent", "checkbox");
const properties = [column("title", "title"), project, teams, area, labels, status, urgent];
const ids = (options: SelectOption[]) => options.map(({ id }) => id);
const row = (values: DatabaseRow["values"]) => ({ properties, values });
const view = (config: Parameters<typeof offersOfView>[1], ctx: { me?: string; page?: string; properties?: DatabaseProperty[] } = {}) =>
  offersOfView({ properties, rows: [], ...ctx }, config);
const is = (...rowIds: string[]): ViewFilter => ({ propertyId: "project", operator: "contains", rowIds });

test("a row offers the options of its project and the general ones, in select, multi-select and status", () => {
  const app = row({ project: ["app"] });
  assert.deepEqual(ids(offeredOptions(area, app)), ["ui", "api"]);
  assert.deepEqual(ids(offeredOptions(labels, app)), ["bug", "ios"]);
  // By category; one whose column is gone is offered everywhere, one whose project is gone nowhere.
  assert.deepEqual(ids(offeredOptions(status, app)), ["draft", "open", "gone", "shipped"]);
  assert.deepEqual(ids(offeredOptions(area, row({ project: ["web"] }))), ["api", "css"]);
  // Without a project, and with two.
  assert.deepEqual(ids(offeredOptions(area, row({}))), ["api"]);
  assert.deepEqual(ids(offeredOptions(area, row({ project: ["app", "web"] }))), ["ui", "api", "css"]);
  assert.deepEqual(ids(offeredOptions(area, null)), ["ui", "api", "css", "lost"]);
});

test("a view offers what its filters leave", () => {
  const offered = (...input: Parameters<typeof view>) => ids(offeredOptions(area, view(...input)));
  const all = ["ui", "api", "css", "lost"];
  assert.deepEqual(offered({}), all);
  assert.deepEqual(offered({ filters: [is("app")] }), ["ui", "api"]);
  assert.deepEqual(offered({ simpleFilters: [is("app")] }), ["ui", "api"]);
  assert.deepEqual(offered({ filters: [is("app", "web")] }), ["ui", "api", "css"]);
  // One entry only: both hold for the same project.
  assert.deepEqual(offered({ simpleFilters: [is("app", "web")], filters: [is("web", "ops")] }), ["api", "css"]);
  assert.deepEqual(offered({ filters: [is(THIS_PAGE)] }, { page: "web" }), ["api", "css"]);
  assert.deepEqual(offered({ filters: [{ propertyId: "project", operator: "is_empty" }] }), ["api"]);
  // Not exact: a title, "not", another column, or one of several conditions.
  assert.deepEqual(offered({ filters: [{ propertyId: "project", operator: "contains", value: "App" }] }), all);
  assert.deepEqual(offered({ filters: [{ ...is("app"), operator: "not_contains" }] }), all);
  assert.deepEqual(offered({ filters: [{ propertyId: "urgent", operator: "checked" }] }), all);
  assert.deepEqual(offered({ filterMode: "or", filters: [is("app"), { propertyId: "urgent", operator: "checked" }] }), all);
  assert.deepEqual(offered({ filterMode: "or", filters: [is("app"), is("web")] }), ["ui", "api", "css"]);
  assert.deepEqual(offered({ filterMode: "or", filters: [is("app")] }), ["ui", "api"]);
  // A filter that isn't filled in yet doesn't count.
  assert.deepEqual(offered({ filterMode: "or", filters: [is("app"), { propertyId: "urgent", operator: "is" }] }), ["ui", "api"]);
});

test("filters of other kinds of columns are exact too", () => {
  const offered = (when: When, filters: ViewFilter[], me?: string) => {
    const conditional = column("x", "select", { options: [option("general"), option("limited", when)] });
    const all = [...properties, column("who", "person")];
    return offeredOptions(conditional, offersOfView({ properties: all, rows: [], me }, { filters })).length === 2;
  };
  assert.equal(offered(by("urgent", "true"), [{ propertyId: "urgent", operator: "unchecked" }]), false);
  assert.equal(offered(by("urgent", "true"), [{ propertyId: "urgent", operator: "checked" }]), true);
  assert.equal(offered(by("area", "ui"), [{ propertyId: "area", operator: "is", value: "api" }]), false);
  assert.equal(offered(by("labels", "bug"), [{ propertyId: "labels", operator: "contains", value: "bug" }]), true);
  assert.equal(offered(by("who", "ann"), [{ propertyId: "who", operator: "contains", value: "me" }], "ann"), true);
  assert.equal(offered(by("who", "ann"), [{ propertyId: "who", operator: "contains", value: "me" }], "ben"), false);
  // Several entries in a cell: rows of both teams, or of one of each list.
  const team = (...rowIds: string[]): ViewFilter => ({ propertyId: "teams", operator: "contains", rowIds });
  assert.equal(offered(by("teams", "b"), [team("a"), team("b")]), true);
  assert.equal(offered(by("teams", "b"), [team("a"), team("a", "b")]), false);
});

test("a board has a column for each option offered in it, and for any other that a card has", () => {
  const items = [{ project: ["app"], status: "draft" }, { project: ["app"], status: "idea" }, { project: ["app"] }].map(
    (values, i) => ({ id: String(i), title: String(i), icon: null, values }) as unknown as DatabaseRow,
  );
  const ctx: ViewContext = { properties, rows: items, people: {}, related: {}, rollupTargets: {}, locale: "en" };
  const keys = (config: Parameters<typeof offersOfView>[1], order?: string[]) =>
    groupRows(status, items, ctx, order, undefined, optionsOfBoard(ctx, { config }, status)).map((g) => [g.key, g.rows.length]);
  // "idea" is of WEB: the card that still has it is there.
  // prettier-ignore
  assert.deepEqual(keys({ filters: [is("app")] }), [["idea", 1], ["draft", 1], ["open", 0], ["gone", 0], ["shipped", 0], ["", 1]]);
  assert.deepEqual(
    keys({}).map(([key]) => key),
    ["idea", "draft", "open", "gone", "live", "shipped", ""],
  );
  assert.deepEqual(
    keys({ filters: [is("app")] }, ["shipped", "draft"])
      .map(([key]) => key)
      .slice(0, 2),
    ["idea", "shipped"],
  );
  // The server says it to visitors.
  assert.deepEqual([...optionsOfBoard(ctx, { config: {}, optionGroups: ["open"] }, status)!], ["open"]);
  // Nothing set: as ever.
  const plain = column("plain", "select", { options: [option("a"), option("b")] });
  assert.equal(optionsOfBoard(ctx, { config: { filters: [is("app")] } }, plain), null);
});

test("a new row starts with the first status to do that its project offers", () => {
  const start = (values: Record<string, CellValue>) => withStartingStatus(properties, values).status;
  assert.equal(start({ project: ["web"] }), "idea");
  assert.equal(start({ project: ["app"] }), "draft");
  assert.equal(start({}), "open");
  // What somebody asked for comes first, also nothing.
  assert.equal(start({ project: ["web"], status: "live" }), "live");
  assert.equal(start({ project: ["web"], status: null }), null);
  // No conditions: no status, as ever.
  const plain = column("status", "status", { options: status.config.options!.map(({ when: _, ...rest }) => rest) });
  assert.deepEqual(withStartingStatus([project, plain], { project: ["web"] }), { project: ["web"] });
  // None to do is offered.
  const done = column("status", "status", { options: [option("x", undefined, "done"), option("y", by("project", "web"), "todo")] });
  assert.deepEqual(withStartingStatus([project, done], { project: ["app"] }), { project: ["app"] });
  // The server does it. A view of rows without a status says so.
  const empty: ViewFilter = { propertyId: "status", operator: "is_empty", value: "" };
  assert.deepEqual(newRowValues({ properties, rows: [] }, { filters: [is("web"), empty] }), { values: { status: null }, links: { project: ["web"] } });
  assert.deepEqual(newRowValues({ properties: [project, plain], rows: [] }, { filters: [empty] }), { values: {}, links: {} });
});

test("the status of a draft follows its project, unless somebody chose it", () => {
  const draft = withStartingStatus(properties, { project: ["app"] });
  assert.equal(draft.status, "draft");
  assert.equal(withStartingStatus(properties, { ...draft, project: ["web"] }, new Set(["project"])).status, "idea");
  assert.equal(withStartingStatus(properties, { ...draft, project: ["web"] }, new Set(["project", "status"])).status, "draft");
  // Still offered: it stays.
  assert.equal(withStartingStatus(properties, { project: ["web"], status: "open" }, new Set(["project"])).status, "open");
});

test("an option made in a row is offered for what that row is of, once options have conditions", () => {
  assert.deepEqual(conditionOfNewOption(area, properties, { project: ["app"] }), by("project", "app"));
  assert.equal(conditionOfNewOption(area, properties, {}), undefined);
  assert.equal(conditionOfNewOption(column("x", "select", { options: [option("a")] }), properties, { project: ["app"] }), undefined);
  assert.deepEqual(conditionOfNewOption(column("x", "select", { options: [option("a", by("urgent", "true"))] }), properties, {}), by("urgent", "false"));
  // The column of the first condition is gone: the next one that is there.
  assert.equal(controllingColumn(status, properties), "project");
  assert.equal(controllingColumn(column("x", "select", { options: [option("a", by("removed", "x"))] }), properties), "removed");
});

test("of options with one name, the one offered there is meant", () => {
  const doubles = column("s", "status", { options: [option("w", by("project", "web"), "done", "Done"), option("a", by("project", "app"), "done", "done")] });
  assert.equal(namedOption(doubles, "DONE", row({ project: ["app"] }))!.id, "a");
  assert.equal(namedOption(doubles, "Done", row({ project: ["ops"] }))!.id, "w");
  assert.equal(namedOption(doubles, "Done", null)!.id, "w");
  assert.equal(namedOption(doubles, "Open", null), undefined);
});

test("links tell and offer an option without its condition, and close with those of the item's project", () => {
  const item = { id: "i", title: "I", icon: null, values: { project: ["app"], status: "live" } } as unknown as DatabaseRow;
  assert.deepEqual(linkedRowOf(properties, item).status, option("live", undefined, "done"));
  assert.deepEqual(ids(closingOptions(properties, item.values)), ["shipped"]);
  const dependencies = [
    column("blockedBy", "relation", { databaseId: "items", role: "blockedBy", twinPropertyId: "blocks" }),
    column("blocks", "relation", { databaseId: "items", role: "blocks", twinPropertyId: "blockedBy" }),
  ];
  const id = column("id", "unique_id", { numberBy: { relationPropertyId: "project", keyPropertyId: "key" } });
  assert.deepEqual(newLinkedValues([...properties, ...dependencies, id], item, "blocks"), { project: ["app"], blockedBy: ["i"] });
});

test("conditions are stored with an option, in a limited number, and taken away with null only in a change", () => {
  const options = [option("a", by("p", "x"))];
  assert.deepEqual(propertyConfigSchema.parse({ options }), { options });
  const cleared = { options: [{ ...options[0], when: null }] };
  assert.equal(propertyConfigSchema.safeParse(cleared).success, false);
  assert.equal(updatePropertyInput.parse({ config: cleared }).config!.options![0]!.when, null);
  const many = (count: number) => ({
    options: Array.from({ length: count }, (_, i) => option(String(i), by("p", ...Array.from({ length: 500 }, (_, j) => String(j))))),
  });
  assert.equal(propertyConfigSchema.safeParse(many(6)).success, true);
  assert.equal(propertyConfigSchema.safeParse(many(7)).success, false);
  assert.equal(updatePropertyInput.safeParse({ config: many(7) }).success, false);
});

test("a reader of all rows gets no option that is only for what they can't read", () => {
  const knows = (_: DatabaseProperty, id: string) => id !== "web";
  const used =
    (...values: string[]) =>
    () =>
      new Set(values);
  const config = (list: DatabaseProperty[], id: string) => list.find((p) => p.id === id)!.config.options!;
  const sent = readableOptions(properties, knows, used());
  assert.deepEqual(ids(config(sent, "area")), ["ui", "api", "lost"]);
  // In a cell: there, without a word on why.
  assert.deepEqual(config(readableOptions(properties, knows, used("css")), "area")[2], option("css"));
  // Offered for several: those they know.
  const both = column("both", "select", { options: [option("x", by("project", "web", "app"))] });
  assert.deepEqual(config(readableOptions([project, both], knows, used()), "both"), [option("x", by("project", "app"))]);
  // One that depends on an option they don't get goes with it.
  const chained = column("chained", "select", { options: [option("deep", by("area", "css")), option("part", by("area", "css", "ui"))] });
  assert.deepEqual(config(readableOptions([...properties, chained], knows, used()), "chained"), [option("part", by("area", "ui"))]);
  // The same list where nothing is kept back.
  assert.equal(
    readableOptions(properties, () => true, used()),
    properties,
  );
});

test("what somebody wasn't told of stays when they save the options", () => {
  const stored = [option("a"), option("hidden", by("p", "web")), option("part", by("p", "app", "web")), option("used", by("p", "web")), option("z")];
  const sent = [option("a"), option("part", by("p", "app")), option("used"), option("z")];
  const save = (saved: Parameters<typeof withUnsentOptions>[2]) => withUnsentOptions(stored, sent, saved);
  assert.deepEqual(save(sent), stored);
  // A client that doesn't know of conditions.
  assert.deepEqual(save(sent.map(({ when: _, ...rest }) => rest)), stored);
  assert.deepEqual(save([{ ...sent[1]!, name: "Renamed" }, ...sent.slice(2)]), [
    option("hidden", by("p", "web")),
    { ...stored[2]!, name: "Renamed" },
    stored[3],
    stored[4],
  ]);
  const part = (when: When | null) => save([{ ...sent[1]!, when }]).find(({ id }) => id === "part")!.when;
  assert.deepEqual(part(by("p", "ops")), by("p", "ops", "web"));
  assert.deepEqual(part(by("q", "1")), by("q", "1"));
  assert.equal(part(null), undefined);
  // One in a cell that is only for what they can't read isn't theirs to limit no more, nor to delete.
  assert.deepEqual(save(sent.map((o) => ({ ...o, when: o.when ?? null }))), stored);
  assert.deepEqual(ids(save([sent[0]!])), ["a", "hidden", "used"]);
  // Named by a guess.
  assert.deepEqual(
    save([...sent, option("hidden", undefined, undefined, "Guess")]).find(({ id }) => id === "hidden"),
    stored[1],
  );
});
