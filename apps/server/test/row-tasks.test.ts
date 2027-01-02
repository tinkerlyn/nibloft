import { randomUUID } from "node:crypto";
import type { PropertyType, SelectOption, StatusGroup } from "@nibloft/shared";
import type { RowTask, RowTasksResponse } from "@nibloft/shared/row-tasks";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { createRowTaskIndexer, refreshRowTasks } from "../src/row-tasks.js";
import { type Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

/** The rows of task lists in the Tasks place. Who has one project of a tracker: project-leaks-finds.test.ts. */

type Json = Record<string, any>;
const ok = <T = Json>(answer: LightMyRequestResponse): T => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};

let app: FastifyInstance;
let boris: Client;
let alice: Client;
/** In no space: what they have is shared with them by itself. */
let gina: Client;
const id = { boris: "", alice: "", gina: "" };
let space: string;
let list: string;
type Columns = Record<"state" | "who" | "until", string>;
let col: Columns;

const option = (name: string, group: StatusGroup, more = {}): SelectOption => ({
  id: name.toLowerCase().replace(" ", "-"),
  name,
  color: "gray",
  group,
  ...more,
});
const OPTIONS = [option("Ideas", "backlog"), option("Open", "todo"), option("Busy", "in_progress"), option("Ready", "done"), option("Dropped", "cancelled")];
const column = async (databaseId: string, name: string, type: PropertyType, config = {}) =>
  ok(await boris.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
/** Called as no suggestion would find them. */
async function taskList(title: string, options: object[] = OPTIONS, workspaceId = space) {
  const databaseId = ok(await boris.post("/api/databases", { workspaceId, title })).database.id as string;
  const columns: Columns = {
    state: await column(databaseId, "Ampel", "status", { options }),
    who: await column(databaseId, "Kümmert sich", "person"),
    until: await column(databaseId, "Bis", "date"),
  };
  ok(await declare(databaseId, { status: columns.state, assignee: columns.who, due: columns.until }));
  return { databaseId, columns };
}
const declare = (databaseId: string, parts: { status: string | null; assignee: string | null; due: string | null }) =>
  boris.put(`/api/databases/${databaseId}/task-columns`, parts);
const add = async (title: string, values: Json = {}, databaseId = list) =>
  ok(await boris.post(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
const mine = (title: string, values: Json = {}) => add(title, { [col.who]: [id.alice], ...values });
const set = async (row: string, values: Json, by = boris, databaseId = list) => ok(await by.patch(`/api/databases/${databaseId}/rows/${row}`, { values }));
const read = async (by = alice, query = "") => ok<RowTasksResponse>(await by.get(`/api/tasks/rows${query}`));
const titles = async (by = alice, query = "") => (await read(by, query)).tasks.map(({ title }) => title);
const run = (sql: string, ...values: unknown[]) => app.db.$client.prepare(sql).run(...values);
const EMPTY: RowTasksResponse = { tasks: [], done: [], more: false };

beforeEach(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
  gina = await inviteUser(app, boris, { name: "Gina", email: "gina@example.com", password: "password-gina", locale: "en" });
  Object.assign(id, { boris: await boris.id(), alice: await alice.id(), gina: await gina.id() });
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${space}/members`, { userId: id.alice, role: "editor" }));
  ({ databaseId: list, columns: col } = await taskList("Garden"));
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe.each([false, true])("who may read what, with access to a part of a database %s", (on) => {
  beforeEach(() => usePartialDatabases(on));

  it("shows an item shared by itself to who is responsible for it, without a word of its database", async () => {
    const shared = await add("Shared with Gina", { [col.who]: [id.gina], [col.state]: "open" });
    await add("Hidden from Gina", { [col.who]: [id.gina], [col.state]: "open" });
    expect(await read(gina)).toEqual(EMPTY);
    ok(await boris.put(`/api/pages/${shared}/shares`, { userId: id.gina, role: "viewer" }));
    const answer = await gina.get("/api/tasks/rows");
    expect(ok<RowTasksResponse>(answer)).toEqual({
      tasks: [
        expect.objectContaining({ id: shared, title: "Shared with Gina", status: expect.objectContaining({ name: "Open" }), canEdit: false, finish: [] }),
      ],
      done: [],
      more: false,
    });
    expect(answer.json().tasks[0]).not.toHaveProperty("database");
    expect(answer.body).not.toMatch(/Garden|Hidden/);
    expect((await gina.patch(`/api/databases/${list}/rows/${shared}`, { values: { [col.state]: "ready" } })).statusCode).toBe(404);

    ok(await boris.put(`/api/pages/${shared}/shares`, { userId: id.gina, role: "editor" }));
    const [task] = (await read(gina)).tasks;
    expect(task).toMatchObject({ canEdit: true, finish: [{ name: "Ready" }] });
    await set(shared, { [task!.statusId!]: task!.finish[0]!.id }, gina);
    expect(await read(gina)).toMatchObject({ tasks: [], done: [{ id: shared, status: { name: "Ready" } }] });
  });

  it("offers each row what is offered for it, and nothing of a status that is shown for a hidden project only", async () => {
    const projects = ok(await boris.post("/api/databases", { workspaceId: space, title: "Projects" })).database.id as string;
    const project = await column(list, "Project", "relation", { databaseId: projects });
    const [north, south] = [await add("North", {}, projects), await add("South", {}, projects)];
    const forSouth = { propertyId: project, isAnyOf: [south] };
    const options = [...OPTIONS, option("Shipped", "done", { when: forSouth })];
    ok(await boris.patch(`/api/databases/${list}/properties/${col.state}`, { config: { options } }));
    const rowOf = async (title: string, of: string) => {
      const row = await add(title, { [col.who]: [id.gina], [project]: [of] });
      ok(await boris.put(`/api/pages/${row}/shares`, { userId: id.gina, role: "editor" }));
      return row;
    };
    const [inNorth, inSouth] = [await rowOf("In the north", north), await rowOf("In the south", south)];
    const ways = async () => Object.fromEntries((await read(gina)).tasks.map((task) => [task.id, task.finish.map(({ id }) => id)]));
    expect(await ways()).toEqual({ [inNorth]: ["ready"], [inSouth]: ["ready", "shipped"] });
    const ship = (row: string) => gina.patch(`/api/databases/${list}/rows/${row}`, { values: { [col.state]: "shipped" } });
    expect((await ship(inNorth)).statusCode).toBe(400);
    ok(await ship(inSouth));

    ok(await boris.delete(`/api/pages/${inSouth}/shares/${id.gina}`));
    // A column that has a value is sent, whatever the layout says.
    await set(inNorth, { [col.state]: null });
    const address = `/api/databases/${list}/presentation`;
    const document = { format: 1, layouts: [], properties: { [col.state]: forSouth } };
    ok(await boris.put(address, { baseVersion: 0, document }));
    const { tasks } = await read(gina);
    expect(tasks).toEqual([expect.objectContaining({ id: inNorth, canEdit: true, finish: [] })]);
    expect(tasks[0]).not.toHaveProperty("statusId");
  });

  it("shows nothing right after access is lost, also not that there is more", async () => {
    const done = await mine("Finished", { [col.state]: "open" });
    await set(done, { [col.state]: "ready" });
    for (let i = 0; i < 3; i++) await mine(`Row ${i}`);
    expect(await read(alice, "?limit=2")).toMatchObject({ tasks: [{}, {}], done: [{}], more: true });
    ok(await boris.delete(`/api/workspaces/${space}/members/${id.alice}`));
    expect(await read(alice, "?limit=2")).toEqual(EMPTY);
    expect((await alice.get("/api/tasks/rows")).body).toBe((await gina.get("/api/tasks/rows")).body);
  });

  it("counts only what can be read for “more”", async () => {
    const shared = await add("Shared", { [col.who]: [id.gina] });
    ok(await boris.put(`/api/pages/${shared}/shares`, { userId: id.gina, role: "viewer" }));
    for (let i = 0; i < 3; i++) await add(`Hidden ${i}`, { [col.who]: [id.gina], [col.until]: { start: "2026-01-01" } });
    expect(await read(gina, "?limit=1")).toMatchObject({ tasks: [{ title: "Shared" }], more: false });
  });

  it("leaves out rows in the trash, and those of a database or a page above it that is there", async () => {
    const row = await mine("Row");
    ok(await boris.delete(`/api/pages/${row}`));
    expect(await read()).toEqual(EMPTY);
    ok(await boris.post(`/api/pages/${row}/restore`));
    expect(await titles()).toEqual(["Row"]);
    ok(await boris.delete(`/api/pages/${list}`));
    expect(await read()).toEqual(EMPTY);
  });

  it("names a project only to who can read it", async () => {
    const projects = ok(await boris.post("/api/databases", { workspaceId: space, title: "Projects" })).database.id as string;
    const key = await column(projects, "Key", "text");
    const project = await add("Greenhouse", { [key]: "GH" }, projects);
    const relation = await column(list, "Belongs to", "relation", { databaseId: projects });
    const number = await column(list, "No.", "unique_id");
    ok(await boris.put(`/api/databases/${list}/properties/${relation}/meaning`, { single: true }));
    ok(await boris.put(`/api/databases/${list}/properties/${number}/meaning`, { numberBy: { relationPropertyId: relation, keyPropertyId: key } }));
    const row = await add("Water", { [col.who]: [id.alice, id.gina], [relation]: [project] });
    ok(await boris.put(`/api/pages/${row}/shares`, { userId: id.gina, role: "viewer" }));
    expect((await read()).tasks).toMatchObject([{ id: row, key: "GH-1", project: { id: project, title: "Greenhouse" } }]);
    const answer = await gina.get("/api/tasks/rows");
    expect(answer.json().tasks).toMatchObject([{ id: row, title: "Water" }]);
    expect(answer.body).not.toContain("Greenhouse");
    expect(answer.body).not.toContain(project);
  });
});

describe("the list", () => {
  it("has every row somebody is responsible for, whatever the columns are called, soonest first", async () => {
    const number = await column(list, "No.", "unique_id", { prefix: "GRD" });
    await mine("No date");
    await mine("Later", { [col.until]: { start: "2027-03-01T09:00" }, [col.state]: "busy" });
    const first = await mine("Sooner", { [col.until]: { start: "2027-01-01", end: "2027-01-20" }, [col.state]: "ideas" });
    await mine("Dropped", { [col.state]: "dropped" });
    await mine("Made as done", { [col.state]: "ready" });
    await add("Nobody's");
    await add("Somebody else's", { [col.who]: [id.boris] });
    const both = await add("Of two people", { [col.who]: [id.boris, id.alice], [col.until]: { start: "2027-02-01" } });
    ok(await boris.post(`/api/databases/${list}/templates`, { title: "Template", values: { [col.who]: [id.alice] } }));

    const answer = await read();
    expect(answer.tasks.map(({ title, due }) => [title, due])).toEqual([
      ["Sooner", "2027-01-20"],
      ["Of two people", "2027-02-01"],
      ["Later", "2027-03-01T09:00"],
      ["No date", null],
    ]);
    // What was never open isn't news either.
    expect(answer.done).toEqual([]);
    const key = ok(await boris.get(`/api/databases/${list}/rows/${first}`)).row.values[number];
    expect(answer.tasks[0]).toEqual({
      id: first,
      databaseId: list,
      workspaceId: space,
      title: "Sooner",
      icon: null,
      key: `GRD-${key}`,
      status: OPTIONS[0],
      statusId: col.state,
      due: "2027-01-20",
      done: false,
      canEdit: true,
      finish: [OPTIONS[3]],
      database: { id: list, title: "Garden", icon: null },
    } satisfies RowTask);
    expect((await read(boris)).tasks.map((task) => task.id)).toContain(both);
  });

  it("is set to done and back like any cell, with a line in the activity", async () => {
    const row = await mine("Water", { [col.state]: "busy" });
    const [task] = (await read()).tasks;
    await set(row, { [task!.statusId!]: task!.finish[0]!.id }, alice);
    const after = await read();
    expect(after).toMatchObject({ tasks: [], done: [{ id: row, done: true, status: { name: "Ready" }, reopen: { id: "open" } }] });
    const activity = ok(await boris.get(`/api/pages/${row}/activity`));
    expect(JSON.stringify(activity)).toMatch(/Busy.*Ready|Ready.*Busy/);
    expect(JSON.stringify(activity)).toContain(id.alice);
    await set(row, { [col.state]: after.done[0]!.reopen!.id }, alice);
    expect(await read()).toMatchObject({ tasks: [{ id: row, status: { name: "Open" }, done: false }], done: [] });
  });

  it("offers the ways to be done that are offered for the row", async () => {
    const area = await column(list, "Area", "select", { options: ["North", "South"].map((name) => ({ id: name.toLowerCase(), name, color: "gray" })) });
    const south = { when: { propertyId: area, isAnyOf: ["south"] } };
    const options = [...OPTIONS, option("Delivered", "done"), option("Shipped", "done", south)];
    ok(await boris.patch(`/api/databases/${list}/properties/${col.state}`, { config: { options } }));
    await mine("Of the north", { [area]: "north" });
    await mine("Of the south", { [area]: "south" });
    const byTitle = Object.fromEntries((await read()).tasks.map((task) => [task.title, task.finish]));
    expect(byTitle["Of the north"]!.map(({ name }) => name)).toEqual(["Ready", "Delivered"]);
    expect(byTitle["Of the south"]!.map(({ name }) => name)).toEqual(["Ready", "Delivered", "Shipped"]);
    expect(JSON.stringify(byTitle)).not.toContain("isAnyOf");
  });

  it("can't be ticked where the row is locked, or nothing counts as done", async () => {
    const row = await mine("Locked");
    const over = await mine("Over", { [col.state]: "open" });
    await set(over, { [col.state]: "ready" });
    for (const locked of [row, over]) ok(await boris.patch(`/api/pages/${locked}`, { locked: true }));
    const { databaseId, columns } = await taskList("No end", [option("Open", "todo")]);
    await add("Endless", { [columns.who]: [id.alice] }, databaseId);
    const byTitle = Object.fromEntries((await read()).tasks.map((task) => [task.title, task]));
    expect(byTitle.Locked).toMatchObject({ canEdit: false, finish: [] });
    const [done] = (await read()).done;
    expect(done).toMatchObject({ id: over, canEdit: false, finish: [] });
    expect(done).not.toHaveProperty("reopen");
    expect(byTitle.Endless).toMatchObject({ canEdit: true, finish: [] });
  });

  it("can be narrowed to a space and to rows with a date, and made longer", async () => {
    const other = ok(await boris.post("/api/workspaces", { name: "Other" })).workspace.id as string;
    ok(await boris.put(`/api/workspaces/${other}/members`, { userId: id.alice, role: "viewer" }));
    const { databaseId, columns } = await taskList("Elsewhere", OPTIONS, other);
    await add("Theirs", { [columns.who]: [id.alice], [columns.until]: { start: "2027-01-05" } }, databaseId);
    await mine("Ours");
    expect(await titles()).toEqual(["Theirs", "Ours"]);
    expect(await titles(alice, `?workspaceId=${space}`)).toEqual(["Ours"]);
    expect(await titles(alice, "?dated=1")).toEqual(["Theirs"]);
    expect(await read(alice, "?limit=1")).toMatchObject({ tasks: [{ title: "Theirs", canEdit: false }], more: true });
    expect(await read(alice, "?limit=2")).toMatchObject({ more: false });
    for (const query of ["?limit=0", "?limit=2001", "?limit=x", "?dated=x"]) expect((await alice.get(`/api/tasks/rows${query}`)).statusCode, query).toBe(400);
    const { token } = createApiToken(app.db, id.alice, { name: "Reader", workspaceIds: [space], readOnly: true, expiresInDays: null });
    const { statusCode } = await app.inject({ method: "GET", url: "/api/tasks/rows", headers: { authorization: `Bearer ${token}` } });
    expect(statusCode).toBe(403);
  });
});

describe("what is kept up to date", () => {
  it("follows the person, the status and the date, whoever writes them", async () => {
    const row = await add("Row");
    expect(await titles()).toEqual([]);
    await set(row, { [col.who]: [id.alice] });
    expect(await titles()).toEqual(["Row"]);
    await set(row, { [col.until]: { start: "2027-05-01" } });
    expect((await read()).tasks[0]!.due).toBe("2027-05-01");
    ok(await boris.post(`/api/databases/${list}/rows/bulk`, { operation: randomUUID(), ids: [row], values: { [col.state]: "dropped" } }));
    expect(await read()).toEqual(EMPTY);
    await set(row, { [col.state]: null });
    expect(await titles()).toEqual(["Row"]);
    await set(row, { [col.who]: [] });
    expect(await titles()).toEqual([]);
    ok(await boris.post(`/api/databases/${list}/import`, { csv: `Name,Kümmert sich,Bis\nImported,alice@example.com,2027-06-01`, createColumns: false }));
    expect(await titles()).toEqual(["Imported"]);
  });

  it("follows what the columns mean: another person, a category, an end and a new beginning", async () => {
    const reviewer = await column(list, "Checks it", "person");
    await mine("Assigned", { [col.state]: "busy" });
    await add("To be checked", { [reviewer]: [id.alice] });
    expect(await titles()).toEqual(["Assigned"]);
    ok(await declare(list, { status: col.state, assignee: reviewer, due: null }));
    expect(await titles()).toEqual(["To be checked"]);
    ok(await declare(list, { status: null, assignee: null, due: null }));
    expect(await titles()).toEqual([]);
    ok(await declare(list, { status: col.state, assignee: col.who, due: col.until }));
    expect(await titles()).toEqual(["Assigned"]);
    const closed = OPTIONS.map((one) => (one.id === "busy" ? { ...one, group: "cancelled" } : one));
    ok(await boris.patch(`/api/databases/${list}/properties/${col.state}`, { config: { options: closed } }));
    expect(await titles()).toEqual([]);
    ok(await boris.patch(`/api/databases/${list}/properties/${col.state}`, { config: { options: OPTIONS } }));
    ok(await boris.delete(`/api/databases/${list}/properties/${col.state}`));
    expect(await titles()).toEqual([]);
  });

  it("reads no row again for a change of the columns that says nothing new of them", async () => {
    await mine("Row");
    await read();
    ok(await boris.patch(`/api/databases/${list}/properties/${col.state}`, { config: { options: OPTIONS.map((one) => ({ ...one, color: "red" })) } }));
    const stale = app.db.$client.prepare("SELECT page_id FROM row_tasks_stale").pluck();
    expect(stale.all()).toEqual([list]);
    refreshRowTasks(app.db);
    expect(stale.all()).toEqual([]);
  });

  it("leaves nothing behind of a row, a database or a person that is deleted for good", async () => {
    const row = await mine("Row");
    await add("Boris's", { [col.who]: [id.boris] });
    await read();
    const left = (table: string) => app.db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    expect([left("row_tasks"), left("row_task_lists")]).toEqual([2, 1]);
    run("DELETE FROM pages WHERE id = ?", row);
    expect(left("row_tasks")).toBe(1);
    run("DELETE FROM pages WHERE id = ? OR parent_id = ?", list, list);
    while (refreshRowTasks(app.db));
    expect([left("row_tasks"), left("row_task_lists"), left("row_tasks_stale")]).toEqual([0, 0, 0]);
    expect(await read()).toEqual(EMPTY);
  });

  it("copes with a cell that names somebody who is gone", async () => {
    const row = await mine("Row");
    run(`UPDATE pages SET props = json_set(props, '$."${col.who}"', json(?)) WHERE id = ?`, JSON.stringify(["gone", id.alice, id.alice]), row);
    expect(await titles()).toEqual(["Row"]);
  });

  it("is made in the background too, a large list in steps", async () => {
    const insert = app.db.$client.prepare(
      "INSERT INTO pages (id, kind, workspace_id, parent_id, title, props, position, created_by) VALUES (?, 'row', ?, ?, '', ?, 0, ?)",
    );
    const props = JSON.stringify({ [col.who]: [id.alice] });
    app.db.transaction(() => {
      for (let i = 0; i < 1200; i++) insert.run(randomUUID(), space, list, props, id.boris);
    });
    run("DELETE FROM row_tasks");
    run("DELETE FROM row_tasks_stale");
    run("DELETE FROM row_task_lists");
    run("INSERT INTO row_tasks_stale (page_id) VALUES (?)", list);
    const indexer = createRowTaskIndexer(app.db);
    indexer.wake();
    const left = app.db.$client.prepare("SELECT count(*) FROM row_tasks_stale").pluck();
    await expect.poll(() => left.get()).toBe(0);
    indexer.stop();
    expect(app.db.$client.prepare("SELECT count(*) FROM row_tasks").pluck().get()).toBe(1200);
  });
});
