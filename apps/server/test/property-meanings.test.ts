import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import { taskColumns } from "@nibloft/shared/task-columns";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { newOperation } from "../src/change-context.js";
import { databaseProperties, pages } from "../src/db/schema.js";
import { listProperties } from "../src/databases.js";
import { databaseRoles, settleOwnedLists } from "../src/property-meanings.js";
import { recordChanges } from "../src/row-changes.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let borisId: string;
let aliceId: string;
let ws: string;
let projects: string;
let tasks: string;
/** On tasks: the project, one only. On projects: its tasks, any number. */
let project: string;
let items: string;
let who: string;
let garden: string;
let house: string;

const ok = <T = any>(res: { statusCode: number; body: string; json: () => any }): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const newDatabase = async (title: string, workspaceId = ws) =>
  ok(await boris.post("/api/databases", { workspaceId, parentId: null, title })).database.id as string;
const column = async (databaseId: string, body: object) => ok(await boris.post(`/api/databases/${databaseId}/properties`, body)).property as DatabaseProperty;
const setMeaning = (databaseId: string, propertyId: string, body: object, client = boris) =>
  client.put(`/api/databases/${databaseId}/properties/${propertyId}/meaning`, body);
const addRow = async (databaseId: string, title: string, values: Record<string, unknown> = {}, more: object = {}) =>
  ok(await boris.post(`/api/databases/${databaseId}/rows`, { title, values, ...more })).row.id as string;
const patchRow = (databaseId: string, rowId: string, values: Record<string, unknown>, client = boris) =>
  client.patch(`/api/databases/${databaseId}/rows/${rowId}`, { values });
const getDb = async (id: string): Promise<DatabaseData> => ok(await boris.get(`/api/databases/${id}`)).database;
const configOf = async (databaseId: string, propertyId: string) => (await getDb(databaseId)).properties.find((p) => p.id === propertyId)!.config;
/** As stored, whatever is shown: rows in the trash too. */
const stored = (rowId: string, propertyId: string) =>
  ((app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()!.props as Record<string, unknown>)[propertyId] as string[] | null) ?? [];
const projectOf = (task: string) => stored(task, project);
const itemsOf = (row: string) => stored(row, items);

/** Both sides agree, and no task is in two lists. */
function expectOneProjectEach() {
  const rows = (databaseId: string) => app.db.select().from(pages).where(eq(pages.parentId, databaseId)).all();
  const owners = new Map<string, string[]>();
  for (const row of rows(projects)) for (const id of itemsOf(row.id)) owners.set(id, [...(owners.get(id) ?? []), row.id]);
  for (const row of rows(tasks)) {
    expect(projectOf(row.id).length, row.title).toBeLessThan(2);
    if (!row.template) expect(owners.get(row.id) ?? [], row.title).toEqual(projectOf(row.id));
  }
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  [borisId, aliceId] = [await boris.id(), await alice.id()];
  ws = ok(await boris.post("/api/workspaces", { name: "Équipe" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "editor" }));
  projects = await newDatabase("Projets");
  tasks = await newDatabase("Tâches");
  const relation = await column(tasks, { name: "Projet", type: "relation", config: { databaseId: projects }, twoWay: true });
  project = relation.id;
  items = relation.config.twinPropertyId!;
  who = (await column(tasks, { name: "Responsable", type: "person" })).id;
  ok(await setMeaning(tasks, project, { single: true, meaning: ["tracker.project"] }));
  ok(await setMeaning(tasks, who, { single: true, meaning: ["task.assignee"] }));
  garden = await addRow(projects, "Jardin");
  house = await addRow(projects, "Maison");
});

afterEach(async () => {
  await app.close();
});

describe("what a column means", () => {
  it("stays when the column is renamed, goes when it is deleted or gets another type", async () => {
    ok(await boris.patch(`/api/databases/${tasks}/properties/${who}`, { name: "Qui s'en charge" }));
    expect(databaseRoles(app.db, tasks).columns["task.assignee"]).toMatchObject({ id: who, name: "Qui s'en charge" });

    ok(await boris.patch(`/api/databases/${tasks}/properties/${who}`, { type: "text" }));
    expect(await configOf(tasks, who)).not.toHaveProperty("meaning");
    expect(await configOf(tasks, who)).not.toHaveProperty("single");
    // Changing back doesn't bring it back.
    ok(await boris.patch(`/api/databases/${tasks}/properties/${who}`, { type: "person" }));
    expect(databaseRoles(app.db, tasks).columns["task.assignee"]).toBeUndefined();

    ok(await boris.delete(`/api/databases/${tasks}/properties/${project}`));
    expect(databaseRoles(app.db, tasks).columns["tracker.project"]).toBeUndefined();
  });

  it("isn't changed, removed or given by an ordinary change of the column", async () => {
    const before = await configOf(tasks, who);
    for (const config of [{}, { single: undefined, meaning: ["task.due"] }, { meaning: ["tracker.owner"] }]) {
      ok(await boris.patch(`/api/databases/${tasks}/properties/${who}`, { config }));
      expect(await configOf(tasks, who)).toEqual(before);
    }
    const status = await column(tasks, { name: "Statut", type: "status", config: { options: [{ id: "a", name: "À faire", color: "red", group: "todo" }] } });
    ok(await setMeaning(tasks, status.id, { meaning: ["task.status"] }));
    ok(
      await boris.patch(`/api/databases/${tasks}/properties/${status.id}`, {
        name: "État",
        config: { options: [{ id: "a", name: "Ouvert", color: "blue", group: "todo" }] },
      }),
    );
    expect(await configOf(tasks, status.id)).toMatchObject({ meaning: ["task.status"], options: [{ name: "Ouvert" }] });

    const made = await column(tasks, { name: "Autre", type: "person", config: { single: true, meaning: ["tracker.owner"] } });
    expect(made.config).not.toHaveProperty("single");
    expect(made.config).not.toHaveProperty("meaning");
  });

  it("counts as missing when it points to a database in another space, in the trash, or gone", async () => {
    const roles = () => databaseRoles(app.db, tasks);
    expect(roles().columns["tracker.project"]?.id).toBe(project);
    const elsewhere = ok(await boris.post("/api/workspaces", { name: "Ailleurs" })).workspace.id;
    app.db.update(pages).set({ workspaceId: elsewhere }).where(eq(pages.id, projects)).run();
    expect(roles().columns["tracker.project"]).toBeUndefined();
    expect(roles().unfit).toMatchObject([{ meaning: "tracker.project", problem: "database" }]);
    app.db.update(pages).set({ workspaceId: ws }).where(eq(pages.id, projects)).run();
    expect(roles().unfit).toEqual([]);
    ok(await boris.delete(`/api/pages/${projects}`));
    expect(roles().unfit).toMatchObject([{ meaning: "tracker.project", problem: "database" }]);

    const other = await column(tasks, { name: "Ailleurs", type: "relation", config: { databaseId: await newDatabase("Loin", elsewhere) } });
    ok(await setMeaning(tasks, other.id, { single: true }));
    expect((await setMeaning(tasks, other.id, { meaning: ["tracker.sprint"] })).json().error).toBe("meaning_unfit");
  });

  it("is checked when it is given: type, one entry only, and one column for each", async () => {
    const error = async (id: string, body: object) => {
      const res = await setMeaning(tasks, id, body);
      return [res.statusCode, res.json().error];
    };
    const text = (await column(tasks, { name: "Note", type: "text" })).id;
    const second = (await column(tasks, { name: "Relecture", type: "person" })).id;
    expect(await error(text, { meaning: ["task.assignee"] })).toEqual([400, "meaning_unfit"]);
    expect(await error(text, { single: true })).toEqual([400, "meaning_unfit"]);
    expect(await error(text, { meaning: ["number.key"] })).toEqual([400, "meaning_unfit"]);
    expect(await error(project, { role: "parent" })).toEqual([400, "invalid_input"]);
    expect(await error(second, { meaning: ["task.assignee"] })).toEqual([409, "meaning_taken"]);
    expect(await error(project, { single: false })).toEqual([400, "meaning_needs_one_entry"]);
    expect((await setMeaning(tasks, second, {})).statusCode).toBe(400);
    expect((await setMeaning(tasks, second, { access: true })).statusCode).toBe(400);
    // Taken away together, it goes.
    ok(await setMeaning(tasks, project, { single: false, meaning: [] }));
    expect(await configOf(tasks, project)).not.toHaveProperty("single");
    // The person column gives its meaning up first.
    ok(await setMeaning(tasks, who, { meaning: [] }));
    expect(ok(await setMeaning(tasks, second, { meaning: ["task.assignee"] })).property.config.meaning).toEqual(["task.assignee"]);
  });

  it("takes the right to change the structure, and an open database", async () => {
    const stranger = await inviteUser(app, boris, { name: "Chloé", email: "chloe@example.com", password: "chloe-password" });
    expect((await setMeaning(tasks, who, { single: false }, stranger)).statusCode).toBe(404);
    expect((await setMeaning(tasks, "missing", { single: false })).statusCode).toBe(404);
    ok(await boris.patch(`/api/pages/${tasks}`, { locked: true }));
    expect((await setMeaning(tasks, who, { single: false })).statusCode).toBe(423);
    expect(await configOf(tasks, who)).toMatchObject({ single: true });
  });

  it("isn't told on public pages", async () => {
    await addRow(tasks, "Tondre");
    const { link } = ok(await boris.put(`/api/pages/${tasks}/public-link`, {}));
    const token = link.token ?? link.url.split("/").pop();
    const { database } = ok(await new Client(app).get(`/api/public/${token}/databases/${tasks}`));
    expect(database.properties.length).toBeGreaterThan(0);
    expect(JSON.stringify(database)).not.toContain("tracker.project");
    expect(JSON.stringify(database)).not.toContain("meaning");
  });
});

describe("one entry only, whatever writes", () => {
  it("refuses two entries in the cell itself, by the web and the API", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden], [who]: [borisId] });
    for (const values of [{ [project]: [garden, house] }, { [who]: [borisId, aliceId] }]) {
      expect((await patchRow(tasks, task, values)).json().error).toBe("one_entry");
      expect((await boris.post(`/api/databases/${tasks}/rows`, { title: "Deux", values })).json().error).toBe("one_entry");
    }
    ok(await patchRow(tasks, task, { [project]: [house], [who]: [aliceId] }));
    expect(stored(task, who)).toEqual([aliceId]);
    expect(projectOf(task)).toEqual([house]);
    expect(itemsOf(garden)).toEqual([]);
    expectOneProjectEach();
  });

  it("moves an item added to a second project from the project's side", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    const other = await addRow(tasks, "Arroser", { [project]: [garden] });
    ok(await patchRow(projects, house, { [items]: [task] }));
    expect(projectOf(task)).toEqual([house]);
    expect(itemsOf(garden)).toEqual([other]);
    expect(itemsOf(house)).toEqual([task]);
    // A new project that lists them takes both.
    const third = await addRow(projects, "Cave", { [items]: [task, other] });
    expect(itemsOf(third)).toEqual([task, other]);
    expect([...itemsOf(garden), ...itemsOf(house)]).toEqual([]);
    ok(await patchRow(projects, third, { [items]: [other] }));
    expect(projectOf(task)).toEqual([]);
    expectOneProjectEach();
  });

  it("moves only within one parent for sub-items too", async () => {
    const { properties } = ok(await boris.put(`/api/databases/${tasks}/structure`, { subItems: true }));
    const parent = properties.find((p: DatabaseProperty) => p.config.role === "parent").id;
    const children = properties.find((p: DatabaseProperty) => p.config.role === "children").id;
    const [a, b, child] = [await addRow(tasks, "A"), await addRow(tasks, "B"), await addRow(tasks, "Enfant")];
    ok(await patchRow(tasks, a, { [children]: [child] }));
    ok(await patchRow(tasks, b, { [children]: [child] }));
    expect(stored(child, parent)).toEqual([b]);
    expect(stored(a, children)).toEqual([]);
  });

  it("by an assistant (MCP)", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    const { token } = ok(await boris.post("/api/tokens", { name: "Assistant", workspaceIds: [ws], readOnly: false, expiresInDays: null }));
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const mcp = new McpClient({ name: "test", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: object) =>
      (await mcp.callTool({ name, arguments: { ...args } })) as { isError?: boolean; content: { text: string }[] };
    for (const refused of [
      await call("update_database_row", { databaseId: tasks, rowId: task, values: { Projet: [garden, house] } }),
      await call("add_database_row", { databaseId: tasks, values: { Nom: "Deux", Responsable: [borisId, aliceId] } }),
    ]) {
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toMatch(/one_entry|une seule|one entry/i);
    }
    expect(projectOf(task)).toEqual([garden]);
    const list = (await getDb(projects)).properties.find((p) => p.id === items)!.name;
    const moved = await call("update_database_row", { databaseId: projects, rowId: house, values: { [list]: [task] } });
    expect(moved.isError, moved.content[0]!.text).toBeFalsy();
    expect(projectOf(task)).toEqual([house]);
    expectOneProjectEach();
    await mcp.close();
  });

  it("by a CSV import, which names the row and changes nothing", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    const csv = (cell: string) => boris.post(`/api/databases/${tasks}/import`, { csv: `Nom,Projet\nSeul,Jardin\nPlanter,"${cell}"` });
    const refused = await csv("Jardin, Maison");
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "one_entry", message: expect.stringContaining("Planter") });
    expect((await getDb(tasks)).rows).toHaveLength(1);
    ok(await csv("Maison"));
    const list = (await getDb(projects)).properties.find((p) => p.id === items)!.name;
    ok(await boris.post(`/api/databases/${projects}/import`, { csv: `Nom,${list}\nCave,Tondre` }));
    expect(itemsOf(garden)).not.toContain(task);
    expectOneProjectEach();
  });

  it("after an import that wrote both sides (Notion)", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    // As the importer leaves them: each side as it came.
    app.db
      .update(pages)
      .set({ props: { [items]: [task] } })
      .where(eq(pages.id, house))
      .run();
    recordChanges(app.db, newOperation("import", borisId), () => settleOwnedLists(app.db, tasks));
    expect(projectOf(task)).toEqual([garden]);
    expect(itemsOf(house)).toEqual([]);
    expectOneProjectEach();
  });

  it("by duplicating a row, a project or a template", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden], [who]: [borisId] });
    ok(await boris.post(`/api/databases/${tasks}/rows/${task}/duplicate`));
    expectOneProjectEach();
    // The copy of a project has no items: they stay where they are.
    ok(await boris.post(`/api/databases/${projects}/rows/${garden}/duplicate`));
    expect(projectOf(task)).toEqual([garden]);
    expect(itemsOf(garden)).toHaveLength(2);
    expectOneProjectEach();
  });

  it("by row templates, on either side", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    const template = ok(await boris.post(`/api/databases/${tasks}/templates`)).template.id;
    expect((await patchRow(tasks, template, { [project]: [garden, house] })).json().error).toBe("one_entry");
    ok(await patchRow(tasks, template, { [project]: [house] }));
    const made = await addRow(tasks, "Du modèle", {}, { templateId: template });
    expect(projectOf(made)).toEqual([house]);
    // The template of a project takes no items from live projects.
    const ofProject = ok(await boris.post(`/api/databases/${projects}/templates`)).template.id;
    await patchRow(projects, ofProject, { [items]: [task] });
    expect(projectOf(task)).toEqual([garden]);
    const started = await addRow(projects, "Du modèle", {}, { templateId: ofProject });
    expect(itemsOf(started)).toEqual([]);
    expect(itemsOf(garden)).toEqual([task]);
    for (const { id } of (await getDb(tasks)).rows) expect(projectOf(id).length).toBeLessThan(2);
  });

  it("by the steps of buttons and automations", async () => {
    const page = await boris.createPage(ws, "Tableau");
    const steps = [{ type: "add_row", databaseId: tasks, values: { [project]: "Jardin, Maison", [who]: "Boris, Alice" } }];
    ok(
      await boris.put(`/api/pages/${page}/content`, {
        content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "b", label: "Ajouter", steps } }] },
      }),
    );
    await boris.post("/api/buttons/run", { now: "2026-11-02T08:30", pageId: page, blockId: "b" });
    ok(
      await boris.post(`/api/databases/${tasks}/automations`, {
        trigger: { type: "row_added" },
        steps: [{ type: "update_row", values: { [project]: "Jardin, Maison" } }],
      }),
    );
    await addRow(tasks, "Tondre", { [project]: [house] });
    await app.automations.idle();
    for (const { id } of (await getDb(tasks)).rows) {
      expect(projectOf(id).length).toBeLessThan(2);
      expect(stored(id, who).length).toBeLessThan(2);
    }
    expectOneProjectEach();
  });

  it("when a project or an item comes back from the trash", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    ok(await boris.delete(`/api/pages/${garden}`));
    ok(await patchRow(projects, house, { [items]: [task] }));
    ok(await boris.post(`/api/pages/${garden}/restore`));
    expect(projectOf(task)).toEqual([house]);
    expect(itemsOf(garden)).toEqual([]);

    ok(await boris.delete(`/api/pages/${task}`));
    ok(await boris.post(`/api/pages/${task}/restore`));
    expect(projectOf(task)).toEqual([house]);
    expectOneProjectEach();
  });

  it("when an older version of the item comes back", async () => {
    const task = await addRow(tasks, "Tondre", { [project]: [garden] });
    const write = async (text: string) =>
      ok(await boris.put(`/api/pages/${task}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } }));
    await write("Avant");
    ok(await patchRow(projects, house, { [items]: [task] }));
    await write("Après");
    const { versions } = ok(await boris.get(`/api/pages/${task}/history`));
    expect(versions.length).toBeGreaterThan(0);
    ok(await boris.post(`/api/pages/${task}/history/${versions.at(-1).id}/restore`));
    expect(projectOf(task)).toEqual([house]);
    expectOneProjectEach();
  });
});

describe("switching one entry only on", () => {
  let several: string;
  let trashed: string;
  let template: string;

  beforeEach(async () => {
    ok(await setMeaning(tasks, project, { single: false, meaning: [] }));
    ok(await setMeaning(tasks, who, { single: false }));
    several = await addRow(tasks, "Tondre", { [project]: [garden, house], [who]: [aliceId, borisId] });
    await addRow(tasks, "Arroser", { [project]: [garden], [who]: [borisId] });
    trashed = await addRow(tasks, "Tailler", { [project]: [house, garden] });
    ok(await boris.delete(`/api/pages/${trashed}`));
    template = ok(await boris.post(`/api/databases/${tasks}/templates`)).template.id;
    ok(await patchRow(tasks, template, { [who]: [borisId, aliceId] }));
  });

  it("lists the rows with more, those in the trash and templates included, and changes nothing", async () => {
    const people = await setMeaning(tasks, who, { single: true });
    expect(people.statusCode).toBe(409);
    expect(people.json()).toMatchObject({ error: "several_entries", total: 2 });
    expect(people.json().rows).toHaveLength(2);
    expect(people.json().rows).toEqual(
      expect.arrayContaining([
        { id: several, title: "Tondre", entries: 2 },
        { id: template, title: expect.any(String), entries: 2, template: true },
      ]),
    );
    const links = (await setMeaning(tasks, project, { single: true })).json();
    expect(links.rows).toEqual([
      { id: several, title: "Tondre", entries: 2 },
      { id: trashed, title: "Tailler", entries: 2, trashed: true },
    ]);
    expect(await configOf(tasks, who)).not.toHaveProperty("single");
    expect(projectOf(several)).toEqual([garden, house]);
  });

  it("keeps the first entry in each when asked, on both sides", async () => {
    ok(await setMeaning(tasks, who, { single: true, keep: "first" }));
    ok(await setMeaning(tasks, project, { single: true, keep: "first" }));
    expect(stored(several, who)).toEqual([aliceId]);
    expect(stored(template, who)).toEqual([borisId]);
    expect(projectOf(several)).toEqual([garden]);
    expect(projectOf(trashed)).toEqual([house]);
    expect(itemsOf(house)).not.toContain(several);
    ok(await boris.post(`/api/pages/${trashed}/restore`));
    expectOneProjectEach();
  });

  it("takes an item out of a project that was in the trash when the item got another one", async () => {
    const [moved, emptied, left] = [
      await addRow(tasks, "Planter", { [project]: [garden] }),
      await addRow(tasks, "Semer", { [project]: [garden] }),
      await addRow(tasks, "Arroser", { [project]: [garden] }),
    ];
    ok(await boris.delete(`/api/pages/${garden}`));
    // Without the limit, the links to a project in the trash stay as they are.
    ok(await patchRow(tasks, moved, { [project]: [house] }));
    ok(await patchRow(tasks, emptied, { [project]: null }));
    // Up to 0.4.0 the item lost its side of the link, and the project in the trash kept the other.
    app.db.update(pages).set({ props: sql`json_remove(${pages.props}, ${`$."${project}"`})` }).where(eq(pages.id, left)).run();
    expect(itemsOf(garden)).toEqual(expect.arrayContaining([moved, emptied, left]));
    // Each has one project at most that is not in the trash, so there is nothing to ask.
    ok(await setMeaning(tasks, project, { single: true }));
    ok(await boris.post(`/api/pages/${garden}/restore`));
    expect(projectOf(moved)).toEqual([house]);
    expect(itemsOf(house)).toContain(moved);
    expect(projectOf(left)).toEqual([]);
    for (const id of [moved, left]) expect(itemsOf(garden)).not.toContain(id);
    // Nobody took this one out of the project: it wasn't there to be seen when the cell was emptied.
    expect(projectOf(emptied)).toEqual([garden]);
    expect(itemsOf(garden)).toContain(emptied);
    expectOneProjectEach();
  });

  it("needs the right to write in the related database, as it changes there too", async () => {
    // Alice may write the tasks, and only read the projects.
    ok(await boris.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "viewer" }));
    ok(await boris.put(`/api/pages/${tasks}/shares`, { userId: aliceId, role: "editor" }));
    const refused = await setMeaning(tasks, project, { single: true, keep: "first" }, alice);
    expect(refused.statusCode, refused.body).toBe(404);
    expect(projectOf(several)).toEqual([garden, house]);
    expect(app.db.select().from(databaseProperties).where(eq(databaseProperties.id, project)).get()!.config).not.toHaveProperty("single");
  });
});

describe("a task list", () => {
  let stage: string;
  let due: string;
  const declare = (body: object, client = boris) => client.put(`/api/databases/${tasks}/task-columns`, body);
  const list = () => {
    const found = taskColumns({ properties: listProperties(app.db, tasks) });
    return found && { status: found.status.id, assignee: found.assignee?.id, due: found.due?.id };
  };
  const meanings = () => Object.fromEntries(listProperties(app.db, tasks).flatMap(({ name, config }) => (config.meaning ? [[name, config.meaning]] : [])));
  const none = { status: null, assignee: null, due: null };

  beforeEach(async () => {
    stage = (await column(tasks, { name: "Où ça en est", type: "status" })).id;
    due = (await column(tasks, { name: "Pour le", type: "date" })).id;
    ok(await setMeaning(tasks, who, { meaning: [] }));
  });

  it("is declared with columns of any name, changed and switched off, and keeps everything else", async () => {
    const before = await getDb(tasks);
    expect(list()).toBeUndefined();
    const { properties } = ok(await declare({ status: stage, assignee: who, due }));
    expect(properties).toEqual((await getDb(tasks)).properties);
    expect(list()).toEqual({ status: stage, assignee: who, due });
    expect(await configOf(tasks, who)).toMatchObject({ single: true });

    const second = (await column(tasks, { name: "Relecture", type: "person" })).id;
    ok(await declare({ status: stage, assignee: second, due: null }));
    expect(list()).toEqual({ status: stage, assignee: second, due: undefined });
    ok(await boris.delete(`/api/databases/${tasks}/properties/${second}`));
    expect(list()).toEqual({ status: stage, assignee: undefined, due: undefined });

    ok(await declare({ status: stage, assignee: who, due }));
    ok(await declare(none));
    expect(list()).toBeUndefined();
    expect(await getDb(tasks)).toEqual(before);
  });

  it("keeps the other meanings of its columns", async () => {
    ok(await setMeaning(tasks, who, { meaning: ["tracker.owner"] }));
    ok(await declare({ status: stage, assignee: who, due }));
    expect(meanings()).toMatchObject({ Responsable: ["tracker.owner", "task.assignee"], Projet: ["tracker.project"] });
    ok(await declare(none));
    expect(meanings()).toEqual({ Responsable: ["tracker.owner"], Projet: ["tracker.project"] });
  });

  it("changes nothing when one of the three can't be used", async () => {
    ok(await declare({ status: stage, assignee: null, due }));
    const second = (await column(tasks, { name: "État", type: "status" })).id;
    const before = meanings();
    for (const [body, status] of [
      [{ status: second, assignee: due, due: null }, 400],
      [{ status: second, assignee: who, due: "missing" }, 404],
      [{ status: due, assignee: who, due }, 400],
      [{ status: null, assignee: who, due }, 400],
      [{ status: second }, 400],
    ] as const) {
      expect((await declare(body)).statusCode, JSON.stringify(body)).toBe(status);
      expect(meanings()).toEqual(before);
    }
  });

  it("is mended when its status is gone or two columns have a part", async () => {
    ok(await declare({ status: stage, assignee: who, due }));
    ok(await boris.patch(`/api/databases/${tasks}/properties/${stage}`, { type: "select" }));
    expect(list()).toBeUndefined();
    expect(meanings()).toMatchObject({ Responsable: ["task.assignee"], "Pour le": ["task.due"] });
    const [first, second] = [(await column(tasks, { name: "A", type: "status" })).id, (await column(tasks, { name: "B", type: "status" })).id];
    for (const id of [first, second])
      app.db
        .update(databaseProperties)
        .set({ config: { options: [], meaning: ["task.status"] } })
        .where(eq(databaseProperties.id, id))
        .run();
    expect(list()).toBeUndefined();
    ok(await declare({ status: second, assignee: who, due }));
    expect(list()).toEqual({ status: second, assignee: who, due });
    expect(meanings()).not.toHaveProperty("A");
  });

  it("outlives a new name and ordinary changes of its columns, which can't give it either", async () => {
    ok(await declare({ status: stage, assignee: who, due }));
    const before = meanings();
    for (const id of [stage, who, due])
      for (const config of [{}, { meaning: [] }, { meaning: ["tracker.owner"] }] as { meaning?: string[] }[]) {
        const sent = config.meaning?.length ?? 1;
        expect((await boris.patch(`/api/databases/${tasks}/properties/${id}`, { config })).statusCode).toBe(sent ? 200 : 400);
        expect(meanings()).toEqual(before);
      }
    ok(await boris.patch(`/api/databases/${tasks}/properties/${due}`, { name: "Rendu", config: { includeTime: true } }));
    expect(list()).toEqual({ status: stage, assignee: who, due });
    ok(await boris.patch(`/api/databases/${tasks}/properties/${due}`, { type: "text" }));
    ok(await boris.patch(`/api/databases/${tasks}/properties/${due}`, { type: "date" }));
    expect(list()).toEqual({ status: stage, assignee: who, due: undefined });
    ok(await declare(none));
    ok(await boris.patch(`/api/databases/${tasks}/properties/${stage}`, { config: { meaning: ["task.status"] } }));
    const made = await column(tasks, { name: "Autre", type: "status", config: { meaning: ["task.status"] } });
    expect(made.config).not.toHaveProperty("meaning");
    expect(list()).toBeUndefined();
  });

  it("is declared by people who may change the columns only, by the web, a token and an iPad", async () => {
    const invited = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `${name}-password` });
    const [viewer, guest, stranger] = [await invited("vera"), await invited("gil"), await invited("sam")];
    ok(await boris.put(`/api/workspaces/${ws}/members`, { userId: await viewer.id(), role: "viewer" }));
    const row = await addRow(tasks, "Tondre");
    // An editor of one row, and somebody who reads the whole database.
    ok(await boris.put(`/api/pages/${row}/shares`, { userId: await guest.id(), role: "editor" }));
    const body = { status: stage, assignee: who, due };
    const missing = await boris.put("/api/databases/missing/task-columns", body);
    for (const client of [viewer, guest, stranger]) {
      const workspaceIds = [client === viewer ? ws : await client.personalWorkspace()];
      const { token } = ok(await client.post("/api/tokens", { name: "Script", workspaceIds, readOnly: false, expiresInDays: null }));
      const authorization = { authorization: `Bearer ${token}` };
      const device = bearer((await signInDevice(new Client(app), client)).access_token);
      for (const [url, sent] of [
        ["task-columns", body],
        [`properties/${stage}/meaning`, { meaning: ["task.status"] }],
      ] as const) {
        const at = `/api/databases/${tasks}/${url}`;
        for (const answer of [await client.put(at, sent), await new Client(app).request("PUT", at, sent, authorization)])
          expect([answer.statusCode, answer.json().error]).toEqual([404, missing.json().error]);
      }
      const { incarnation } = ok(await new Client(app).request("GET", "/api/mobile/v1/catalog/snapshot", undefined, device)).watermark;
      const command = {
        id: timeOrderedId(),
        type: "property.setMeaning",
        dependsOn: [],
        base: { property: `0.0.${"0".repeat(64)}.${"0".repeat(64)}` },
        payload: { id: stage, databaseId: tasks, meaning: ["task.status"] },
      };
      const { outcomes } = ok(await new Client(app).post("/api/mobile/v1/commands", { incarnation, commands: [command] }, device));
      expect(outcomes).toMatchObject([{ outcome: "refused" }]);
      expect(list()).toBeUndefined();
    }
    ok(await boris.patch(`/api/pages/${tasks}`, { locked: true }));
    expect((await declare(body)).statusCode).toBe(423);
    ok(await boris.patch(`/api/pages/${tasks}`, { locked: false }));

    // A token of somebody who may, unless it only reads.
    const send = async (readOnly: boolean) => {
      const { token } = ok(await alice.post("/api/tokens", { name: "Script", workspaceIds: [ws], readOnly, expiresInDays: null }));
      return new Client(app).request("PUT", `/api/databases/${tasks}/task-columns`, body, { authorization: `Bearer ${token}` });
    };
    expect((await send(true)).statusCode).toBe(403);
    expect(list()).toBeUndefined();
    ok(await send(false));
    expect(list()).toEqual(body);
  });

  it("isn't told on public pages", async () => {
    ok(await declare({ status: stage, assignee: who, due }));
    await addRow(tasks, "Tondre");
    const { link } = ok(await boris.put(`/api/pages/${tasks}/public-link`, {}));
    const { database } = ok(await new Client(app).get(`/api/public/${link.token ?? link.url.split("/").pop()}/databases/${tasks}`));
    expect(database.properties.map(({ id }: DatabaseProperty) => id)).toContain(stage);
    expect(JSON.stringify(database)).not.toMatch(/meaning|task\./);
  });
});
