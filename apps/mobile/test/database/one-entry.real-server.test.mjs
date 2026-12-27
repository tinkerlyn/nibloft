// Columns with "one entry only" against the real server: the iPad replaces the entry and never adds a second one,
// offline too; from the project's side the item moves; and an edit made before the limit was switched on is refused and
// shown in Changes not sent, with the reason.
import { afterEach, expect, it } from "vitest";
import { collectDatabaseFailures, describeDatabaseFailure } from "../../src/database/notSent";
import { tIn } from "../../src/reuse/i18n";
import { inviteUser } from "../../../server/test/helpers.ts";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const t = (key, params) => tIn("en", key, params);

async function world({ single = true } = {}) {
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const column = async (body) => ok(await browser.post(`/api/databases/${tasks}/properties`, body)).property;
  const relation = await column({ name: "Project", type: "relation", config: { databaseId: projects }, twoWay: true });
  const who = (await column({ name: "Assignee", type: "person" })).id;
  const [project, items] = [relation.id, relation.config.twinPropertyId];
  const limit = async (id, keep) => ok(await browser.put(`/api/databases/${tasks}/properties/${id}/meaning`, { single: true, ...(keep && { keep }) }));
  if (single) for (const id of [project, who]) await limit(id);
  const add = async (db, title, values = {}) => ok(await browser.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const garden = await add(projects, "Garden");
  const house = await add(projects, "House");
  const task = await add(tasks, "Mow", { [project]: [garden] });
  const alice = await (await inviteUser(f.instance.app, browser, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" })).id();
  const cell = async (db, row, property) => ok(await browser.get(`/api/databases/${db}/rows/${row}`)).row.values[property] ?? null;

  const connection = await f.connect();
  const { engine, model } = await f.open(connection);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const [ofTasks, ofProjects] = [{ databaseId: tasks }, { databaseId: projects }];
  await follow(model, ofTasks, ofProjects);
  await model.people.refresh(ofTasks);
  const local = async (selection, row, property) => {
    const view = model.openView(selection);
    try {
      return (await view.readRowWindow(row)).rows[0].row.values[property] ?? null;
    } finally {
      view.close();
    }
  };
  // As the cell editors write.
  const choose = (selection, row, values) => model.setCells(selection, row, values, { checkAdvancedChoices: true });
  const me = connection.identity.userId;
  return { f, engine, model, me, alice, projects, tasks, project, items, who, garden, house, task, cell, local, choose, limit, ofTasks, ofProjects };
}

it("takes one entry offline, refuses a second at once, and sends the replacement", async () => {
  const w = await world();
  w.f.instance.setOffline(true);
  await expect(w.choose(w.ofTasks, w.task, { [w.project]: [w.garden, w.house] })).rejects.toThrow("one entry");
  await expect(w.choose(w.ofTasks, w.task, { [w.who]: [w.me, w.alice] })).rejects.toThrow("one entry");
  await w.choose(w.ofTasks, w.task, { [w.project]: [w.house] });
  await w.choose(w.ofTasks, w.task, { [w.who]: [w.me] });
  expect(await w.local(w.ofTasks, w.task, w.project)).toEqual([w.house]);
  w.f.instance.setOffline(false);
  expect(await w.engine.sync()).toEqual({ phase: "idle" });
  expect(await w.engine.readNotSent()).toEqual([]);
  expect(await w.cell(w.tasks, w.task, w.project)).toEqual([w.house]);
  expect(await w.cell(w.tasks, w.task, w.who)).toEqual([w.me]);
  expect(await w.cell(w.projects, w.garden, w.items)).toBeNull();
}, 60_000);

it("moves an item added to a second project, on the item at once and in both lists after the sync", async () => {
  const w = await world();
  w.f.instance.setOffline(true);
  await w.choose(w.ofProjects, w.house, { [w.items]: [w.task] });
  expect(await w.local(w.ofTasks, w.task, w.project)).toEqual([w.house]);
  w.f.instance.setOffline(false);
  expect(await w.engine.sync()).toEqual({ phase: "idle" });
  expect(await w.engine.readNotSent()).toEqual([]);
  expect(await w.cell(w.tasks, w.task, w.project)).toEqual([w.house]);
  await w.model.refresh(w.ofTasks);
  await w.model.refresh(w.ofProjects);
  expect(await w.local(w.ofTasks, w.task, w.project)).toEqual([w.house]);
  expect(await w.local(w.ofProjects, w.garden, w.items)).toBeNull();
  expect(await w.local(w.ofProjects, w.house, w.items)).toEqual([w.task]);
}, 60_000);

it("says why an edit wasn't sent when the column takes one entry since", async () => {
  const w = await world({ single: false });
  w.f.instance.setOffline(true);
  await w.choose(w.ofTasks, w.task, { [w.who]: [w.me, w.alice] });
  w.f.instance.setOffline(false);
  await w.limit(w.who);
  await w.engine.sync();
  const notSent = await w.engine.readNotSent();
  expect(notSent).toMatchObject([{ reason: "validation", outcome: { cell: { rowId: w.task, propertyId: w.who } } }]);
  // Also once the device knows that the column takes one.
  await w.model.refresh(w.ofTasks);
  const failures = await collectDatabaseFailures(w.model, notSent);
  const shown = describeDatabaseFailure(failures.get(notSent[0].command.id), undefined, t, { locale: "en", dateOrder: "mdy" });
  expect(shown).toMatchObject({ title: "Mow", label: "Assignee", message: t("error.oneEntry", { name: "Assignee" }) });
  expect(await w.cell(w.tasks, w.task, w.who)).toBeNull();
}, 60_000);
