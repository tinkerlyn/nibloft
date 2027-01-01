// The editor for columns against the real server: columns of every type made, renamed, moved, given another type and
// deleted without a connection, their options too, then sent; "one entry only" with the rows that have more; and a
// change refused because somebody else changed the column meanwhile.
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { describeNotSent } from "../../src/sidebar/notSent";
import { createDatabaseRow } from "../../src/database/writes";
import { movedOption, newOption } from "../../src/database/schema/options";
import { CREATABLE_TYPES, declaredTaskColumnIds, defaultPropertyConfig, emptyButtonConfig, STRUCTURAL_TYPES, taskColumns } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { inviteUser } from "../../../server/test/helpers.ts";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const t = (key, params) => tIn("en", key, params);

async function world() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const db = "/api/databases/" + tasks;
  const column = async (type, name, config, twoWay) => ok(await browser.post(db + "/properties", { type, name, config, twoWay })).property;
  const properties = async (id = tasks) => ok(await browser.get("/api/databases/" + id)).database.properties;
  const row = async (title, values = {}) => ok(await browser.post(db + "/rows", { title, values })).row.id;
  const cell = async (id, property) => ok(await browser.get(`${db}/rows/${id}`)).row.values[property] ?? null;
  let engine, model, replica;
  const selection = { databaseId: tasks };
  const read = async (id) => (await model.readColumns(selection)).properties.find((property) => property.id === id);
  const change = async (id, patch) => model.changeProperty(selection, { kind: "update", expected: await read(id), ...patch });
  return {
    f,
    browser,
    db,
    projects,
    tasks,
    selection,
    column,
    properties,
    row,
    cell,
    read,
    change,
    async open() {
      ({ engine, model, replica } = await f.open(await f.connect()));
      expect(await engine.sync()).toEqual({ phase: "idle" });
      await follow(model, selection, { databaseId: projects });
      return { engine, model, replica };
    },
    offline: () => f.instance.setOffline(true),
    async online() {
      f.instance.setOffline(false);
      expect(await engine.sync()).toEqual({ phase: "idle" });
    },
    remove: async (id) => model.changeProperty(selection, { kind: "delete", expected: await read(id) }),
    notSent: async () => {
      const records = await engine.readNotSent();
      const pages = new Map(
        (await replica.read("SELECT frame FROM sync_frames WHERE key LIKE 'page:%'")).map(({ frame }) => [JSON.parse(frame).id, JSON.parse(frame)]),
      );
      return records.map((record) => ({ record, shown: describeNotSent(record, { pages, spaces: new Map(), siblings: new Map() }, t) }));
    },
  };
}

it("makes a column of every type offline, renames, moves and deletes them, and the server has the same", async () => {
  const w = await world();
  const link = await w.column("relation", "Project", { databaseId: w.projects }, true);
  const cost = ok(await w.browser.post(`/api/databases/${w.projects}/properties`, { type: "number", name: "Cost" })).property;
  ok(await w.browser.patch("/api/admin/plugins/rating", { enabled: true }));
  const before = await w.properties();
  const { model } = await w.open();
  w.offline();
  const configs = {
    relation: { databaseId: w.projects },
    rollup: { relationPropertyId: link.id, targetPropertyId: cost.id, rollupFunction: "sum" },
    button: { button: emptyButtonConfig() },
    plugin: { plugin: { id: "rating", type: "stars" } },
  };
  const made = {};
  for (const type of CREATABLE_TYPES) {
    made[type] = randomUUID();
    await model.createProperty(w.selection, made[type], {
      type,
      name: "New " + type,
      config: configs[type] ?? {},
      ...(type === "relation" && { twoWay: true }),
    });
    expect(await w.read(made[type])).toMatchObject({ name: "New " + type, type });
  }
  for (const type of CREATABLE_TYPES) await w.change(made[type], { name: "My " + type });
  const reversed = (await model.readColumns(w.selection)).properties.map(({ id }) => id).reverse();
  await model.changeProperty(w.selection, { kind: "move", order: reversed });
  expect((await model.readColumns(w.selection)).properties.map(({ id }) => id)).toEqual(reversed);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const saved = await w.properties();
  expect(saved.map(({ id }) => id)).toEqual(reversed);
  for (const type of CREATABLE_TYPES) {
    const property = saved.find(({ id }) => id === made[type]);
    expect(property).toMatchObject({ type, name: "My " + type, config: configs[type] ?? defaultPropertyConfig(type) });
  }
  expect((await w.properties(w.projects)).filter(({ type }) => type === "relation")).toHaveLength(2);

  // What this iPad shows is what the server has, and it can go on from there without asking for anything.
  await model.refresh(w.selection);
  expect((await model.readColumns(w.selection)).properties).toEqual(saved);
  w.offline();
  for (const type of CREATABLE_TYPES) await w.remove(made[type]);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect((await w.properties()).map(({ id }) => id).sort()).toEqual(before.map(({ id }) => id).sort());
  // The other side of the deleted relation stays, one way.
  expect((await w.properties(w.projects)).filter(({ config }) => config.twinPropertyId)).toHaveLength(1);
}, 120_000);

it("changes every type that can change to another one offline, with its values converted by the server", async () => {
  const w = await world();
  const types = CREATABLE_TYPES.filter((type) => !STRUCTURAL_TYPES.includes(type));
  const from = Object.fromEntries(await Promise.all(types.map(async (type) => [type, (await w.column(type, "Was " + type)).id])));
  const text = (await w.column("text", "Course")).id;
  const rows = [await w.row("One", { [text]: "Biology" }), await w.row("Two", { [text]: "Physics" })];
  const { model } = await w.open();
  w.offline();
  const to = (type) => types[(types.indexOf(type) + 1) % types.length];
  for (const type of types) await w.change(from[type], { type: to(type) });
  await w.change(text, { type: "select" });
  // Its options come from the values, which only the server converts: until then they can't be edited.
  expect((await model.readColumns(w.selection)).retyped.has(text)).toBe(true);
  await expect(w.change(text, { config: { options: [newOption("New", [], randomUUID())] } })).rejects.toMatchObject({ reason: "waiting" });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const saved = await w.properties();
  for (const type of types) expect(saved.find(({ id }) => id === from[type]).type).toBe(to(type));
  const course = saved.find(({ id }) => id === text);
  expect(course.config.options.map(({ name }) => name).sort()).toEqual(["Biology", "Physics"]);
  expect(await w.cell(rows[0], text)).toBe(course.config.options.find(({ name }) => name === "Biology").id);
  await model.refresh(w.selection);
  await w.change(text, { config: { options: course.config.options.map((option) => ({ ...option, color: "red" })) } });
  await w.online();
  expect((await w.properties()).find(({ id }) => id === text).config.options.every(({ color }) => color === "red")).toBe(true);
}, 120_000);

it.each(["select", "multi_select", "status"])(
  "adds, renames, colours, sorts and deletes the options of a %s column offline",
  async (type) => {
    const w = await world();
    const options = ["One", "Two", "Three"].map((name, index) => ({ id: "option-" + index, name, color: "gray", ...(type === "status" && { group: "todo" }) }));
    const { id } = await w.column(type, "Stage", { options });
    const value = (option) => (type === "multi_select" ? [option] : option);
    const row = await w.row("Row", { [id]: value("option-0") });
    const other = await w.row("Other", { [id]: value("option-1") });
    await w.open();
    w.offline();
    const edit = async (make) => w.change(id, { config: { options: make((await w.read(id)).config.options) } });
    const added = newOption("Four", options, randomUUID(), type === "status" ? "todo" : undefined);
    await edit((list) => [...list, added]);
    await edit((list) => list.map((option) => (option.id === added.id ? { ...option, name: "Fourth", color: "purple" } : option)));
    await edit((list) => movedOption(type === "status", list, added.id, -1));
    await edit((list) => list.filter((option) => option.id !== "option-1"));
    if (type === "status") await edit((list) => list.map((option) => (option.id === "option-2" ? { ...option, group: "done" } : option)));
    const local = (await w.read(id)).config.options;
    expect(local.map(({ name }) => name)).toEqual(["One", "Fourth", "Three"]);
    await w.online();
    expect(await w.notSent()).toEqual([]);
    expect((await w.properties()).find((property) => property.id === id).config.options).toEqual(local);
    expect(await w.cell(row, id)).toEqual(value("option-0"));
    expect(await w.cell(other, id)).toBeNull();
  },
  60_000,
);

it("keeps in which rows options are offered through every change to them, and a new item gets its status from the server", async () => {
  const w = await world();
  const project = await w.column("relation", "Project", { databaseId: w.projects });
  const [app, web] = await Promise.all(
    ["App", "Web"].map(async (title) => ok(await w.browser.post(`/api/databases/${w.projects}/rows`, { title, values: {} })).row.id),
  );
  const when = (...isAnyOf) => ({ propertyId: project.id, isAnyOf });
  const options = [
    { id: "draft", name: "Draft", color: "gray", group: "todo", when: when(app) },
    { id: "idea", name: "Idea", color: "gray", group: "todo", when: when(web, app) },
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "live", name: "Live", color: "gray", group: "done", when: when(web) },
  ];
  const { id } = await w.column("status", "Stage", { options });
  const { model } = await w.open();
  expect((await w.read(id)).config.options).toEqual(options);
  w.offline();
  const edit = async (make) => w.change(id, { config: { options: make((await w.read(id)).config.options) } });
  await edit((list) => list.map((option) => (option.id === "draft" ? { ...option, name: "Sketch", color: "red" } : option)));
  await edit((list) => movedOption("status", list, "idea", -1));
  await edit((list) => list.map((option) => (option.id === "live" ? { ...option, group: "in_progress" } : option)));
  await edit((list) => [...list, newOption("New", list, "new", "done")]);
  await edit((list) => list.filter((option) => option.id !== "open"));
  await w.change(id, { name: "State" });
  const local = (await w.read(id)).config.options;
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const saved = (await w.properties()).find((property) => property.id === id).config.options;
  expect(saved.map(({ id, name, when }) => [id, name, when])).toEqual([
    ["idea", "Idea", when(web, app)],
    ["draft", "Sketch", when(app)],
    ["live", "Live", when(web)],
    ["new", "New", undefined],
  ]);
  await model.refresh(w.selection);
  expect((await w.read(id)).config.options).toEqual(saved);
  expect(local).toEqual(saved);

  // Offered everywhere from now on, and without a word on it: as it was.
  w.offline();
  await edit((list) => list.map(({ when: _when, ...option }) => (option.id === "live" ? { ...option, when: null } : option)));
  const last = saved.map(({ when, ...option }) => (option.id === "live" || !when ? option : { ...option, when }));
  expect((await w.read(id)).config.options).toEqual(last);
  await w.online();
  expect((await w.properties()).find((property) => property.id === id).config.options).toEqual(last);

  // On a board by project.
  const viewId = ok(await w.browser.post(w.db + "/views", { name: "Board", type: "board" })).view.id;
  ok(await w.browser.patch(`${w.db}/views/${viewId}`, { config: { groupBy: project.id } }));
  await model.refresh({ ...w.selection, viewId });
  const view = model.openView(w.selection, { viewId });
  const { info } = await view.read(0, 0);
  view.close();
  const made = await createDatabaseRow(model, w.selection, info, "me", 1, randomUUID, { group: app });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect([await w.cell(made, project.id), await w.cell(made, id)]).toEqual([[app], "idea"]);
}, 60_000);

it("switches on one entry only offline and keeps the first entry in each row that had more", async () => {
  const w = await world();
  const { id } = await w.column("person", "Assignee");
  const me = await w.browser.id();
  const alice = await (await inviteUser(w.f.instance.app, w.browser, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" })).id();
  const two = await w.row("Two people", { [id]: [me, alice] });
  await w.row("One person", { [id]: [me] });
  const { model } = await w.open();
  w.offline();
  expect(await model.readSeveralEntries(w.selection, id)).toEqual({ total: 1, rows: [{ id: two, title: "Two people", entries: 2 }] });
  await model.changeProperty(w.selection, { kind: "meaning", expected: await w.read(id), change: { single: true, keep: "first" } });
  expect((await w.read(id)).config.single).toBe(true);
  // An ordinary change after it leaves the setting alone.
  await w.change(id, { name: "Owner" });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect((await w.properties()).find((property) => property.id === id)).toMatchObject({ name: "Owner", config: { single: true } });
  expect(await w.cell(two, id)).toEqual([me]);
  await model.refresh(w.selection);
  await model.changeProperty(w.selection, { kind: "meaning", expected: await w.read(id), change: { single: false } });
  await w.online();
  expect((await w.properties()).find((property) => property.id === id).config.single).toBeUndefined();
}, 60_000);

it("keeps a task list declared through every ordinary change of its columns, and a new type ends that part only", async () => {
  const w = await world();
  const stage = await w.column("status", "Stage");
  const who = await w.column("person", "Who");
  const due = await w.column("date", "When");
  const other = await w.column("date", "Other");
  ok(await w.browser.put(w.db + "/task-columns", { status: stage.id, assignee: who.id, due: due.id }));
  const list = async () => {
    const found = taskColumns({ properties: await w.properties() });
    return found && { status: found.status.id, assignee: found.assignee?.id, due: found.due?.id };
  };
  const { model } = await w.open();
  const meanings = async () => Promise.all([stage, who, due, other].map(async ({ id }) => (await w.read(id)).config.meaning));
  const declared = [["task.status"], ["task.assignee"], ["task.due"], undefined];
  expect(await meanings()).toEqual(declared);
  w.offline();
  await w.change(stage.id, { name: "Phase", config: { ...(await w.read(stage.id)).config, options: [newOption("Waiting", [], randomUUID(), "todo")] } });
  await model.changeProperty(w.selection, { kind: "meaning", expected: await w.read(who.id), change: { single: true } });
  await w.change(who.id, { name: "Owner" });
  // Settings made without the meaning, or with one: neither changes it.
  await w.change(due.id, { config: { includeTime: true } });
  await w.change(other.id, { config: { includeTime: true, meaning: ["task.due"] } });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(await list()).toEqual({ status: stage.id, assignee: who.id, due: due.id });
  const stored = await w.properties();
  expect(stored.find(({ id }) => id === stage.id)).toMatchObject({ name: "Phase", config: { options: [{ name: "Waiting" }] } });
  expect(stored.find(({ id }) => id === who.id)).toMatchObject({ name: "Owner", config: { single: true } });
  expect(stored.find(({ id }) => id === due.id).config.includeTime).toBe(true);
  await model.refresh(w.selection);
  expect(await meanings()).toEqual(declared);

  w.offline();
  await w.change(due.id, { type: "text" });
  expect((await w.read(due.id)).config.meaning).toBeUndefined();
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(await list()).toEqual({ status: stage.id, assignee: who.id, due: undefined });
}, 60_000);

it("keeps what a tracker uses a column for, also a use that this app doesn't know, through every ordinary change of it", async () => {
  const w = await world();
  const sprint = await w.column("relation", "Sprint", { databaseId: w.projects });
  const estimate = await w.column("number", "Estimate");
  const type = await w.column("select", "Type", { options: [{ id: "bug", name: "Bug", color: "red" }] });
  const means = async (id, body) => ok(await w.browser.put(`${w.db}/properties/${id}/meaning`, body));
  await means(sprint.id, { meaning: ["tracker.sprint"], single: true });
  await means(estimate.id, { meaning: ["tracker.estimate"] });
  // As a later version of the server could have it.
  const { $client } = w.f.instance.app.db;
  $client.prepare("UPDATE database_properties SET config = json_set(config, '$.meaning', json(?)) WHERE id = ?").run('["tracker.later"]', type.id);
  const ids = [sprint.id, estimate.id, type.id];
  const uses = [["tracker.sprint"], ["tracker.estimate"], ["tracker.later"]];
  const stored = () => ids.map((id) => JSON.parse($client.prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(id)).meaning);
  const { model } = await w.open();
  const here = async () => Promise.all(ids.map(async (id) => (await w.read(id)).config.meaning));
  expect(await here()).toEqual(uses);
  w.offline();
  for (const id of ids) await w.change(id, { name: "My " + id.slice(0, 4) });
  await w.change(estimate.id, { config: { ...(await w.read(estimate.id)).config, decimals: 1 } });
  const { config } = await w.read(type.id);
  await w.change(type.id, { config: { ...config, options: [...config.options, newOption("Feature", config.options, randomUUID())] } });
  expect(await here()).toEqual(uses);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(stored()).toEqual(uses);
  await model.refresh(w.selection);
  expect(await here()).toEqual(uses);
  expect((await w.read(type.id)).config.options.map(({ name }) => name)).toEqual(["Bug", "Feature"]);
  expect((await w.read(estimate.id)).config.decimals).toBe(1);

  // Another type ends it here as on the web.
  w.offline();
  await w.change(estimate.id, { type: "text" });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(stored()).toEqual([["tracker.sprint"], undefined, ["tracker.later"]]);
}, 60_000);

it("makes a database a task list, changes and switches it off offline, whole or not at all, as the web has it", async () => {
  const w = await world();
  const [stage, phase] = [(await w.column("status", "Stage")).id, (await w.column("status", "Phase")).id];
  const [who, due] = [(await w.column("person", "Who")).id, (await w.column("date", "When")).id];
  const none = { status: null, assignee: null, due: null };
  const all = { status: stage, assignee: who, due };
  const { engine, model } = await w.open();
  const declare = (columns) => model.changeProperty(w.selection, { kind: "tasks", columns });
  const here = async () => declaredTaskColumnIds(await model.readColumns(w.selection));
  const there = async () => declaredTaskColumnIds({ properties: await w.properties() });

  w.offline();
  await declare(all);
  expect(await here()).toEqual(all);
  expect(await there()).toEqual(none);
  const deadline = randomUUID();
  await model.createProperty(w.selection, deadline, { type: "date", name: "Deadline" });
  await declare({ status: phase, assignee: who, due: deadline });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(await there()).toEqual({ status: phase, assignee: who, due: deadline });
  await model.refresh(w.selection);
  // Once the copy has it, its columns can be changed again.
  w.offline();
  await w.change(who, { name: "Owner" });
  await w.change(deadline, { name: "Due" });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect((await w.properties()).filter(({ id }) => id === who || id === deadline).map(({ name }) => name)).toEqual(["Owner", "Due"]);
  await model.refresh(w.selection);
  expect(await here()).toEqual(await there());
  w.offline();
  await declare(none);
  expect(await here()).toEqual(none);
  await w.online();
  expect(await there()).toEqual(none);

  // The web chose other columns meanwhile: nothing of this iPad's is applied until the person says so.
  await model.refresh(w.selection);
  w.offline();
  await declare(all);
  w.f.instance.setOffline(false);
  const theirs = { status: phase, assignee: null, due: deadline };
  ok(await w.browser.put(w.db + "/task-columns", theirs));
  await w.online();
  expect(await there()).toEqual(theirs);
  let [held] = await w.notSent();
  expect(held.shown).toMatchObject({
    title: "Tasks",
    label: "Use as a task list",
    message: "The task list was changed elsewhere in the meantime.",
    intent: "Status: Stage\nResponsible: Owner\nDue date: When",
    current: "As it is now:\nStatus: Phase\nResponsible: No column\nDue date: Due",
    canRetry: true,
  });
  // Changed once more before the person answers: they are asked again.
  ok(await w.browser.put(w.db + "/task-columns", none));
  const again = await model.replacePropertyFailure(held.record).catch((error) => error);
  expect(again).toMatchObject({ label: "mobileTaskList.changedAgain", record: { values: { taskColumns: { current: none } } } });
  expect(await there()).toEqual(none);
  [held] = await w.notSent();
  await model.replacePropertyFailure(held.record);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await w.notSent()).toEqual([]);
  expect(await there()).toEqual(all);

  // One of the columns is gone: none of the three is changed.
  await model.refresh(w.selection);
  w.offline();
  await declare({ status: phase, assignee: who, due: deadline });
  w.f.instance.setOffline(false);
  ok(await w.browser.delete(`${w.db}/properties/${deadline}`));
  await w.online();
  expect(await there()).toEqual(all);
  [held] = await w.notSent();
  expect(held.shown).toMatchObject({ message: t("mobileTaskList.columnGone"), intent: "Status: Phase\nResponsible: Owner\nDue date: Due", canRetry: false });
  await engine.discardNotSent(held.record.command.id);
  await model.refresh(w.selection);
  expect(await here()).toEqual(all);
}, 120_000);

const mine = {
  rename: () => ({ name: "Mine" }),
  options: ({ config }) => ({ config: { ...config, options: config.options.map((option, i) => (i === 1 ? { ...option, name: "Mine" } : option)) } }),
};
it.each(["rename", "options", "delete"])(
  "never overwrites what somebody else did to a column of the task list: %s",
  async (kind) => {
    const w = await world();
    const stage = (await w.column("status", "Stage")).id;
    const { model } = await w.open();
    const change = async () => (kind === "delete" ? w.remove(stage) : w.change(stage, mine[kind](await w.read(stage))));
    const there = async () => (await w.properties()).find(({ id }) => id === stage);
    const kept = async () => (kind === "options" ? (await there())?.config.options[0].name : (await there())?.name);

    w.offline();
    await model.changeProperty(w.selection, { kind: "tasks", columns: { status: stage, assignee: null, due: null } });
    // The list says nothing of how the column looked, so the next change of it waits until this iPad has the column anew.
    await expect(change()).rejects.toMatchObject({ reason: "waiting", label: "mobileProperty.waiting" });
    w.f.instance.setOffline(false);
    const { options } = (await there()).config;
    const theirs = kind === "options" ? { config: { options: options.map((option, i) => (i ? option : { ...option, name: "Theirs" })) } } : { name: "Theirs" };
    ok(await w.browser.patch(`${w.db}/properties/${stage}`, theirs));
    await w.online();
    expect(await w.notSent()).toEqual([]);
    expect(taskColumns({ properties: await w.properties() })?.status.id).toBe(stage);
    expect(await kept()).toBe("Theirs");

    // Now the person sees it, and what they change is changed.
    await model.refresh(w.selection);
    expect(kind === "options" ? (await w.read(stage)).config.options[0].name : (await w.read(stage)).name).toBe("Theirs");
    await change();
    await w.online();
    expect(await w.notSent()).toEqual([]);
    expect(await there()).toEqual(kind === "delete" ? undefined : expect.objectContaining({ id: stage }));
    if (kind === "rename") expect(await kept()).toBe("Mine");
    if (kind === "options") expect((await there()).config.options.slice(0, 2).map(({ name }) => name)).toEqual(["Theirs", "Mine"]);
  },
  60_000,
);

it("holds a rename from before the task list as a conflict, with no second one that overwrites", async () => {
  const w = await world();
  const stage = (await w.column("status", "Stage")).id;
  const { model } = await w.open();
  w.offline();
  await w.change(stage, { name: "Mine" });
  await model.changeProperty(w.selection, { kind: "tasks", columns: { status: stage, assignee: null, due: null } });
  await expect(w.change(stage, { name: "Mine, better" })).rejects.toMatchObject({ reason: "waiting" });
  w.f.instance.setOffline(false);
  ok(await w.browser.patch(`${w.db}/properties/${stage}`, { name: "Theirs" }));
  await w.online();
  expect((await w.properties()).find(({ id }) => id === stage).name).toBe("Theirs");
  expect((await w.notSent()).map(({ record }) => [record.command.type, record.command.payload.name])).toEqual([["property.update", "Mine"]]);
  // The list doesn't wait for the rename: it is there.
  expect(taskColumns({ properties: await w.properties() })?.status.id).toBe(stage);
}, 60_000);

it("lets nobody declare a task list who may not change the whole database, or while it is locked", async () => {
  const w = await world();
  const stage = (await w.column("status", "Stage")).id;
  const tasks = { kind: "tasks", columns: { status: stage, assignee: null, due: null } };
  const { model } = await w.open();
  const refused = async (model) => {
    expect(await model.readColumns(w.selection)).toBeUndefined();
    await expect(model.changeProperty(w.selection, tasks)).rejects.toMatchObject({ reason: "unavailable" });
  };
  // Locked after it was declared offline: it waits in "Changes not sent", and nothing is declared.
  w.offline();
  await model.changeProperty(w.selection, tasks);
  w.f.instance.setOffline(false);
  ok(await w.browser.patch("/api/pages/" + w.tasks, { locked: true }));
  await w.online();
  expect((await w.notSent()).map(({ shown }) => shown)).toMatchObject([{ label: "Use as a task list", message: t("error.pageLocked"), canRetry: false }]);
  await model.refresh(w.selection);
  await refused(model);
  ok(await w.browser.patch("/api/pages/" + w.tasks, { locked: false }));

  const person = await inviteUser(w.f.instance.app, w.browser, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" });
  ok(await w.browser.put(`/api/pages/${w.tasks}/shares`, { userId: await person.id(), role: "viewer" }));
  const theirs = await w.f.secondDevice(person.cookie);
  expect(await theirs.engine.sync()).toEqual({ phase: "idle" });
  await follow(theirs.model, w.selection);
  await refused(theirs.model);
  expect(taskColumns({ properties: await w.properties() })).toBeUndefined();
}, 60_000);

it("names the templates and trashed rows it doesn't have when the server refuses one entry only, and keeps the first on request", async () => {
  const w = await world();
  const { id } = await w.column("person", "Assignee");
  const me = await w.browser.id();
  const alice = await (await inviteUser(w.f.instance.app, w.browser, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" })).id();
  const template = ok(await w.browser.post(w.db + "/templates", {})).template.id;
  ok(await w.browser.patch(`${w.db}/rows/${template}`, { values: { [id]: [me, alice] } }));
  const trashed = await w.row("Gone", { [id]: [alice, me] });
  ok(await w.browser.delete("/api/pages/" + trashed));
  const { engine, model } = await w.open();
  expect(await model.readSeveralEntries(w.selection, id)).toBeUndefined();
  await model.changeProperty(w.selection, { kind: "meaning", expected: await w.read(id), change: { single: true } });
  await w.online();
  const [{ record, shown }] = await w.notSent();
  expect(shown).toMatchObject({ label: "One entry only: Assignee", canRetry: true });
  expect(shown.intent.split("\n").sort()).toEqual(["Gone (Trash): 2", "Untitled (Template): 2"]);
  await model.replacePropertyFailure(record);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await w.notSent()).toEqual([]);
  expect((await w.properties()).find((property) => property.id === id).config.single).toBe(true);
  expect(await w.cell(template, id)).toEqual([me]);
}, 60_000);

it("refuses each kind of change when somebody else changed the column meanwhile, and applies it again on request", async () => {
  const w = await world();
  const options = [
    { id: "a", name: "A", color: "gray" },
    { id: "b", name: "B", color: "gray" },
  ];
  const renamed = (await w.column("text", "Renamed")).id;
  const optioned = (await w.column("select", "Optioned", { options })).id;
  const retyped = (await w.column("text", "Retyped")).id;
  const deleted = (await w.column("text", "Deleted")).id;
  const single = (await w.column("person", "Single")).id;
  const row = await w.row("Row", { [retyped]: "12", [deleted]: "old" });
  const { engine, model } = await w.open();
  w.offline();
  await w.change(renamed, { name: "From the iPad" });
  await w.change(optioned, { config: { options: [{ ...options[0], name: "A2" }, options[1]] } });
  await w.change(retyped, { type: "number" });
  await w.remove(deleted);
  await model.changeProperty(w.selection, { kind: "meaning", expected: await w.read(single), change: { single: true } });
  w.f.instance.setOffline(false);
  // The browser gets there first: names, an option, and the values the type change and the deletion would touch.
  const patch = async (id, body) => ok(await w.browser.patch(`${w.db}/properties/${id}`, body));
  await patch(renamed, { name: "From the browser" });
  await patch(optioned, { config: { options: [...options, { id: "c", name: "C", color: "blue" }] } });
  await patch(single, { name: "Reviewer" });
  ok(await w.browser.patch(`${w.db}/rows/${row}`, { values: { [retyped]: "13", [deleted]: "new" } }));
  await w.online();
  const before = await w.properties();
  expect(before.map(({ name }) => name)).toEqual(expect.arrayContaining(["From the browser", "Retyped", "Deleted", "Reviewer"]));
  expect(before.find(({ id }) => id === retyped).type).toBe("text");
  const failures = await w.notSent();
  expect(failures.map(({ record: { command, reason } }) => [command.payload.id, reason]).sort()).toEqual(
    [renamed, optioned, retyped, deleted, single].map((id) => [id, "conflicted"]).sort(),
  );
  for (const { record, shown } of failures) {
    const cells = [retyped, deleted].includes(record.command.payload.id);
    expect(shown).toMatchObject({
      title: "Tasks",
      message: t(cells ? "mobileProperty.cellsChanged" : "mobileProperty.conflict"),
      canRetry: true,
      copyLabel: "common.copy",
    });
    await model.replacePropertyFailure(record);
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await w.notSent()).toEqual([]);
  const after = await w.properties();
  const of = (id) => after.find((property) => property.id === id);
  expect(of(renamed).name).toBe("From the iPad");
  // The option added in the browser is still there.
  expect(of(optioned).config.options.map(({ name }) => name)).toEqual(["A2", "B", "C"]);
  expect(of(retyped).type).toBe("number");
  expect(of(deleted)).toBeUndefined();
  expect(of(single)).toMatchObject({ name: "Reviewer", config: { single: true } });
  expect(await w.cell(row, retyped)).toBe(13);
}, 120_000);

it("sends the options of a column the iPad made and filled in one go, and the order together with a new column", async () => {
  const w = await world();
  const { model } = await w.open();
  w.offline();
  const [stage, note] = [randomUUID(), randomUUID()];
  await model.createProperty(w.selection, stage, { type: "select", name: "Stage", config: {} });
  await model.createProperty(w.selection, note, { type: "text", name: "Note", config: {} });
  await w.change(stage, { config: { options: [newOption("First", [], randomUUID())] } });
  const old = (await w.properties()).map(({ id }) => id);
  await model.changeProperty(w.selection, { kind: "move", order: [note, stage, ...old] });
  await w.remove(note);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const saved = await w.properties();
  expect(saved.map(({ id }) => id)).toEqual([stage, ...old]);
  expect(saved[0].config.options.map(({ name }) => name)).toEqual(["First"]);
}, 60_000);

it.each(["select to multi_select", "status to select", "select to text"])(
  "keeps the options edited offline when the type is changed right after them: %s",
  async (change) => {
    const [from, to] = change.split(" to ");
    const w = await world();
    const options = ["A", "B"].map((name) => ({ id: name.toLowerCase(), name, color: "gray", ...(from === "status" && { group: "todo" }) }));
    const { id } = await w.column(from, "Kind", { options });
    const [first, second] = [await w.row("First", { [id]: "a" }), await w.row("Second", { [id]: "b" })];
    const { model } = await w.open();
    w.offline();
    const edit = async (make) => w.change(id, { config: { options: make((await w.read(id)).config.options) } });
    await edit((list) => list.map((option) => (option.id === "a" ? { ...option, name: "Alpha", color: "red" } : option)));
    await edit((list) => list.filter((option) => option.id !== "b"));
    await edit((list) => [...list, newOption("New", list, randomUUID(), from === "status" ? "todo" : undefined)]);
    await w.change(id, { type: to });
    // The views keep the old type until the server has converted the cells, with the options as edited.
    const view = model.openView(w.selection);
    const shown = (await view.read(0, 0)).info.schema.properties.find((property) => property.id === id);
    view.close();
    expect(shown).toMatchObject({ type: from, pending: true });
    expect(shown.config.options.map(({ name }) => name)).toEqual(["Alpha", "New"]);
    await w.online();
    expect(await w.notSent()).toEqual([]);
    const saved = (await w.properties()).find((property) => property.id === id);
    expect(saved.type).toBe(to);
    if (to === "text") expect(saved.config).toEqual({});
    else
      expect(saved.config.options.map(({ name, color }) => [name, color])).toEqual([
        ["Alpha", "red"],
        ["New", expect.any(String)],
      ]);
    expect(await w.cell(first, id)).toEqual({ multi_select: ["a"], select: "a", text: "Alpha" }[to]);
    expect(await w.cell(second, id)).toBeNull();
    await model.refresh(w.selection);
    expect(await w.read(id)).toEqual(saved);
  },
  60_000,
);

it("leaves no settings of the old type behind when they and the type change offline", async () => {
  const w = await world();
  const { id } = await w.column("number", "Cost", { decimals: 1 });
  const row = await w.row("Row", { [id]: 2.5 });
  await w.open();
  w.offline();
  await w.change(id, { config: { decimals: 3 } });
  await w.change(id, { type: "text" });
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const { type, config } = (await w.properties()).find((property) => property.id === id);
  expect({ type, config }).toEqual({ type: "text", config: {} });
  expect(await w.cell(row, id)).toBe("2.5");
}, 60_000);

it("keeps the numbers per project when it changes the columns they need offline, and the keys once the project's column is gone", async () => {
  const w = await world();
  const project = await w.column("relation", "Project", { databaseId: w.projects });
  const number = await w.column("unique_id", "Number", { prefix: "TASK" });
  const key = ok(await w.browser.post(`/api/databases/${w.projects}/properties`, { type: "text", name: "Key" })).property;
  const web = ok(await w.browser.post(`/api/databases/${w.projects}/rows`, { title: "Website", values: { [key.id]: "WEB" } })).row.id;
  const numberBy = { relationPropertyId: project.id, keyPropertyId: key.id };
  ok(await w.browser.put(`${w.db}/properties/${number.id}/meaning`, { numberBy }));
  const row = await w.row("Header", { [project.id]: [web] });
  const keys = async (id) => ok(await w.browser.get(`${w.db}/rows/${id}`)).row.keys;
  expect(await keys(row)).toEqual({ [number.id]: "WEB-1" });
  const { model } = await w.open();
  w.offline();
  await w.change(number.id, { name: "ID" });
  await w.change(project.id, { name: "Belongs to" });
  expect((await w.read(number.id)).config.numberBy).toEqual(numberBy);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  const saved = async (id) => (await w.properties()).find((property) => property.id === id);
  expect(await saved(number.id)).toMatchObject({ name: "ID", config: { numberBy } });
  expect(await saved(project.id)).toMatchObject({ name: "Belongs to", config: { single: true } });
  const second = await w.row("Footer", { [project.id]: [web] });
  expect(await keys(second)).toEqual({ [number.id]: "WEB-2" });
  await model.refresh(w.selection);
  w.offline();
  await w.remove(project.id);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect(await saved(project.id)).toBeUndefined();
  expect([await keys(row), await keys(second)]).toEqual([{ [number.id]: "WEB-1" }, { [number.id]: "WEB-2" }]);
  expect(await keys(await w.row("Later"))).toBeUndefined();
}, 60_000);

it("adds rows offline in views that use a column whose new type waits to be sent", async () => {
  const w = await world();
  const options = ["Now", "Later"].map((name) => ({ id: name.toLowerCase(), name, color: "gray" }));
  const { id } = await w.column("select", "When", { options });
  const { id: note } = await w.column("text", "Note");
  const add = async (type, config) => {
    const { view } = ok(await w.browser.post(w.db + "/views", { type, name: type }));
    ok(await w.browser.patch(`${w.db}/views/${view.id}`, { config }));
    return view.id;
  };
  const filters = [
    { propertyId: id, operator: "is", value: "now" },
    { propertyId: note, operator: "is", value: "Kept" },
  ];
  const views = [await add("board", { groupBy: id }), await add("table", { filters })];
  await w.row("Row", { [id]: "now" });
  const { model } = await w.open();
  w.offline();
  await w.change(id, { type: "text" });
  const made = [];
  for (const [index, viewId] of views.entries()) {
    const view = model.openView(w.selection, { viewId });
    const { info } = await view.read(0, 0);
    view.close();
    expect(info).toMatchObject({ ordering: "local", view: { id: viewId, config: index ? { filters } : { groupBy: id } } });
    made.push(await createDatabaseRow(model, w.selection, info, "me", 1, randomUUID, index ? {} : { group: "now" }));
  }
  expect(made.every(Boolean)).toBe(true);
  await w.online();
  expect(await w.notSent()).toEqual([]);
  expect((await w.properties()).find((property) => property.id === id).type).toBe("text");
  for (const row of made) expect(await w.cell(row, id)).toBeNull();
  expect(await w.cell(made[1], note)).toBe("Kept");
}, 60_000);
