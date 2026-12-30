import { tIn, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** The tools that shape databases (mcp-databases.ts and the files it names). */

let app: FastifyInstance;
let boris: Client;
let personal: string;
let team: string;
let base: string;

// Servers of their own, on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  personal = await boris.personalWorkspace();
  team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

const ok = (res: { statusCode: number; body: string; json: () => any }) => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};

async function token(who: Client, workspaceIds: string[], readOnly = false) {
  return ok(await who.post("/api/tokens", { name: "Claude", workspaceIds, readOnly, expiresInDays: null })).token as string;
}

async function connect(bearer: string) {
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  return client;
}

async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: res.isError ?? false, text: res.content[0]!.text };
}

/** A call that must work. */
async function done(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = await call(client, name, args);
  expect(res.error, `${name}: ${res.text}`).toBe(false);
  return JSON.parse(res.text);
}

/** A call that must be refused; the text of the refusal. */
async function refused(client: McpClient, name: string, args: Record<string, unknown>) {
  const res = await call(client, name, args);
  expect(res.error, `${name}: ${res.text}`).toBe(true);
  return res.text;
}

const load = async (databaseId: string) => ok(await boris.get(`/api/databases/${databaseId}`)).database as DatabaseData;
const prop = (database: DatabaseData, name: string) => database.properties.find((p) => p.name === name)!;
const optionId = (p: DatabaseProperty, name: string) => p.config.options!.find((o) => o.name === name)!.id;

describe("building a tracker through MCP alone", () => {
  it("makes columns of every ordinary type, options, views and row templates, as the API then reads them", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", {
      spaceId: personal,
      title: "Projects",
      titleColumn: "Project",
      columns: [
        { name: "Key", type: "text" },
        { name: "State", type: "status", options: [{ name: "Planned", group: "todo" }, { name: "Active", group: "in_progress" }, { name: "Shipped", group: "done", color: "purple" }] },
        { name: "Lead", type: "person" },
        { name: "Start", type: "date" },
        { name: "Budget", type: "currency", currency: "CHF", decimals: 0 },
        { name: "Site", type: "url" },
        { name: "Contact", type: "email" },
        { name: "Phone", type: "phone" },
        { name: "Spec", type: "file" },
      ],
    });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      titleColumn: "Task",
      columns: [
        { name: "Status", type: "status" },
        { name: "Priority", type: "select", options: ["Low", "High", "Later"] },
        { name: "Labels", type: "multi_select", options: ["Web", "Api"] },
        { name: "Assignee", type: "person" },
        { name: "Due", type: "date", includeTime: true },
        { name: "Estimate", type: "number", decimals: 1 },
        { name: "Progress", type: "percent", showAs: "bar" },
        { name: "Done", type: "checkbox" },
        { name: "Project", type: "relation", targetDatabaseId: projects.id, otherSideName: "Items" },
        { name: "ID", type: "unique_id", prefix: "TASK" },
        { name: "Created", type: "created_time" },
        { name: "Edited", type: "last_edited_time" },
        { name: "Author", type: "created_by" },
        { name: "Editor", type: "last_edited_by" },
        { name: "Project key", type: "rollup", rollup: { relation: "Project", column: "Key" } },
        { name: "Double", type: "formula", formula: 'prop("Estimate") * 2', formulaFormat: "number" },
      ],
    });
    const total = await done(client, "add_column", {
      databaseId: projects.id,
      name: "Total estimate",
      type: "rollup",
      rollup: { relation: "Items", column: "Estimate", function: "sum" },
    });
    expect(total).toMatchObject({ type: "rollup", rollup: { relation: "Items", column: "Estimate", function: "sum" } });

    let database = await load(items.id);
    let other = await load(projects.id);
    expect(database.properties.map((p) => [p.name, p.type])).toEqual([
      ["Task", "title"],
      ["Status", "status"],
      ["Priority", "select"],
      ["Labels", "multi_select"],
      ["Assignee", "person"],
      ["Due", "date"],
      ["Estimate", "number"],
      ["Progress", "percent"],
      ["Done", "checkbox"],
      ["Project", "relation"],
      ["ID", "unique_id"],
      ["Created", "created_time"],
      ["Edited", "last_edited_time"],
      ["Author", "created_by"],
      ["Editor", "last_edited_by"],
      ["Project key", "rollup"],
      ["Double", "formula"],
    ]);
    expect(other.properties.map((p) => [p.name, p.type])).toEqual([
      ["Project", "title"],
      ["Key", "text"],
      ["State", "status"],
      ["Lead", "person"],
      ["Start", "date"],
      ["Budget", "currency"],
      ["Site", "url"],
      ["Contact", "email"],
      ["Phone", "phone"],
      ["Spec", "file"],
      ["Items", "relation"],
      ["Total estimate", "rollup"],
    ]);
    expect(prop(other, "State").config.options).toMatchObject([
      { name: "Planned", group: "todo", color: "gray" },
      { name: "Active", group: "in_progress", color: "blue" },
      { name: "Shipped", group: "done", color: "purple" },
    ]);
    expect(prop(other, "Budget").config).toEqual({ currency: "CHF", decimals: 0 });
    expect(prop(database, "Status").config.options!.map((o) => o.group)).toEqual(["todo", "in_progress", "done"]);
    expect(prop(database, "Due").config).toEqual({ includeTime: true });
    expect(prop(database, "Estimate").config).toEqual({ decimals: 1 });
    expect(prop(database, "Progress").config).toEqual({ decimals: 0, showAs: "bar" });
    expect(prop(database, "ID").config).toEqual({ prefix: "TASK" });
    expect(prop(database, "Project").config).toEqual({ databaseId: projects.id, twinPropertyId: prop(other, "Items").id });
    expect(prop(other, "Items").config).toEqual({ databaseId: items.id, twinPropertyId: prop(database, "Project").id });
    expect(prop(database, "Project key").config).toEqual({
      relationPropertyId: prop(database, "Project").id,
      targetPropertyId: prop(other, "Key").id,
      rollupFunction: "show_original",
    });
    expect(prop(database, "Double").config).toEqual({ expression: 'prop("Estimate") * 2', formulaFormat: "number" });

    // Options: added, renamed, recoloured, moved to another group, put in order, deleted.
    const priority = await done(client, "update_options", {
      databaseId: items.id,
      column: "priority",
      add: ["Urgent", { name: "Someday", color: "brown" }],
      change: [{ option: "low", name: "Minor", color: "green" }],
      order: ["Urgent", "High"],
      delete: ["Later"],
    });
    expect(priority.options).toEqual([
      { name: "Urgent", color: "yellow" },
      { name: "High", color: "orange" },
      { name: "Minor", color: "green" },
      { name: "Someday", color: "brown" },
    ]);
    await done(client, "update_options", { databaseId: items.id, column: "Status", add: [{ name: "Review", group: "todo" }] });
    const status = await done(client, "update_options", { databaseId: items.id, column: "Status", change: [{ option: "Review", group: "in_progress" }] });
    expect(status.options.map((o: { group: string }) => o.group)).toEqual(["todo", "in_progress", "in_progress", "done"]);

    // Who "me" is, for a preset and a filter.
    const people = await done(client, "list_people");
    const me = people.find((p: { me?: boolean }) => p.me);
    expect(me).toEqual({ id: await boris.id(), name: "Boris", me: true });

    const project = await done(client, "add_database_row", { databaseId: projects.id, values: { Project: "Website", Key: "WEB", State: "Active" } });
    await done(client, "create_row_template", {
      databaseId: items.id,
      title: "Task",
      icon: "✅",
      values: { status: "Review", Assignee: [me.id], Labels: ["Web"], Project: [project.id], Estimate: 2 },
      markdown: "## Steps",
      isDefault: true,
    });
    await done(client, "create_row_template", { databaseId: items.id, title: "Bug", values: { Priority: "High" } });
    await done(client, "update_row_template", { databaseId: items.id, template: "bug", title: "Defect", values: { Labels: ["Api"], Priority: null, Done: false } });
    await done(client, "create_row_template", { databaseId: items.id, title: "Spare" });
    await done(client, "delete_row_template", { databaseId: items.id, template: "Spare" });

    await done(client, "update_view", {
      databaseId: items.id,
      view: database.views[0]!.name,
      name: "All tasks",
      sorts: [{ column: "Due", direction: "desc" }, { column: "Task" }],
      columns: ["Status", "Assignee", "Project", "Due"],
      calculations: { Estimate: "sum" },
    });
    await done(client, "create_view", { databaseId: items.id, name: "Board", layout: "board", groupBy: "Status", subGroupBy: "Priority" });
    await done(client, "create_view", {
      databaseId: items.id,
      name: "Mine, open",
      filters: [
        { column: "Assignee", operator: "contains", value: "me" },
        { column: "Status", operator: "is_not", value: "done" },
        { column: "Priority", operator: "is", value: "Urgent" },
        { column: "Labels", operator: "contains", value: "api" },
        { column: "Project", operator: "contains", value: "Website" },
        { column: "Estimate", operator: "gte", value: "1" },
        { column: "Due", operator: "within", value: "next:2:week" },
        { column: "Done", operator: "unchecked" },
      ],
      filterMode: "or",
    });
    await done(client, "create_view", { databaseId: items.id, name: "Due dates", layout: "calendar", dateColumn: "Due", calendarMode: "week" });
    await done(client, "create_view", { databaseId: items.id, name: "Plan", layout: "timeline", dateColumn: "Due", timelineScale: "week" });
    await done(client, "create_view", { databaseId: items.id, name: "Cards", layout: "gallery", showPreview: false, cardSize: "large" });
    await done(client, "create_view", { databaseId: items.id, name: "Short list", layout: "list", copyOf: "Mine, open", filterMode: "and" });
    await done(client, "create_view", { databaseId: items.id, name: "Spare" });
    await done(client, "delete_view", { databaseId: items.id, view: "Spare" });

    database = await load(items.id);
    other = await load(projects.id);
    const [status_, assignee, priority_, labels, relation, estimate, due, done_] = ["Status", "Assignee", "Priority", "Labels", "Project", "Estimate", "Due", "Done"].map((name) =>
      prop(database, name),
    );
    const views = Object.fromEntries(database.views.map((v) => [v.name, v]));
    expect(database.views.map((v) => [v.name, v.type])).toEqual([
      ["All tasks", "table"],
      ["Board", "board"],
      ["Mine, open", "table"],
      ["Due dates", "calendar"],
      ["Plan", "timeline"],
      ["Cards", "gallery"],
      ["Short list", "list"],
    ]);
    expect(views["All tasks"]!.config.sorts).toEqual([
      { propertyId: due!.id, direction: "desc" },
      { propertyId: prop(database, "Task").id, direction: "asc" },
    ]);
    expect(views["All tasks"]!.config.columns!.filter((c) => !c.hidden).map((c) => c.propertyId)).toEqual([status_!.id, assignee!.id, relation!.id, due!.id]);
    expect(views["All tasks"]!.config.columns).toHaveLength(database.properties.length - 1);
    expect(views["All tasks"]!.config.calculations).toEqual({ [estimate!.id]: "sum" });
    expect(views.Board!.config).toMatchObject({ groupBy: status_!.id, subGroupBy: priority_!.id });
    const filters = [
      { propertyId: assignee!.id, operator: "contains", value: "me" },
      { propertyId: status_!.id, operator: "is_not", value: optionId(status_!, tIn("fr", "status.done")) },
      { propertyId: priority_!.id, operator: "is", value: optionId(priority_!, "Urgent") },
      { propertyId: labels!.id, operator: "contains", value: optionId(labels!, "Api") },
      { propertyId: relation!.id, operator: "contains", value: "Website" },
      { propertyId: estimate!.id, operator: "gte", value: 1 },
      { propertyId: due!.id, operator: "within", value: "next:2:week" },
      { propertyId: done_!.id, operator: "unchecked", value: null },
    ];
    expect(views["Mine, open"]!.config).toEqual({ filters, filterMode: "or", simpleFilters: [] });
    expect(views["Short list"]!.config).toEqual({ filters, filterMode: "and", simpleFilters: [] });
    expect(views["Due dates"]!.config).toEqual({ dateProperty: due!.id, calendarMode: "week" });
    expect(views.Plan!.config).toEqual({ dateProperty: due!.id, timelineScale: "week" });
    expect(views.Cards!.config).toEqual({ showPreview: false, cardSize: "large" });

    expect(database.templates.map((t) => [t.title, t.icon])).toEqual([
      ["Task", "✅"],
      ["Defect", null],
    ]);
    expect(database.defaultTemplateId).toBe(database.templates[0]!.id);
    const preset = ok(await boris.get(`/api/databases/${items.id}/rows/${database.templates[0]!.id}`)).row.values;
    expect(preset).toMatchObject({
      [status_!.id]: optionId(status_!, "Review"),
      [assignee!.id]: [me.id],
      [labels!.id]: [optionId(labels!, "Web")],
      [relation!.id]: [project.id],
      [estimate!.id]: 2,
    });
    expect(ok(await boris.get(`/api/pages/${database.templates[0]!.id}/content`)).markdown).toBe("## Steps");

    // A new row starts from the default template.
    const row = await done(client, "add_database_row", { databaseId: items.id, values: { Task: "Ship it" } });
    const found = await done(client, "query_database", { databaseId: items.id });
    expect(found.rows).toMatchObject([
      { id: row.id, values: { Status: "Review", Assignee: ["Boris"], Labels: ["Web"], Estimate: 2, "Project key": { kind: "list", values: ["WEB"] } } },
    ]);

    // What was made reads back by names, to check the work.
    const read = await done(client, "get_database", { databaseId: items.id });
    expect(read).toMatchObject({ title: "Items", role: "full", rowCount: 1 });
    expect(read.columns.find((c: { name: string }) => c.name === "Project")).toMatchObject({
      relation: { databaseId: projects.id, database: "Projects", otherSide: "Items" },
    });
    expect(read.columns.find((c: { name: string }) => c.name === "Project key")).toMatchObject({ rollup: { relation: "Project", column: "Key", function: "show_original" } });
    expect(read.views.find((v: { name: string }) => v.name === "Board")).toMatchObject({ layout: "board", groupBy: "Status", subGroupBy: "Priority" });
    expect(read.views.find((v: { name: string }) => v.name === "Mine, open").filters.slice(0, 3)).toEqual([
      { column: "Assignee", operator: "contains", value: "me" },
      { column: "Status", operator: "is_not", value: tIn("fr", "status.done") },
      { column: "Priority", operator: "is", value: "Urgent" },
    ]);
    expect(read.views[0]).toMatchObject({ columns: ["Status", "Assignee", "Project", "Due"], calculations: { Estimate: "sum" } });
    expect(read.templates).toMatchObject([
      { title: "Task", default: true, values: { Status: "Review", Assignee: ["Boris"], Labels: ["Web"], Estimate: 2 } },
      { title: "Defect", values: { Labels: ["Api"] } },
    ]);

    await done(client, "update_row_template", { databaseId: items.id, template: "Task", isDefault: false });
    expect((await load(items.id)).defaultTemplateId).toBeNull();
    await client.close();
  });

  it("says that an ID column counts by project, and gives the keys in rows and templates", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects", columns: [{ name: "Key", type: "text" }] });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      titleColumn: "Task",
      columns: [
        { name: "Project", type: "relation", targetDatabaseId: projects.id },
        { name: "ID", type: "unique_id", prefix: "TASK" },
      ],
    });
    const column = async (name: string) => (await done(client, "get_database", { databaseId: items.id })).columns.find((c: { name: string }) => c.name === name);
    expect(await column("ID")).toMatchObject({ prefix: "TASK" });
    const key = prop(await load(projects.id), "Key").id;
    const website = ok(await boris.post(`/api/databases/${projects.id}/rows`, { title: "Website", values: { [key]: "WEB" } })).row.id;
    const database = await load(items.id);
    const numberBy = { relationPropertyId: prop(database, "Project").id, keyPropertyId: key, prefix: "GEN" };
    ok(await boris.put(`/api/databases/${items.id}/properties/${prop(database, "ID").id}/meaning`, { numberBy }));
    const { prefix, numberPer } = await column("ID");
    expect([prefix, numberPer]).toEqual([undefined, { relation: "Project", keyFrom: "Key", prefixWithout: "GEN" }]);

    await done(client, "create_row_template", { databaseId: items.id, title: "Of the website", values: { Project: [website] } });
    await done(client, "add_database_row", { databaseId: items.id, values: { Task: "First", Project: [website] } });
    expect((await done(client, "query_database", { databaseId: items.id })).rows).toMatchObject([{ values: { ID: "WEB-1" } }]);
    // A template is no row: it has no key.
    const [template] = (await done(client, "get_database", { databaseId: items.id })).templates;
    expect(template.values).toMatchObject({ Project: [{ id: website, title: "Website" }] });
    expect(template.values).not.toHaveProperty("ID");
    await client.close();
  });

  it("leaves the columns with a condition to their condition, except those of a list it was given", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      titleColumn: "Task",
      columns: [
        { name: "Kind", type: "select", options: ["Bug", "Idea"] },
        { name: "Browser", type: "text" },
        { name: "Notes", type: "text" },
      ],
    });
    const url = `/api/databases/${items.id}`;
    const { database } = (await boris.get(url)).json() as { database: DatabaseData };
    const [kind, browser] = ["Kind", "Browser"].map((name) => database.properties.find((p) => p.name === name)!);
    const save = async (limited: boolean) => {
      const { version } = (await boris.get(`${url}/presentation`)).json();
      const properties = limited ? { [browser!.id]: { propertyId: kind!.id, isAnyOf: [kind!.config.options![0]!.id] } } : {};
      expect((await boris.put(`${url}/presentation`, { baseVersion: version, document: { format: 1, layouts: [], properties } })).statusCode).toBe(200);
    };
    const hidden = async () => {
      const { views } = ((await boris.get(url)).json() as { database: DatabaseData }).database;
      return Object.fromEntries(views.map(({ name, config }) => [name, !!config.columns?.find((c) => c.propertyId === browser!.id)?.hidden]));
    };
    await save(true);
    const [table] = database.views;
    const sorts = [{ column: "Notes" }];
    await done(client, "create_view", { databaseId: items.id, name: "Made", sorts });
    await done(client, "update_view", { databaseId: items.id, view: table!.id, sorts });
    for (const name of ["Listed", "Left out"]) await done(client, "create_view", { databaseId: items.id, name });
    await done(client, "update_view", { databaseId: items.id, view: "Listed", columns: ["Browser", "Notes"] });
    await done(client, "update_view", { databaseId: items.id, view: "Left out", columns: ["Notes"] });
    expect(await hidden()).toEqual({ [table!.name]: true, Made: true, Listed: false, "Left out": true });
    await save(true);
    expect(await hidden()).toEqual({ [table!.name]: true, Made: true, Listed: false, "Left out": true });
    await save(false);
    expect(await hidden()).toEqual({ [table!.name]: false, Made: false, Listed: false, "Left out": true });
    await client.close();
  });

  it("builds the small tracker of docs/MCP.md, call by call", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects", titleColumn: "Project", columns: [{ name: "Key", type: "text" }] });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      titleColumn: "Task",
      columns: [
        { name: "Status", type: "status", options: [{ name: "To do", group: "todo" }, { name: "Doing", group: "in_progress" }, { name: "Done", group: "done" }] },
        { name: "Assignee", type: "person" },
        { name: "Due", type: "date" },
        { name: "Project", type: "relation", targetDatabaseId: projects.id, otherSideName: "Items" },
        { name: "ID", type: "unique_id", prefix: "TASK" },
      ],
    });
    await done(client, "add_column", { databaseId: projects.id, name: "Item count", type: "rollup", rollup: { relation: "Items", column: "Status", function: "count_all" } });
    await done(client, "create_view", { databaseId: items.id, name: "Board", layout: "board", groupBy: "Status" });
    await done(client, "create_view", {
      databaseId: items.id,
      name: "My open items",
      filters: [
        { column: "Assignee", operator: "contains", value: "me" },
        { column: "Status", operator: "is_not", value: "Done" },
      ],
      sorts: [{ column: "Due" }],
      columns: ["Status", "Due", "Project"],
    });
    const me = (await done(client, "list_people")).find((p: { me?: boolean }) => p.me).id;
    const website = (await done(client, "add_database_row", { databaseId: projects.id, values: { Project: "Website", Key: "WEB" } })).id;
    await done(client, "create_row_template", {
      databaseId: items.id,
      title: "Task",
      isDefault: true,
      values: { Status: "To do", Assignee: [me], Project: [website] },
      markdown: "## Done when",
    });
    await done(client, "get_database", { databaseId: items.id });

    await done(client, "add_database_row", { databaseId: items.id, values: { Task: "First" } });
    const query = (await load(items.id)).views.find((v) => v.name === "My open items")!;
    const rows = (await done(client, "query_database", { databaseId: items.id, viewId: query.id })).rows;
    expect(rows).toMatchObject([{ title: "First", values: { Status: "To do", ID: "TASK-1" } }]);
    expect((await done(client, "query_database", { databaseId: projects.id })).rows).toMatchObject([{ values: { "Item count": { value: 1 } } }]);
    await client.close();
  });

  it("renames, retypes and deletes columns, keeping the settings it wasn't asked to change", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Price", type: "currency", currency: "CHF" },
        { name: "Note", type: "text" },
        { name: "Total", type: "formula", formula: 'prop("Price") * 2' },
      ],
    });
    await done(client, "add_database_row", { databaseId: items.id, values: { Note: "12" } });

    await done(client, "update_column", { databaseId: items.id, column: "Price", name: "Cost", decimals: 1 });
    let database = await load(items.id);
    expect(prop(database, "Cost").config).toEqual({ currency: "CHF", decimals: 1 });
    // Formulas follow the new name.
    expect(prop(database, "Total").config.expression).toBe('prop("Cost") * 2');
    await done(client, "update_column", { databaseId: items.id, column: "Total", formulaFormat: "currency", formula: 'prop("Cost") * 3' });
    database = await load(items.id);
    expect(prop(database, "Total").config).toEqual({ expression: 'prop("Cost") * 3', formulaFormat: "currency", currency: "EUR", decimals: 2 });
    await done(client, "update_column", { databaseId: items.id, column: "Cost", decimals: null });
    expect(prop(await load(items.id), "Cost").config).toEqual({ currency: "CHF" });

    const note = await done(client, "update_column", { databaseId: items.id, column: "Note", type: "number", decimals: 2 });
    expect(note).toMatchObject({ type: "number", decimals: 2 });
    database = await load(items.id);
    expect(database.rows[0]!.values[prop(database, "Note").id]).toBe(12);
    const select = await done(client, "update_column", { databaseId: items.id, column: "Note", type: "select" });
    expect(select.options).toMatchObject([{ name: "12" }]);

    await done(client, "delete_column", { databaseId: items.id, column: "Note" });
    expect((await load(items.id)).properties.map((p) => p.name)).toEqual([prop(database, database.properties[0]!.name).name, "Cost", "Total"]);
    await client.close();
  });

  it("names what it didn't find and what it can't do, and leaves nothing half-made", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Priority", type: "select", options: ["Low"] },
        { name: "When", type: "date" },
      ],
    });
    const at = { databaseId: items.id };
    await done(client, "create_row_template", { ...at, title: "Task" });
    const before = await load(items.id);
    const says = async (tool: string, args: Record<string, unknown>, ...parts: string[]) => {
      const text = await refused(client, tool, { ...at, ...args });
      for (const part of parts) expect(text).toContain(part);
    };
    await says("update_column", { column: "Priorty", name: "x" }, 'No column "Priorty"', '"Priority"');
    await says("update_column", { column: "Priority", name: "when" }, 'already a column named "when"');
    await says("update_column", { column: before.properties[0]!.name, type: "text" }, "(title) can't become text");
    await says("update_column", { column: "Priority", type: "relation" }, "(select) can't become relation");
    await says("update_column", { column: "When", currency: "EUR" }, '"currency" doesn\'t apply to a date column');
    await says("update_column", { column: "When" }, "Nothing to change");
    await says("delete_column", { column: before.properties[0]!.name }, "titre");
    await says("add_column", { name: "Priority", type: "text" }, "already a column");
    await says("add_column", { name: "Bad", type: "formula", formula: 'prop("Nope")' }, 'Column "Bad"', "Nope");
    await says("add_column", { name: "Stage", type: "status", options: ["Open"] }, "needs a group");
    await says("add_column", { name: "Roll", type: "rollup", rollup: { relation: "When", column: "x" } }, "isn't a relation column");
    await says("add_column", { name: "Link", type: "relation" }, 'Column "Link"');
    await says("update_options", { column: "Priority", delete: ["High"] }, 'No option "High"', '"Low"');
    await says("update_options", { column: "Priority", add: ["low"] }, "Two options");
    await says("update_options", { column: "When", add: ["x"] }, "has no options");
    await says("create_view", { name: "Board", layout: "board", groupBy: "Nope" }, 'No column "Nope"');
    await says("create_view", { name: "V", filters: [{ column: "Priority", operator: "is", value: "High" }] }, 'No option "High"');
    await says("create_view", { name: "V", filters: [{ column: "Priority", operator: "contains", value: "Low" }] }, "Use one of: is, is_not");
    await says("create_view", { name: "V", filters: [{ column: "When", operator: "before", value: "soon" }] }, "a date as");
    await says("create_view", { name: "V", filters: [{ column: "When", operator: "before" }] }, "needs a value");
    await says("create_view", { name: "V", subGroupBy: "Priority" }, "Only a board");
    await says("create_view", { name: "V", filters: [{ column: "$blocked", operator: "checked" }] }, "needs a database with dependencies");
    await says("update_view", { view: "Nope", name: "x" }, 'No view "Nope"');
    await says("update_view", { view: before.views[0]!.name }, "Nothing to change");
    await says("delete_view", { view: before.views[0]!.name }, `View "${before.views[0]!.name}"`);
    await says("create_row_template", { title: "x", values: { Nope: 1 } }, 'No column "Nope"');
    await says("create_row_template", { title: "x", values: { Priority: "High" } }, 'No option of "Priority" "High"', '"Low"');
    // Refused by the server while the template is filled: the empty one goes away again.
    await says("create_row_template", { title: "x", values: { When: "tomorrow" } }, 'Template "x"', "When");
    await says("update_row_template", { template: "Nope", title: "y" }, 'No row template "Nope"', '"Task"');
    await says("delete_row_template", { template: "Nope" }, 'No row template "Nope"');
    const after = await load(items.id);
    expect([after.properties, after.views, after.templates]).toEqual([before.properties, before.views, before.templates]);

    const pages = async () => ok(await boris.get(`/api/workspaces/${personal}/pages`)).pages.length;
    const count = await pages();
    const half = await refused(client, "create_database", { spaceId: personal, title: "Half", columns: [{ name: "A", type: "text" }, { name: "A", type: "text" }] });
    expect(half).toContain("The database wasn't created.");
    expect(await pages()).toBe(count);
    await client.close();
  });

  it("keeps what a column means through a rename and through a change of its options", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Who", type: "person" },
        { name: "Priority", type: "select", options: ["Low", "High"] },
      ],
    });
    const meaning = async (name: string, change: object) =>
      ok(await boris.put(`/api/databases/${items.id}/properties/${prop(await load(items.id), name).id}/meaning`, change));
    await meaning("Who", { single: true, meaning: ["task.assignee"] });
    await meaning("Priority", { meaning: ["tracker.priority"] });

    await done(client, "update_column", { databaseId: items.id, column: "Who", name: "Assignee" });
    await done(client, "update_column", { databaseId: items.id, column: "Priority", name: "Importance" });
    await done(client, "update_options", { databaseId: items.id, column: "Importance", add: ["Urgent"], change: [{ option: "Low", name: "Minor" }] });
    const database = await load(items.id);
    expect(prop(database, "Assignee").config).toMatchObject({ single: true, meaning: ["task.assignee"] });
    expect(prop(database, "Importance").config).toMatchObject({ meaning: ["tracker.priority"] });
    const read = await done(client, "get_database", { databaseId: items.id });
    expect(read.columns[1]).toMatchObject({ name: "Assignee", oneEntryOnly: true, meaning: ["task.assignee"] });
    await client.close();
  });

  it("takes back the other side of a relation with a database it couldn't make, so that the corrected call works", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects" });
    const before = await load(projects.id);
    const items = (formula: string) => ({
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Estimate", type: "number" },
        { name: "Project", type: "relation", targetDatabaseId: projects.id, otherSideName: "Items" },
        { name: "Double", type: "formula", formula },
      ],
    });
    expect(await refused(client, "create_database", items('prop("Estimat") * 2'))).toContain('Column "Double"');
    expect((await load(projects.id)).properties).toEqual(before.properties);
    await done(client, "create_database", items('prop("Estimate") * 2'));
    expect(prop(await load(projects.id), "Items").type).toBe("relation");
    await client.close();
  });

  it("makes the calls on one database take turns: none undoes another", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", { spaceId: personal, title: "Items", columns: [{ name: "Tag", type: "select", options: ["A"] }] });
    await Promise.all(["X", "Y", "Z"].map((name) => done(client, "update_options", { databaseId: items.id, column: "Tag", add: [name] })));
    expect(prop(await load(items.id), "Tag").config.options!.map((o) => o.name).sort()).toEqual(["A", "X", "Y", "Z"]);
    await client.close();
  });

  it("asks before it ends what Nibloft uses a column for, and says what that is", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Who", type: "person" },
        { name: "Due", type: "date" },
        { name: "Stage", type: "status" },
        { name: "Note", type: "text" },
      ],
    });
    const idOf = async (name: string) => prop(await load(items.id), name).id;
    ok(await boris.put(`/api/databases/${items.id}/properties/${await idOf("Who")}/meaning`, { single: true }));
    ok(await boris.put(`/api/databases/${items.id}/task-columns`, { status: await idOf("Stage"), assignee: await idOf("Who"), due: await idOf("Due") }));
    const before = await load(items.id);
    const { columns } = await done(client, "get_database", { databaseId: items.id });
    expect(columns.flatMap((c: { name: string; meaning?: string[] }) => (c.meaning ? [[c.name, c.meaning]] : []))).toEqual([
      ["Who", ["task.assignee"]],
      ["Due", ["task.due"]],
      ["Stage", ["task.status"]],
    ]);

    const retype = { databaseId: items.id, column: "Who", type: "text" };
    const asked = await refused(client, "update_column", retype);
    expect(asked).toContain(tIn("en", "property.oneEntryEnds"));
    expect(asked).toContain(tIn("en", "taskList.ends.assignee"));
    expect(asked).toContain('"confirm": true');
    const deletion = { databaseId: items.id, column: "Due" };
    expect(await refused(client, "delete_column", deletion)).toContain(tIn("en", "taskList.ends.due"));
    expect((await load(items.id)).properties).toEqual(before.properties);

    await done(client, "update_column", { ...retype, confirm: true });
    await done(client, "delete_column", { ...deletion, confirm: true });
    // A column Nibloft doesn't use needs no confirmation.
    await done(client, "update_column", { databaseId: items.id, column: "Note", type: "url" });
    await done(client, "delete_column", { databaseId: items.id, column: "Note" });
    const database = await load(items.id);
    expect(prop(database, "Who")).toMatchObject({ type: "text" });
    expect(prop(database, "Who").config.meaning).toBeUndefined();
    expect(database.properties.map((p) => p.name)).not.toContain("Due");
    await client.close();
  });

  it("shows the rows of a filter set in the app on exactly these rows", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects", titleColumn: "Name" });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [{ name: "Project", type: "relation", targetDatabaseId: projects.id }],
    });
    const rowId = (await done(client, "add_database_row", { databaseId: projects.id, values: { Name: "Website" } })).id;
    const { database } = (await boris.get(`/api/databases/${items.id}`)).json();
    const propertyId = database.properties.find((p: { name: string }) => p.name === "Project").id;
    const saved = await boris.patch(`/api/databases/${items.id}/views/${database.views[0].id}`, {
      config: { filters: [{ propertyId, operator: "contains", rowIds: [rowId] }] },
    });
    expect(saved.statusCode).toBe(200);

    const { views } = await done(client, "get_database", { databaseId: items.id });
    expect(views[0].filters).toEqual([{ column: "Project", operator: "contains", rows: [{ id: rowId, title: "Website" }] }]);
    // A change of something else keeps it.
    const changed = await done(client, "update_view", { databaseId: items.id, view: views[0].name, name: "Of the website" });
    expect(changed.filters).toEqual(views[0].filters);
    await client.close();
  });

  it("takes a filter on exactly these rows as get_database shows it, and refuses what it can't understand", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects", titleColumn: "Name" });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      titleColumn: "Name",
      columns: [
        { name: "Project", type: "relation", targetDatabaseId: projects.id },
        { name: "Note", type: "text" },
      ],
    });
    const databaseId = items.id;
    // Two with the same name, and one that contains it.
    const ids: string[] = [];
    for (const Name of ["Web", "Web", "Website"]) ids.push((await done(client, "add_database_row", { databaseId: projects.id, values: { Name } })).id);
    for (const [i, id] of ids.entries()) await done(client, "add_database_row", { databaseId, values: { Name: `Item ${i}`, Project: [id] } });
    await done(client, "add_database_row", { databaseId, values: { Name: "None" } });
    const found = async (args: object) => (await done(client, "query_database", { databaseId, ...args })).rows.map((row: { title: string }) => row.title);
    const filtersOf = async (name: string) => (await done(client, "get_database", { databaseId })).views.find((v: { name: string }) => v.name === name).filters;

    const rows = [{ id: ids[0]! }];
    await done(client, "create_view", { databaseId, name: "Exact", filters: [{ column: "Project", operator: "contains", rows }] });
    await done(client, "create_view", { databaseId, name: "Others", filters: [{ column: "Note", operator: "is_empty" }] });
    await done(client, "update_view", { databaseId, view: "Others", filters: [{ column: "project", operator: "not_contains", rows }] });
    for (const [name, operator, expected] of [
      ["Exact", "contains", ["Item 0"]],
      ["Others", "not_contains", ["Item 1", "Item 2", "None"]],
    ] as const) {
      const filters = await filtersOf(name);
      expect(filters).toEqual([{ column: "Project", operator, rows: [{ id: ids[0], title: "Web" }] }]);
      expect(await found({ filters })).toEqual(expected);
      const { views } = await load(databaseId);
      const view = views.find((v) => v.name === name)!;
      expect(view.config.filters).toEqual([{ propertyId: expect.any(String), operator, rowIds: [ids[0]] }]);
      expect(await found({ viewId: view.id })).toEqual(expected);
      // Written back as it was read.
      expect((await done(client, "update_view", { databaseId, view: name, filters })).filters).toEqual(filters);
    }

    const before = (await load(databaseId)).views;
    for (const filter of [
      { column: "Note", operator: "contains", rows },
      { column: "Nothing", operator: "contains", rows },
      { column: "Project", operator: "is_empty", rows },
      { column: "Project", operator: "contains", rows, value: "Web" },
      { column: "Project", operator: "contains", rows: [] },
      { column: "Project", operator: "contains", rows: [{ title: "Web" }] },
      { column: "Project", operator: "contains", rows: ids[0] },
      { column: "Project", operator: "contains", rowIds: [ids[0]] },
    ])
      for (const [tool, args] of [
        ["query_database", {}],
        ["create_view", { name: "Not understood" }],
        ["update_view", { view: "Exact" }],
      ] as const)
        await refused(client, tool, { databaseId, ...args, filters: [filter] });
    expect((await load(databaseId)).views).toEqual(before);
    await client.close();
  });

  it("says and sets which linked rows a board has columns for, and refuses what it can't", async () => {
    const client = await connect(await token(boris, [personal]));
    const sprints = await done(client, "create_database", {
      spaceId: personal,
      title: "Sprints",
      titleColumn: "Name",
      columns: [{ name: "State", type: "select", options: ["Open", "Closed"] }],
    });
    const { id: databaseId } = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [
        { name: "Sprint", type: "relation", targetDatabaseId: sprints.id },
        { name: "Note", type: "text" },
      ],
    });
    const open = { filters: [{ column: "State", operator: "is", value: "Open" }] };
    const board = await done(client, "create_view", { databaseId, name: "Board", layout: "board", groupBy: "Sprint", relatedGroups: open });
    expect(board).toMatchObject({ groupBy: "Sprint", relatedGroups: open });
    const stored = async () => (await load(databaseId)).views.find(({ name }) => name === "Board")!.config;
    const state = prop(await load(sprints.id), "State");
    expect(await stored()).toMatchObject({ relatedGroups: { filters: [{ propertyId: state.id, operator: "is", value: optionId(state, "Open") }] } });
    // Read and written back, it stays what it is; a change to something else leaves it.
    const read = (await done(client, "get_database", { databaseId })).views.find((v: { name: string }) => v.name === "Board");
    expect((await done(client, "update_view", { databaseId, view: "Board", relatedGroups: read.relatedGroups })).relatedGroups).toEqual(open);
    expect((await done(client, "update_view", { databaseId, view: "Board", name: "Board" })).relatedGroups).toEqual(open);
    expect((await done(client, "update_view", { databaseId, view: "Board", relatedGroups: "used" })).relatedGroups).toBe("used");

    const before = await stored();
    for (const [args, says] of [
      [{ relatedSubGroups: "all" }, "goes with a relation column as subGroupBy"],
      [{ groupBy: "Note", relatedGroups: "all" }, "goes with a relation column as groupBy"],
      [{ relatedGroups: { filters: [{ column: "Note", operator: "is_empty" }] } }, 'No column "Note"'],
      [{ relatedGroups: { filters: [{ column: "$blocked", operator: "checked" }] } }, "can't be filtered on"],
      [{ layout: "table", relatedGroups: "all" }, "Only a board"],
      [{ relatedGroups: { filters: [] } }, ""],
      [{ relatedGroups: "some" }, ""],
    ] as const)
      expect(await refused(client, "update_view", { databaseId, view: "Board", ...args })).toContain(says);
    expect(await stored()).toEqual(before);
    // With another grouping it is gone. Grouped by another database anew, a board has a column for each of its rows.
    expect(await done(client, "update_view", { databaseId, view: "Board", groupBy: "Note" })).not.toHaveProperty("relatedGroups");
    expect(await stored()).not.toHaveProperty("relatedGroups");
    expect(await done(client, "update_view", { databaseId, view: "Board", groupBy: "Sprint" })).toMatchObject({ relatedGroups: "all" });
    const list = await done(client, "create_view", { databaseId, name: "List", layout: "table", groupBy: "Sprint" });
    expect(list).not.toHaveProperty("relatedGroups");
    await client.close();
  });

  it("says that a relation filter takes a title when it is given a row's id", async () => {
    const client = await connect(await token(boris, [personal]));
    const projects = await done(client, "create_database", { spaceId: personal, title: "Projects", titleColumn: "Name" });
    const items = await done(client, "create_database", {
      spaceId: personal,
      title: "Items",
      columns: [{ name: "Project", type: "relation", targetDatabaseId: projects.id }],
    });
    const linked = (await done(client, "add_database_row", { databaseId: projects.id, values: { Name: "Website" } })).id;
    const unlinked = (await done(client, "add_database_row", { databaseId: projects.id, values: { Name: "Shop" } })).id;
    await done(client, "add_database_row", { databaseId: items.id, values: { Project: [linked] } });

    const filter = (value: string) => ({ filters: [{ column: "project", operator: "contains", value }] });
    for (const [rowId, title] of [
      [linked, "Website"],
      [unlinked, "Shop"],
    ]) {
      for (const [tool, args] of [
        ["create_view", { name: "By id" }],
        ["query_database", {}],
      ] as const) {
        const text = await refused(client, tool, { databaseId: items.id, ...args, ...filter(rowId!) });
        expect(text).toContain("compared with titles");
        expect(text).toContain(`"${title}"`);
      }
    }
    expect((await load(items.id)).views.map((v) => v.name)).not.toContain("By id");
    expect((await done(client, "query_database", { databaseId: items.id, ...filter("Website") })).rows).toHaveLength(1);
    await done(client, "create_view", { databaseId: items.id, name: "Website", ...filter("Website") });
    await client.close();
  });

  it("makes, reads and queries a view of blocked rows", async () => {
    const client = await connect(await token(boris, [personal]));
    const items = await done(client, "create_database", { spaceId: personal, title: "Items", columns: [{ name: "Ready", type: "checkbox" }] });
    const { properties } = ok(await boris.put(`/api/databases/${items.id}/structure`, { dependencies: true }));
    const { name } = (properties as DatabaseProperty[]).find((p) => p.config.role === "blockedBy")!;
    const title = (await load(items.id)).properties[0]!.name;
    const add = async (values: object) => (await done(client, "add_database_row", { databaseId: items.id, values })).id;
    const first = await add({ [title]: "First" });
    await add({ [title]: "Second", [name]: [first] });
    const filters = [{ column: "$blocked", operator: "checked" }];
    expect((await done(client, "create_view", { databaseId: items.id, name: "Waiting", filters })).filters).toEqual(filters);
    const view = (await done(client, "get_database", { databaseId: items.id })).views.find((v: { name: string }) => v.name === "Waiting");
    expect(view.filters).toEqual(filters);
    const titles = async (query: object) => (await done(client, "query_database", { databaseId: items.id, ...query })).rows.map((r: { title: string }) => r.title);
    expect(await titles({ viewId: view.id })).toEqual(["Second"]);
    expect(await titles({ filters: [{ column: "$blocked", operator: "unchecked" }] })).toEqual(["First"]);
    await done(client, "update_database_row", { databaseId: items.id, rowId: first, values: { Ready: true } });
    expect(await titles({ viewId: view.id })).toEqual([]);
    const unchecked = [{ column: "$blocked", operator: "unchecked" }];
    expect((await done(client, "update_view", { databaseId: items.id, view: "Waiting", filters: unchecked })).filters).toEqual(unchecked);
    expect(await titles({ viewId: view.id })).toEqual(["First", "Second"]);
    const wrong = async (part: object) => {
      const filters = [{ column: "$blocked", operator: "checked", ...part }];
      const answers = [refused(client, "create_view", { databaseId: items.id, name: "V", filters }), refused(client, "update_view", { databaseId: items.id, view: "Waiting", filters })];
      return (await Promise.all([...answers, refused(client, "query_database", { databaseId: items.id, filters })])).join("\n");
    };
    expect((await wrong({ operator: "is", value: "x" })).match(/use one of checked, unchecked/g)).toHaveLength(3);
    expect((await wrong({ rows: [{ id: first }] })).match(/takes no rows/g)).toHaveLength(3);
    expect((await wrong({ by: "First" })).match(/"by"/g)?.length).toBeGreaterThanOrEqual(3);
    expect((await load(items.id)).views.find((v) => v.name === "Waiting")!.config.filters).toEqual([{ propertyId: "$blocked", operator: "unchecked", value: null }]);
    await client.close();
  });
});

describe("who may shape a database through MCP", () => {
  let ada: Client;
  let bearer: string;
  let elsewhere: string;
  let items: string;
  let projects: string;
  let templateId: string;
  let rowId: string;

  beforeEach(async () => {
    const owner = await connect(await token(boris, [team]));
    projects = (await done(owner, "create_database", { spaceId: team, title: "Projects", columns: [{ name: "Key", type: "text" }] })).id;
    items = (
      await done(owner, "create_database", {
        spaceId: team,
        title: "Items",
        columns: [
          { name: "Priority", type: "select", options: ["Low"] },
          { name: "Project", type: "relation", targetDatabaseId: projects },
        ],
      })
    ).id;
    await done(owner, "create_view", { databaseId: items, name: "Second" });
    templateId = (await done(owner, "create_row_template", { databaseId: items, title: "Task" })).id;
    rowId = (await done(owner, "add_database_row", { databaseId: items, values: {} })).id;
    await owner.close();
    // Ada makes a token while a member of the team, then leaves it: what is shared with them is all they reach.
    ada = await inviteUser(app, boris, { name: "Ada", email: "ada@example.com", password: "ada-passphrase" });
    ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await ada.id(), role: "editor" }));
    bearer = await token(ada, [team]);
    ok(await boris.delete(`/api/workspaces/${team}/members/${await ada.id()}`));
    elsewhere = await token(boris, [personal]);
  });

  const share = async (pageId: string, role: string) => ok(await boris.put(`/api/pages/${pageId}/shares`, { userId: await ada.id(), role }));

  const writes: Record<string, () => Record<string, unknown>> = {
    add_column: () => ({ databaseId: items, name: "New", type: "text" }),
    update_column: () => ({ databaseId: items, column: "Priority", name: "Renamed" }),
    update_options: () => ({ databaseId: items, column: "Priority", add: ["High"] }),
    delete_column: () => ({ databaseId: items, column: "Priority" }),
    create_view: () => ({ databaseId: items, name: "Third", layout: "board" }),
    update_view: () => ({ databaseId: items, view: "Second", name: "Renamed" }),
    delete_view: () => ({ databaseId: items, view: "Second" }),
    create_row_template: () => ({ databaseId: items, title: "Another" }),
    update_row_template: () => ({ databaseId: items, template: "Task", values: { Priority: "Low" }, title: "Renamed", isDefault: true }),
    delete_row_template: () => ({ databaseId: items, template: "Task" }),
  };

  const state = async () => {
    const database = await load(items);
    return JSON.stringify([database.properties, database.views, database.templates, database.defaultTemplateId, database.rows.length]);
  };

  const unknownName: Record<string, Record<string, unknown>> = {
    add_column: { type: "rollup", rollup: { relation: "Nope", column: "Key" } },
    update_column: { column: "Nope" },
    update_options: { column: "Nope" },
    delete_column: { column: "Nope" },
    create_view: { groupBy: "Nope" },
    update_view: { view: "Nope" },
    delete_view: { view: "Nope" },
    create_row_template: { values: { Nope: "x" } },
    update_row_template: { template: "Nope" },
    delete_row_template: { template: "Nope" },
  };

  it.each(Object.keys(writes))(
    "%s: needs a role on the whole database, within the token's spaces, and names it knows",
    async (tool) => {
      const before = await state();
      const args = writes[tool]!();
      const notFound = [tIn("fr", "error.notFound"), tIn("en", "error.notFound")];
      const refusedAs = async (bearerToken: string, persona: string) => {
        const client = await connect(bearerToken);
        const text = await refused(client, tool, args);
        expect(notFound.some((message) => text.includes(message)), `${persona}: ${text}`).toBe(true);
        expect(await state(), persona).toBe(before);
        await client.close();
      };
      await refusedAs(elsewhere, "a token of another space");
      await refusedAs(bearer, "no role");
      await share(rowId, "editor");
      await refusedAs(bearer, "one shared row");
      // The template is a page of its own: a share of it doesn't open the database's setup.
      await share(templateId, "editor");
      await refusedAs(bearer, "a shared template");
      await share(items, "viewer");
      await refusedAs(bearer, "a viewer");
      await share(items, "commenter");
      await refusedAs(bearer, "a commenter");

      const owner = await connect(await token(boris, [team]));
      expect(await refused(owner, tool, { ...args, ...unknownName[tool] })).toContain('"Nope"');
      expect(await state()).toBe(before);
      // And with an editor's role, it works.
      await share(items, "editor");
      await share(projects, "viewer");
      const editor = await connect(bearer);
      await done(editor, tool, args);
      expect(await state()).not.toBe(before);
      await owner.close();
      await editor.close();
    },
  );

  it("get_database: reads with a viewer's role, and nothing without one", async () => {
    for (const [who, pageId] of [
      [elsewhere, null],
      [bearer, null],
      [bearer, rowId],
      [bearer, templateId],
    ] as const) {
      if (pageId) await share(pageId, "editor");
      const client = await connect(who);
      await refused(client, "get_database", { databaseId: items });
      await client.close();
    }
    await share(items, "viewer");
    const client = await connect(bearer);
    const read = await done(client, "get_database", { databaseId: items });
    expect(read).toMatchObject({ role: "viewer", templates: [{ title: "Task" }] });
    // The database a relation links to isn't told of without a role on it.
    expect(read.columns.find((c: { name: string }) => c.name === "Project").relation).toEqual({ database: "unavailable" });
    expect(JSON.stringify(read)).not.toContain(projects);
    await client.close();
  });

  it("points a relation or a rollup only to a database the caller has a role on", async () => {
    await share(items, "editor");
    const client = await connect(bearer);
    const link = { databaseId: items, name: "Other", type: "relation", targetDatabaseId: projects };
    await refused(client, "add_column", link);
    const rollup = { databaseId: items, name: "Keys", type: "rollup", rollup: { relation: "Project", column: "Key" } };
    expect(await refused(client, "add_column", rollup)).toContain('The database that "Project" links to');
    await refused(client, "create_database", { spaceId: team, title: "Mine", columns: [{ name: "Link", type: "relation", targetDatabaseId: items }] });
    // The other side is a column of the linked database: that takes an editor there.
    await share(projects, "viewer");
    await refused(client, "add_column", { ...link, twoWay: true });
    await done(client, "add_column", link);
    await done(client, "add_column", rollup);
    await client.close();
  });

  it("create_database: not in a space the caller has no role in, nor outside the token's spaces", async () => {
    for (const bearerToken of [bearer, elsewhere]) {
      const client = await connect(bearerToken);
      await refused(client, "create_database", { spaceId: team, title: "No", columns: [{ name: "A", type: "text" }] });
      await client.close();
    }
  });

  it("create_database: what couldn't be made whole stays, both sides, for whoever may not trash it", async () => {
    const page = ok(await boris.post("/api/pages", { workspaceId: team, title: "Room" })).page.id;
    await share(page, "editor");
    await share(projects, "editor");
    const client = await connect(bearer);
    const text = await refused(client, "create_database", {
      spaceId: team,
      parentId: page,
      title: "Mine",
      columns: [
        { name: "Project", type: "relation", targetDatabaseId: projects, otherSideName: "Mine" },
        { name: "Broken", type: "formula", formula: 'prop("Nope")' },
      ],
    });
    expect(text).toContain("was made without all columns");
    const made = /database (\S+) was made/.exec(text)![1]!;
    expect((await load(made)).properties.map((p) => p.name)).toContain("Project");
    expect(prop(await load(projects), "Mine").config.databaseId).toBe(made);
    await client.close();
  });

  it("sets a rollup up over a database only for who has a role on it, also through the API", async () => {
    await share(items, "editor");
    const database = await load(items);
    const relationPropertyId = prop(database, "Project").id;
    const other = await load(projects);
    const key = prop(other, "Key").id;
    const rollup = (targetPropertyId: string) => ({ name: "Keys", type: "rollup", config: { relationPropertyId, targetPropertyId } });
    // A column that exists and one that doesn't are answered alike.
    for (const target of [key, "nothing"]) expect((await ada.post(`/api/databases/${items}/properties`, rollup(target))).statusCode).toBe(404);
    expect(prop(await load(items), "Keys")).toBeUndefined();

    ok(await boris.post(`/api/databases/${items}/properties`, rollup(key)));
    const at = `/api/databases/${items}/properties/${prop(await load(items), "Keys").id}`;
    const config = (targetPropertyId: string, rollupFunction: string) => ({ config: { relationPropertyId, targetPropertyId, rollupFunction } });
    // What it reads stays: its name and function are an editor's to change.
    ok(await ada.patch(at, { name: "Project keys" }));
    ok(await ada.patch(at, config(key, "count_all")));
    expect((await ada.patch(at, config(other.properties[0]!.id, "count_all"))).statusCode).toBe(404);
    ok(await boris.patch(at, config(other.properties[0]!.id, "count_all")));
  });

  it("leaves a locked database as it is", async () => {
    ok(await boris.patch(`/api/pages/${items}`, { locked: true }));
    const client = await connect(await token(boris, [team]));
    const before = await state();
    for (const [tool, args] of Object.entries(writes)) {
      const text = await refused(client, tool, args());
      expect([tIn("fr", "error.databaseLocked"), tIn("en", "error.databaseLocked")].some((m) => text.includes(m)), `${tool}: ${text}`).toBe(true);
    }
    expect(await state()).toBe(before);
    await client.close();
  });

  it("gives a read-only token get_database and list_people only", async () => {
    const client = await connect(await token(boris, [team], true));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_database", "list_people"]));
    for (const tool of ["create_database", ...Object.keys(writes)]) expect(names).not.toContain(tool);
    await client.close();
  });
});
