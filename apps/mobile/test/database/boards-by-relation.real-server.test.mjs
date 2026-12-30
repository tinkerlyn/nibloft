// Boards with sprints, projects and parents as columns, and the order by hand, on the iPad against the real server: what a
// drag sends, with a connection and without one, and that the iPad shows the same board as the browser.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { changesOfDatabase } from "../../../server/src/row-change-log.ts";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { boardCellKey, boardGroupProperty, boardSubGroupProperty, cardMoveWrites } from "../../src/database/model/board";
import { placeInGap } from "../../src/database/ordering";
import { commitRowMove } from "../../src/database/writes";
import { applyView, groupedBy, groupRows, moveGroup, placeAfterStep, relatedGroupsOf } from "../../src/reuse/database";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  usePartialDatabases(false);
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** The group without a value, whose name is in the language of each account. */
const none = "none";
const nameOf = ({ key, label }) => (key === "" ? none : label);

async function setup({ config = {}, partial = false } = {}) {
  const f = await fixture(cleanup);
  const admin = f.browser;
  const space = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title })).database;
  const add = async (db, title, values = {}) => ok(await admin.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const column = async (db, name, type, more = {}, twoWay = false) =>
    ok(await admin.post(`/api/databases/${db}/properties`, { name, type, config: more, twoWay })).property;
  const sprints = (await database("Sprints")).id;
  const projects = (await database("Projects")).id;
  const { id: tasks, views } = await database("Tasks");
  const view = views[0].id;
  const state = await column(sprints, "State", "select", { options: ["Open", "Closed"].map((name) => ({ id: name.toLowerCase(), name })) });
  // Its columns are headed by a key too, which a cell of a relation doesn't show.
  await column(sprints, "ID", "unique_id", { prefix: "SPR" });
  const sprint = await column(tasks, "Sprint", "relation", { databaseId: sprints });
  const project = await column(tasks, "Project", "relation", { databaseId: projects }, true);
  const points = await column(tasks, "Points", "number");
  const ids = {};
  for (const [title, open] of [
    ["Sprint 1", "closed"],
    ["Sprint 2", "open"],
    ["Sprint 3", "open"],
  ])
    ids[title] = await add(sprints, title, { [state.id]: open });
  for (const title of ["Web", "App"]) ids[title] = await add(projects, title);
  for (const [title, sprintOf, projectOf, size] of [
    ["A", "Sprint 1", "Web", 3],
    ["B", "Sprint 2", "Web", 1],
    ["C", "Sprint 2", "Web", 2],
    ["D", "Sprint 2", null, 5],
    ["E", null, null, 4],
  ])
    ids[title] = await add(tasks, title, { [sprint.id]: sprintOf ? [ids[sprintOf]] : [], [project.id]: projectOf ? [ids[projectOf]] : [], [points.id]: size });
  const save = async (patch, client = admin) => ok(await client.patch(`/api/databases/${tasks}/views/${view}`, patch));
  await save({ type: "board", config: { groupBy: sprint.id, relatedGroups: "all", ...config } });
  if (partial) usePartialDatabases();
  const root = makeTestTempDir("nibloft-boards-");
  cleanup.push(() => removeTestTempDir(root));
  const selection = { databaseId: tasks };

  /** The board as the browser shows it: its data and its groups asked for as there, and split with the same functions. */
  async function web(client = admin) {
    const data = ok(await client.get(`/api/databases/${tasks}`)).database;
    const shown = data.views.find(({ id }) => id === view);
    const rows = applyView(data, shown.config);
    const split = async (axis, prop, among) => {
      if (!prop) return [];
      const chosen = relatedGroupsOf(shown, axis);
      if (prop.type === "relation" && prop.config.databaseId === tasks) {
        // Its own rows: the browser has them already.
        const own = typeof chosen === "object" ? applyView(data, chosen) : data.rows;
        const related = { rows: own, empty: chosen !== "used", only: typeof chosen === "object" };
        return groupRows(prop, among, data, shown.config[axis === "groupBy" ? "groupOrder" : "subGroupOrder"], related);
      }
      const answer =
        prop.type === "relation" && (await client.get(`/api/databases/${tasks}/groups?${new URLSearchParams({ property: prop.id, viewId: view })}`));
      const page = answer && answer.statusCode === 200 ? answer.json() : undefined;
      const related = page && { rows: page.rows, later: page.later, empty: chosen !== "used", only: typeof chosen === "object" };
      return groupRows(prop, among, data, shown.config[axis === "groupBy" ? "groupOrder" : "subGroupOrder"], related);
    };
    const columnProp = boardGroupProperty(data.properties, shown.config);
    const laneProp = boardSubGroupProperty(data.properties, shown.config);
    const names = (groups) => Object.fromEntries(groups.map((group) => [nameOf(group), group.rows.map(({ title }) => title).join("")]));
    const lanes = {};
    for (const lane of await split("subGroupBy", laneProp, rows)) lanes[nameOf(lane)] = names(await split("groupBy", columnProp, lane.rows));
    return { columns: names(await split("groupBy", columnProp, rows)), ...(laneProp && { lanes }) };
  }

  async function ipad(client, name) {
    const connection = await f.connect(client.cookie);
    const open = async () => {
      const account = await f.open(connection, join(root, name));
      const { model, engine, replica } = account;
      const read = async (group) => {
        const handle = model.openView(selection, { viewId: view });
        try {
          return await handle.read(0, 200, group);
        } finally {
          handle.close();
        }
      };
      const titles = async (group) => (await read(group)).rows.map(({ row }) => row.title);
      /** The board as this iPad shows it. */
      const board = async () => {
        const { info } = await read();
        const names = async (key) =>
          Object.fromEntries(await Promise.all(info.groups.map(async (group) => [nameOf(group), (await titles(key(group.key))).join("")])));
        const lanes = {};
        for (const lane of info.subGroups) lanes[nameOf(lane)] = await names((group) => boardCellKey(lane.key, group));
        return { columns: await names((group) => group), ...(info.subGroups.length && { lanes }) };
      };
      /** Lets go of a card in the gap `index` of a column (and a row of columns), with what the board's drag does. */
      const drop = async (title, to, index, lane) => {
        const { info } = await read();
        const props = info.schema.properties;
        const [columnProp, laneProp] = [boardGroupProperty(props, info.view.config), boardSubGroupProperty(props, info.view.config)];
        const keyOf = (groups, label) => (label === undefined ? "" : groups.find((group) => nameOf(group) === label).key);
        const { row } = (await read()).rows.find(({ row }) => row.title === title);
        const groupOf = (prop) => [row.values[prop.id] ?? ""].flat()[0] ?? "";
        const from = groupOf(columnProp);
        const column = keyOf(info.groups, to);
        const lanes = laneProp && { prop: laneProp, from: groupOf(laneProp), to: keyOf(info.subGroups, lane) };
        const cell = lanes ? boardCellKey(lanes.to, column) : column;
        const cards = (await read(cell)).rows.map((card) => card.row.id);
        const writes = cardMoveWrites(row, { prop: columnProp, from, to: column }, lanes);
        const gap = index === undefined ? undefined : placeInGap({ rows: (at) => cards[at], index }, cards.indexOf(row.id), writes.length > 0);
        await commitRowMove(model, selection, info, true, { rowId: row.id, writes, place: gap?.place });
      };
      return {
        ...account,
        read,
        titles,
        board,
        drop,
        /** The menu's and VoiceOver's step. */
        step: async (title, step, group) => {
          const { info, rows } = await read();
          const handle = model.openView(selection, { viewId: view });
          const to = await handle.stepOf(rows.find(({ row }) => row.title === title).row.id, step, group);
          handle.close();
          await commitRowMove(model, selection, info, true, { rowId: rows.find(({ row }) => row.title === title).row.id, place: to.place });
        },
        /** Settings that are undefined aren't sent, as the view's sheet doesn't either: `unsetConfig` takes one away. */
        change: (settings, unsetConfig) => {
          const config = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
          return model.changeView(selection, { kind: "update", id: view, patch: { config, ...(unsetConfig && { unsetConfig }) } });
        },
        sync: async () => {
          // As often as something still waits: a server also refuses to be asked too often.
          for (let i = 0; i < 4; i++) {
            await engine.sync();
            if (!(await replica.read("SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent')")).length) break;
          }
          await model.refresh(selection);
          await model.relatedGroups.refresh(selection, view);
        },
      };
    };
    const account = await open();
    expect(await account.engine.sync()).toEqual({ phase: "idle" });
    await follow(account.model, selection);
    await account.model.relatedGroups.refresh(selection, view);
    return { ...account, open };
  }
  const offline = (on = true) =>
    f.intercept(
      on
        ? () => {
            throw new ConnectionError("offline");
          }
        : undefined,
    );
  /** With the connection back, and without the wait after a failed sync. */
  const online = async (...devices) => {
    offline(false);
    for (const device of devices) {
      await device.engine.signedIn();
      await device.sync();
    }
  };
  const { app } = f.instance;
  const changes = async () => changesOfDatabase(app.db, await admin.id(), tasks, { since: 0 });
  const stored = async () => ok(await admin.get(`/api/databases/${tasks}`)).database.views.find(({ id }) => id === view).config;
  return {
    f,
    app,
    admin,
    space,
    tasks,
    sprints,
    projects,
    sprint,
    project,
    points,
    state,
    view,
    ids,
    add,
    column,
    save,
    web,
    ipad,
    offline,
    online,
    changes,
    stored,
    selection,
  };
}
const isEmpty = async (device) => expect((await device.engine.readNotSent()).map(({ reason, command }) => [reason, command.payload])).toEqual([]);

it("drags a card into an empty sprint and between two others, each as one operation, with and without a connection", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const start = { "Sprint 1": "A", "Sprint 2": "BCD", "Sprint 3": "", [none]: "E" };
  expect((await device.board()).columns).toEqual(start);
  expect(await device.board()).toEqual(await s.web());

  let before = await s.changes();
  await device.drop("A", "Sprint 3", 0);
  const named = (await device.read()).related[s.ids["Sprint 3"]];
  expect(named).toMatchObject({ title: "Sprint 3" });
  await device.drop("E", "Sprint 2", 1);
  const moved = { "Sprint 1": "", "Sprint 2": "BECD", "Sprint 3": "A", [none]: "" };
  // Shown at once, before it is sent.
  expect((await device.board()).columns).toEqual(moved);
  await device.sync();
  await isEmpty(device);
  // The sprint is called the same before and after the server says so.
  expect((await device.read()).related[s.ids["Sprint 3"]]).toEqual(named);
  expect((await s.web()).columns).toEqual(moved);
  expect(await device.board()).toEqual(await s.web());
  let made = (await s.changes()).slice(before.length);
  expect(made.map(({ rowId, cells }) => [rowId, Object.keys(cells ?? {})])).toEqual([
    [s.ids.A, [s.sprint.id]],
    [s.ids.E, [s.sprint.id]],
  ]);
  const sent = () => s.f.calls.flatMap(({ request }) => request.commands).filter(({ type }) => type === "row.setCells");
  expect(sent().map(({ payload }) => [payload.id, Object.keys(payload.values).length, payload.after ?? payload.before ?? null])).toEqual([
    [s.ids.A, 1, null],
    [s.ids.E, 1, s.ids.B],
  ]);

  // The same without a connection: shown, kept, and sent in order later.
  before = await s.changes();
  s.offline();
  await device.drop("C", "Sprint 1", 0);
  await device.drop("A", "Sprint 2", 1);
  await device.drop("D", "Sprint 2", 0);
  const later = { "Sprint 1": "C", "Sprint 2": "DBAE", "Sprint 3": "", [none]: "" };
  expect((await device.board()).columns).toEqual(later);
  await device.engine.sync().catch(() => undefined);
  expect((await s.web()).columns).toEqual(moved);
  await s.online(device);
  await isEmpty(device);
  expect((await s.web()).columns).toEqual(later);
  expect(await device.board()).toEqual(await s.web());
  made = (await s.changes()).slice(before.length);
  // D stays in its sprint: only its place changed, which is no change of a cell.
  expect(made.filter(({ cells }) => cells && Object.keys(cells).length).map(({ rowId }) => rowId)).toEqual([s.ids.C, s.ids.A]);
});

it("changes the column, the row of columns and the place with one command", async () => {
  const s = await setup();
  await s.save({ config: { groupBy: s.sprint.id, relatedGroups: "all", subGroupBy: s.project.id, relatedSubGroups: "all" } });
  const device = await s.ipad(s.admin, "ipad");
  expect(await device.board()).toEqual(await s.web());
  expect((await device.board()).lanes.App).toEqual({ "Sprint 1": "", "Sprint 2": "", "Sprint 3": "", [none]: "" });
  const before = await s.changes();
  s.offline();
  // From a row and a column to an empty one of each, then between two cards in another row.
  await device.drop("E", "Sprint 3", 0, "App");
  await device.drop("A", "Sprint 2", 1, "Web");
  await device.drop("D", "Sprint 2", 1, "Web");
  await s.online(device);
  await isEmpty(device);
  const board = await device.board();
  expect([board.lanes.App["Sprint 3"], board.lanes.Web["Sprint 2"]]).toEqual(["E", "BDAC"]);
  expect(board).toEqual(await s.web());
  const made = (await s.changes()).slice(before.length).filter(({ cells }) => cells && Object.keys(cells).length);
  expect(made.map(({ rowId, cells }) => [rowId, Object.keys(cells).sort()])).toEqual([
    [s.ids.E, [s.sprint.id, s.project.id].sort()],
    [s.ids.A, [s.sprint.id]],
    [s.ids.D, [s.project.id]],
  ]);
});

it("keeps the new column when the card beside it went to the trash meanwhile, and sends what follows", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  await device.drop("E", "Sprint 2", 1); // After B, which goes.
  await device.drop("A", "Sprint 2", 2); // After E.
  await device.drop("E", "Sprint 3", 0); // The same card again: its second edit follows from the first.
  await device.step("D", "top", s.ids["Sprint 2"]); // Before B: a place and nothing else.
  ok(await s.admin.delete(`/api/pages/${s.ids.B}`));
  await s.online(device);
  await isEmpty(device);
  // The server said no to the two edits that name B, and to the one that waited for the first. The changes of the column
  // went out again without the place; the edit that was only a place is forgotten.
  const answers = s.f.calls.map(({ response }) => response.outcomes.map(({ outcome, reason }) => reason ?? outcome));
  expect(answers).toEqual([
    ["unknown_place", "applied", "dependency_failed", "unknown_place"],
    ["applied", "applied"],
  ]);
  const { columns } = await device.board();
  expect(columns).toEqual((await s.web()).columns);
  expect(columns["Sprint 3"]).toBe("E");
  expect([...columns["Sprint 2"]].sort()).toEqual(["A", "C", "D"]);
  expect(await device.replica.read("SELECT id FROM sync_outbox WHERE state <> 'applied'")).toEqual([]);
});

const linksOf = (s, title) => async () => ok(await s.admin.get(`/api/databases/${s.tasks}/rows/${s.ids[title]}`)).row.values[s.sprint.id] ?? [];

it("takes one link away and adds one, so that a sprint in the trash and what others link meanwhile stay", async () => {
  const s = await setup();
  s.ids["Sprint 4"] = await s.add(s.sprints, "Sprint 4");
  const links = linksOf(s, "A");
  const write = async (value) => ok(await s.admin.patch(`/api/databases/${s.tasks}/rows/${s.ids.A}`, { values: { [s.sprint.id]: value } }));
  await write([s.ids["Sprint 1"], s.ids["Sprint 3"]]);
  ok(await s.admin.delete(`/api/pages/${s.ids["Sprint 3"]}`));
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  await device.drop("A", "Sprint 2", 1);
  await write({ add: [s.ids["Sprint 4"]] });
  // One more in the cell itself, over the drag that still waits: it takes nothing back that the browser linked.
  await device.model.setCells(s.selection, s.ids.A, { [s.sprint.id]: [s.ids["Sprint 2"], s.ids["Sprint 1"]] }, { checkAdvancedChoices: true });
  await s.online(device);
  await isEmpty(device);
  const [drag, cell] = s.f.calls.flatMap(({ request }) => request.commands);
  expect([drag.payload.values, drag.base, drag.payload.after]).toEqual([
    { [s.sprint.id]: { add: [s.ids["Sprint 2"]], remove: [s.ids["Sprint 1"]] } },
    {},
    s.ids.B,
  ]);
  expect([cell.payload.values, cell.base]).toEqual([{ [s.sprint.id]: { add: [s.ids["Sprint 1"]], remove: [] } }, {}]);
  expect(await links()).toEqual(["Sprint 4", "Sprint 2", "Sprint 1"].map((title) => s.ids[title]));
  expect(await device.board()).toEqual(await s.web());
  ok(await s.admin.post(`/api/pages/${s.ids["Sprint 3"]}/restore`));
  expect((await links()).toSorted()).toEqual(["Sprint 1", "Sprint 2", "Sprint 3", "Sprint 4"].map((title) => s.ids[title]).toSorted());
});

it("shows a conflict in a cell like any other, leaves the links and the place alone, and sends them with it later", async () => {
  const s = await setup();
  const options = ["Todo", "Doing", "Done"].map((name) => ({ id: name.toLowerCase(), name }));
  const status = await s.column(s.tasks, "Status", "select", { options });
  const set = async (value) => ok(await s.admin.patch(`/api/databases/${s.tasks}/rows/${s.ids.E}`, { values: { [status.id]: value } }));
  await set("todo");
  await s.save({ config: { groupBy: status.id, subGroupBy: s.sprint.id, relatedSubGroups: "all" } });
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  await device.drop("E", "Doing", 0, "Sprint 3");
  expect((await device.board()).lanes["Sprint 3"].Doing).toBe("E");
  await set("done");
  const before = await s.web();
  await s.online(device);
  // Kept to be looked at, as any other cell: the browser's status stands, and nothing of the drag is made.
  const [held, ...more] = await device.engine.readNotSent();
  expect([held.reason, more]).toEqual(["conflicted", []]);
  expect(held.values["p:" + status.id]).toMatchObject({ intent: "doing", current: "done" });
  expect(await s.web()).toEqual(before);
  expect(await device.board()).toEqual(before);
  // What somebody links meanwhile is no reason to ask again, and stays.
  ok(await s.admin.patch(`/api/databases/${s.tasks}/rows/${s.ids.E}`, { values: { [s.sprint.id]: { add: [s.ids["Sprint 1"]] } } }));
  await device.engine.resubmitNotSent(held.command.id, { overwrite: true });
  await device.sync();
  await isEmpty(device);
  expect((await linksOf(s, "E")()).toSorted()).toEqual([s.ids["Sprint 1"], s.ids["Sprint 3"]].toSorted());
  expect((await s.web()).lanes["Sprint 3"].Doing).toBe("E");
  expect(await device.board()).toEqual(await s.web());
});

it("puts the new sprint in place of the other in a column that takes one, and asks when somebody else chose too", async () => {
  const s = await setup();
  ok(await s.admin.put(`/api/databases/${s.tasks}/properties/${s.sprint.id}/meaning`, { single: true }));
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  // Out of its sprint, and into another right after.
  await device.drop("A", undefined, 0);
  await device.drop("A", "Sprint 3", 0);
  await s.online(device);
  await isEmpty(device);
  expect(await linksOf(s, "A")()).toEqual([s.ids["Sprint 3"]]);
  s.offline();
  await device.drop("E", "Sprint 2", 1);
  ok(await s.admin.patch(`/api/databases/${s.tasks}/rows/${s.ids.E}`, { values: { [s.sprint.id]: [s.ids["Sprint 1"]] } }));
  const { columns } = await s.web();
  await s.online(device);
  const [held, ...more] = await device.engine.readNotSent();
  expect([held.reason, more]).toEqual(["conflicted", []]);
  expect(held.values["p:" + s.sprint.id]).toMatchObject({ intent: [s.ids["Sprint 2"]], current: [s.ids["Sprint 1"]] });
  expect((await s.web()).columns).toEqual(columns);
  expect((await device.board()).columns).toEqual(columns);
});

it("drags a card that was made without a connection, beside another one made there too", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  for (const title of ["New", "Newer"]) {
    s.ids[title] = randomUUID();
    await device.model.createRow(s.selection, { id: s.ids[title], title, values: { [s.sprint.id]: [s.ids["Sprint 1"]] }, pageType: "document" });
  }
  await device.drop("New", "Sprint 2", 1);
  await device.drop("Newer", "Sprint 2", 2);
  await device.drop("New", "Sprint 3", 0);
  const shown = { "Sprint 1": "A", "Sprint 2": "BNewerCD", "Sprint 3": "New", [none]: "E" };
  expect((await device.board()).columns).toEqual(shown);
  await s.online(device);
  await isEmpty(device);
  expect((await s.web()).columns).toEqual(shown);
  expect(await device.board()).toEqual(await s.web());
});

it("ends with one order when two iPads and a browser rank the same column", async () => {
  const s = await setup();
  for (const title of ["F", "G", "H"]) s.ids[title] = await s.add(s.tasks, title, { [s.sprint.id]: [s.ids["Sprint 2"]] });
  const [one, two] = [await s.ipad(s.admin, "one"), await s.ipad(s.admin, "two")];
  s.offline();
  await one.drop("H", "Sprint 2", 0);
  await one.drop("B", "Sprint 2", 4);
  await two.drop("G", "Sprint 2", 1);
  await two.drop("H", "Sprint 2", 3);
  ok(await s.admin.post(`/api/databases/${s.tasks}/rows/${s.ids.C}/move`, { after: s.ids.F }));
  await s.online(two, one, two, one);
  const { columns } = await s.web();
  expect([...columns["Sprint 2"]].sort().join("")).toBe("BCDFGH");
  expect((await one.board()).columns).toEqual(columns);
  expect((await two.board()).columns).toEqual(columns);
  await isEmpty(one);
  await isEmpty(two);
});

it("shows the empty columns of the last answer after a restart without a connection, and says when there never was one", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const shown = (await device.board()).columns;
  await device.replica.close();
  s.offline();
  const again = await device.open();
  expect((await again.board()).columns).toEqual(shown);
  await again.drop("E", "Sprint 3", 0);
  await again.replica.close();
  const last = await device.open();
  expect((await last.board()).columns).toEqual({ ...shown, "Sprint 3": "E", [none]: "" });
  // Grouped by something that was never asked about: the columns that have cards, and the note.
  await last.change(
    groupedBy(
      "groupBy",
      (await last.read()).info.schema.properties.find(({ id }) => id === s.project.id),
      { type: "board", databaseId: s.tasks },
    ),
  );
  const { info } = await last.read();
  expect(info.groups.map(nameOf)).toEqual(["Web", none]);
  expect(info.relatedGroups.groupBy).toMatchObject({ chosen: "all", unanswered: true });
  await s.online(last);
  expect(await last.board()).toEqual(await s.web());
  expect((await last.board()).columns.App).toBe("");
  expect((await s.stored()).relatedGroups).toBe("all");
});

it("writes the settings of a board as the web does: which columns, a filter on them, and grouped by something else", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const parent = await s.column(s.tasks, "Parent", "relation", { databaseId: s.tasks });
  await device.sync();
  await device.change({ relatedGroups: { filters: [{ propertyId: s.state.id, operator: "is", value: "open" }] } });
  await device.sync();
  expect(await s.stored()).toMatchObject({ relatedGroups: { filters: [{ propertyId: s.state.id, operator: "is", value: "open" }] } });
  // Closed sprints are no columns; a card in none of those shown isn't on the board.
  expect((await device.board()).columns).toEqual({ "Sprint 2": "BCD", "Sprint 3": "", [none]: "E" });
  expect(await device.board()).toEqual(await s.web());
  await device.change({ relatedGroups: "used" });
  await device.sync();
  expect(Object.keys((await device.board()).columns)).toEqual(["Sprint 1", "Sprint 2", none]);
  expect(await device.board()).toEqual(await s.web());
  await device.change({ relatedGroups: "all" });
  // Grouped by the parent: rows of this same database, of which only those with cards are columns until somebody asks for more.
  const { relatedGroups, ...regrouped } = groupedBy("groupBy", parent, { type: "board", databaseId: s.tasks });
  expect(relatedGroups).toBeUndefined();
  await device.change(regrouped, ["relatedGroups"]);
  await device.sync();
  expect(await s.stored()).not.toHaveProperty("relatedGroups");
  expect(await device.board()).toEqual(await s.web());
  await device.change({ relatedGroups: "all" });
  await device.sync();
  expect(Object.keys((await device.board()).columns)).toEqual(["A", "B", "C", "D", "E", none]);
  expect(await device.board()).toEqual(await s.web());
  await isEmpty(device);
});

it("sends a new order of the columns again by itself when one of them went to the trash meanwhile", async () => {
  const s = await setup({ config: {} });
  const order = [s.ids["Sprint 3"], s.ids["Sprint 1"], s.ids["Sprint 2"]];
  await s.save({ config: { groupBy: s.sprint.id, relatedGroups: "all", groupOrder: order, collapsedGroups: [s.ids["Sprint 1"]] } });
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  const next = moveGroup(order, s.ids["Sprint 2"], s.ids["Sprint 3"], false);
  await device.change({ groupOrder: next, collapsedGroups: [s.ids["Sprint 1"], s.ids["Sprint 3"]] });
  // And one more that follows from it.
  await device.change({ groupOrder: moveGroup(next, s.ids["Sprint 3"], s.ids["Sprint 2"], false) });
  ok(await s.admin.delete(`/api/pages/${s.ids["Sprint 1"]}`));
  await s.online(device);
  await isEmpty(device);
  const saved = await s.stored();
  expect([saved.groupOrder, saved.collapsedGroups]).toEqual([[s.ids["Sprint 3"], s.ids["Sprint 2"]], [s.ids["Sprint 3"]]]);
  expect(await device.board()).toEqual(await s.web());

  // An order somebody made is another person's change: that one is still asked about.
  s.offline();
  await device.change({ groupOrder: [s.ids["Sprint 2"], s.ids["Sprint 3"], ""] });
  await s.save({ config: { ...saved, groupOrder: ["", s.ids["Sprint 3"], s.ids["Sprint 2"]] } });
  await s.online(device);
  expect((await device.engine.readNotSent()).map(({ reason }) => reason)).toEqual(["conflicted"]);
  expect((await s.stored()).groupOrder).toEqual(["", s.ids["Sprint 3"], s.ids["Sprint 2"]]);
});

it("lets somebody order and fold the columns they may read, whatever others do with the ones they may not", async () => {
  const s = await setup({ partial: true });
  const [one, two, hidden] = ["Sprint 1", "Sprint 2", "Sprint 3"].map((title) => s.ids[title]);
  const save = (groupOrder, collapsedGroups) => s.save({ config: { groupBy: s.sprint.id, relatedGroups: "all", groupOrder, collapsedGroups } });
  const saved = async () => {
    const { groupOrder, collapsedGroups } = await s.stored();
    return [groupOrder, collapsedGroups];
  };
  await save([hidden, two, one, ""], [hidden, two]);
  const ada = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "boards-passphrase" });
  ok(await s.admin.put(`/api/pages/${s.tasks}/shares`, { userId: await ada.id(), role: "editor" }));
  for (const id of [one, two]) ok(await s.admin.put(`/api/pages/${id}/shares`, { userId: await ada.id(), role: "viewer" }));
  const device = await s.ipad(ada, "ada");
  const change = async (config) => {
    await device.change(config);
    await device.sync();
  };
  await change({ groupOrder: [one, two, ""], collapsedGroups: [one] });
  await isEmpty(device);
  expect(await saved()).toEqual([
    [hidden, one, two, ""],
    [hidden, one],
  ]);

  // Everything changed and changed back, the hidden column too.
  await save([two, "", hidden, one], []);
  await save([hidden, one, two, ""], [hidden, one]);
  await device.sync();
  await change({ groupOrder: [two, one, ""], collapsedGroups: [two] });
  await isEmpty(device);
  expect(await saved()).toEqual([
    [hidden, two, one, ""],
    [hidden, two],
  ]);

  // Only the hidden column was moved and unfolded. That stays, and nothing tells them of it.
  await save([two, one, hidden, ""], [two]);
  await device.sync();
  await change({ groupOrder: [one, two, ""], collapsedGroups: [one] });
  await isEmpty(device);
  expect(await saved()).toEqual([[one, hidden, two, ""], [one]]);

  // A real conflict says nothing of it either, and "apply mine" leaves it where it is.
  s.offline();
  await device.change({ groupOrder: ["", one, two] });
  await save([hidden, two, one, ""], [hidden, one]);
  await s.online(device);
  const [held] = await device.engine.readNotSent();
  expect([held.reason, held.values["config:groupOrder"].current]).toEqual(["conflicted", { value: [two, one, ""] }]);
  expect(JSON.stringify(await device.replica.read("SELECT * FROM sync_outbox"))).not.toContain(hidden);
  await device.model.reapplyView(held.command.id);
  await device.sync();
  await isEmpty(device);
  expect(await saved()).toEqual([
    [hidden, "", one, two],
    [hidden, one],
  ]);
});

it.each([false, true])("asks before a filter on the columns goes that somebody isn't sent and others changed (a part shared: %s)", async (partial) => {
  const s = await setup({ partial });
  const where = (value) => ({ filters: [{ propertyId: s.state.id, operator: "is", value }] });
  const save = (value) => s.save({ config: { groupBy: s.sprint.id, relatedGroups: where(value) } });
  ok(await s.admin.post(`/api/databases/${s.tasks}/views`, { name: "Another", type: "table" }));
  await save("open");
  const ada = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "boards-passphrase" });
  ok(await s.admin.put(`/api/pages/${s.tasks}/shares`, { userId: await ada.id(), role: "editor" }));
  if (partial) ok(await s.admin.put(`/api/pages/${s.ids["Sprint 1"]}/shares`, { userId: await ada.id(), role: "viewer" }));
  const device = await s.ipad(ada, "ada");
  s.offline();
  await device.change({ relatedGroups: "all" });
  await save("closed");
  await s.online(device);
  const [held] = await device.engine.readNotSent();
  expect([held.reason, (await s.stored()).relatedGroups]).toEqual(["conflicted", where("closed")]);
  expect(JSON.stringify(await device.replica.read("SELECT * FROM sync_outbox"))).not.toContain(s.state.id);
  await device.model.reapplyView(held.command.id);
  await device.sync();
  await isEmpty(device);
  expect((await s.stored()).relatedGroups).toBe("all");

  // The same before the whole view goes.
  await save("open");
  await device.sync();
  s.offline();
  await device.model.changeView(s.selection, { kind: "delete", id: s.view });
  await save("closed");
  await s.online(device);
  const [removal] = await device.engine.readNotSent();
  expect([removal.reason, (await s.stored()).relatedGroups]).toEqual(["conflicted", where("closed")]);
  await device.model.reapplyView(removal.command.id);
  await device.sync();
  await isEmpty(device);
  expect(ok(await s.admin.get(`/api/databases/${s.tasks}`)).database.views.map(({ name }) => name)).toEqual(["Another"]);
});

it("shows somebody only the columns they may read, and none of a database they have no role in", async () => {
  const s = await setup({ partial: true });
  await s.save({
    config: {
      groupBy: s.sprint.id,
      relatedGroups: "all",
      groupOrder: [s.ids["Sprint 3"], s.ids["Sprint 2"], s.ids["Sprint 1"]],
      collapsedGroups: [s.ids["Sprint 3"]],
    },
  });
  const guest = async (name) => {
    const client = await inviteUser(s.app, s.admin, { name, email: `${name.toLowerCase()}@example.test`, password: "boards-passphrase" });
    ok(await s.admin.put(`/api/pages/${s.tasks}/shares`, { userId: await client.id(), role: "editor" }));
    return client;
  };
  const [ada, ben] = [await guest("Ada"), await guest("Ben")];
  ok(await s.admin.put(`/api/pages/${s.ids["Sprint 2"]}/shares`, { userId: await ada.id(), role: "viewer" }));
  const [part, bare] = [await s.ipad(ada, "part"), await s.ipad(ben, "none")];
  const kept = async (device) =>
    JSON.stringify([
      await device.replica.read("SELECT * FROM database_frames"),
      await device.replica.read("SELECT * FROM database_related_groups"),
      await device.replica.read("SELECT command, effect, base_values, receipt FROM sync_outbox"),
    ]);
  expect(Object.keys((await part.board()).columns)).toEqual(["Sprint 2", none]);
  expect(await part.board()).toEqual(await s.web(ada));
  expect(await bare.board()).toEqual(await s.web(ben));
  for (const [device, hidden] of [
    [part, ["Sprint 1", "Sprint 3"]],
    [bare, ["Sprint 1", "Sprint 2", "Sprint 3"]],
  ]) {
    const copy = await kept(device);
    for (const title of hidden) expect([title, copy.includes(title), copy.includes(s.ids[title])]).toEqual([title, false, false]);
  }
  // They can still put the cards they see in order.
  await part.step("D", "top", s.ids["Sprint 2"]);
  await part.sync();
  await isEmpty(part);
  expect((await s.web(ada)).columns["Sprint 2"]).toBe("DBC");
  expect(await part.board()).toEqual(await s.web(ada));
  // The share ends, and with it the column and its name on the iPad.
  ok(await s.admin.delete(`/api/pages/${s.ids["Sprint 2"]}/shares/${await ada.id()}`));
  await part.engine.sync();
  await follow(part.model, s.selection);
  await part.model.relatedGroups.refresh(s.selection, s.view).catch(() => undefined);
  const copy = JSON.stringify([await part.replica.read("SELECT * FROM database_frames"), await part.replica.read("SELECT * FROM database_related_groups")]);
  expect([copy.includes("Sprint 2"), await part.board()]).toEqual([false, await s.web(ada)]);
});

it("shows a sprint made, renamed and trashed on the web on an open board as soon as a card, and tells nobody of a hidden one", async () => {
  const s = await setup({ partial: true });
  const ada = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "boards-passphrase" });
  const share = async (page, role) => ok(await s.admin.put(`/api/pages/${page}/shares`, { userId: await ada.id(), role }));
  await share(s.tasks, "editor");
  await share(s.ids["Sprint 2"], "viewer");
  const [device, part] = [await s.ipad(s.admin, "ipad"), await s.ipad(ada, "part")];
  // As a page shows it. Nothing below asks the server by itself.
  const show = ({ model }) => {
    const stops = [model.followLive(s.selection, { allowed: () => true, lost: () => expect.unreachable("the copy was lost") }), model.relatedGroups.show(s.selection, s.view)];
    const stop = () => stops.splice(0).forEach((stop) => stop());
    cleanup.push(stop);
    return stop;
  };
  const columns = async (device) => Object.keys((await device.board()).columns);
  const shows = async (expected) => {
    const started = performance.now();
    await expect.poll(() => columns(device), { timeout: 5_000, interval: 25 }).toEqual(expected);
    return performance.now() - started;
  };
  const close = show(device);
  const took = {};
  const id = await s.add(s.sprints, "Sprint 4");
  took.made = await shows(["Sprint 1", "Sprint 2", "Sprint 3", "Sprint 4", none]);
  ok(await s.admin.patch(`/api/pages/${id}`, { title: "Last" }));
  took.renamed = await shows(["Sprint 1", "Sprint 2", "Sprint 3", "Last", none]);
  ok(await s.admin.delete(`/api/pages/${id}`));
  took.trashed = await shows(["Sprint 1", "Sprint 2", "Sprint 3", none]);
  if (process.env.NIBLOFT_LIVE_TIMES) console.log(took);
  close();

  // The same for somebody who reads one sprint: as many asks and the same answers, whether or not a hidden one changes.
  const asked = [];
  s.f.intercept((pathname) => void (pathname.includes("/database/") && asked.push(pathname.split("/").at(-1))));
  const before = await part.replica.read("SELECT row_list, later FROM database_related_groups");
  show(part);
  const turns = async (count) => {
    asked.length = 0;
    await expect.poll(() => asked.filter((name) => name === "groups").length, { timeout: 20_000, interval: 25 }).toBe(count);
    return [...asked];
  };
  const idle = await turns(2);
  const hidden = await s.add(s.sprints, "Sprint 5");
  ok(await s.admin.patch(`/api/pages/${s.ids["Sprint 3"]}`, { title: "Hidden" }));
  expect(await turns(2)).toEqual(idle);
  expect(idle).toEqual(["changes", "groups", "changes", "groups"]);
  expect(await columns(part)).toEqual(["Sprint 2", none]);
  expect(await part.replica.read("SELECT row_list, later FROM database_related_groups")).toEqual(before);
  // Until it is shared.
  await share(hidden, "viewer");
  await part.engine.sync();
  await expect.poll(() => columns(part), { timeout: 10_000, interval: 25 }).toEqual(["Sprint 2", "Sprint 5", none]);
}, 90_000);

it("forgets an empty column with the sync that ends its share, and all of them with the share of the board", async () => {
  const s = await setup({ partial: true });
  await s.save({ config: { groupBy: s.sprint.id, relatedGroups: "all" } });
  const ada = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "boards-passphrase" });
  const share = async (page, role) => ok(await s.admin.put(`/api/pages/${page}/shares`, { userId: await ada.id(), role }));
  const unshare = async (page) => ok(await s.admin.delete(`/api/pages/${page}/shares/${await ada.id()}`));
  await share(s.tasks, "editor");
  for (const title of ["Sprint 2", "Sprint 3"]) await share(s.ids[title], "viewer");
  const device = await s.ipad(ada, "ada");
  expect((await device.board()).columns).toEqual({ "Sprint 2": "BCD", "Sprint 3": "", [none]: "AE" });
  // What is kept right after the sync: the server isn't asked for the columns again before, which would hide what stayed.
  const kept = async () => (await device.replica.read("SELECT row_list, later FROM database_related_groups")).map((row) => JSON.stringify(row)).join();
  const names = async (title) => {
    const text = await kept();
    return [text.includes(title), text.includes(s.ids[title])];
  };
  expect([await names("Sprint 2"), await names("Sprint 3")]).toEqual([
    [true, true],
    [true, true],
  ]);
  await unshare(s.ids["Sprint 3"]);
  await device.engine.sync();
  expect([await names("Sprint 2"), await names("Sprint 3")]).toEqual([
    [true, true],
    [false, false],
  ]);
  await unshare(s.tasks);
  await device.engine.sync();
  expect(await kept()).toBe("");
});

it("puts rows in the web's order by hand in a table, with sub-items, a filter and a sort", async () => {
  const s = await setup();
  await s.save({ type: "table", config: {} });
  const device = await s.ipad(s.admin, "ipad");
  const order = async () =>
    ok(await s.admin.get(`/api/databases/${s.tasks}`))
      .database.rows.map(({ title }) => title)
      .join("");
  const shown = async () => (await device.titles()).join("");
  expect([await order(), await shown()]).toEqual(["ABCDE", "ABCDE"]);
  s.offline();
  await device.step("D", "top");
  await device.step("A", "down");
  await device.step("C", "bottom");
  expect(await shown()).toBe("DBAEC");
  await s.online(device);
  expect([await order(), await shown()]).toEqual(["DBAEC", "DBAEC"]);

  // First in a filtered view: right before the row that was the first one seen, as on the web.
  await s.save({ config: { filters: [{ propertyId: s.points.id, operator: "gt", value: 2 }] } });
  await device.sync();
  expect(await shown()).toBe("DAE");
  await device.step("E", "up");
  await device.step("E", "up");
  await device.sync();
  expect([await shown(), await order()]).toEqual(["EDA", "EDBAC"]);
  const rows = ["D", "B", "A", "C"].map((title) => ({ id: s.ids[title] }));
  expect(placeAfterStep([...rows.slice(0, 1), { id: s.ids.E }], s.ids.E, "up").place).toEqual({ before: s.ids.D });

  // Sorted: no place to give, and the order by hand is still there afterwards.
  await s.save({ config: { sorts: [{ propertyId: s.points.id, direction: "asc" }] } });
  await device.sync();
  expect([await shown(), (await device.read()).info.canReorder]).toEqual(["BCAED", expect.any(Boolean)]);
  await device.change({ sorts: [] });
  await device.sync();
  expect([await shown(), await order()]).toEqual(["EDBAC", "EDBAC"]);
  await isEmpty(device);
});
