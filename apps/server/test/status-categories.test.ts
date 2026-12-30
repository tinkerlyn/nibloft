import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  applyView,
  dependencyProps,
  subItemProps,
  subItemsOf,
  type DatabaseData,
  type SelectOption,
  type StatusGroup,
  type ViewConfig,
  type ViewFilter,
} from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseProperties, pagePermissions } from "../src/db/schema.js";
import { statusGroups } from "../src/notion/importer.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { collect, deviceDatabase } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** Statuses in five categories: "Cancelled" closes an item without having it count as done, and "Backlog" comes before "To do". */
let app: FastifyInstance;
let owner: Client;
let ws: string;
let db: DatabaseData;
let status: string;
let title: string;
const row = {} as Record<"idea" | "plan" | "work" | "shipped" | "dropped" | "none", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const option = (id: string, group: StatusGroup, name = id): SelectOption => ({ id, name, color: "gray", group });
const five = [
  option("later", "backlog", "Later"),
  option("open", "todo", "Open"),
  option("doing", "in_progress", "Doing"),
  option("shipped", "done", "Shipped"),
  option("dropped", "cancelled", "Dropped"),
];
const read = async (client = owner): Promise<DatabaseData> => ok(await client.get(`/api/databases/${db.id}`)).database;
const stored = () =>
  app.db
    .select()
    .from(databaseProperties)
    .where(and(eq(databaseProperties.id, status), eq(databaseProperties.databaseId, db.id)))
    .get()!.config.options as SelectOption[];
const setOptions = (options: SelectOption[], client = owner) =>
  client.patch(`/api/databases/${db.id}/properties/${status}`, { config: { options }, optionsBefore: five });
const add = async (name: string, state: string | null, values = {}): Promise<string> =>
  ok(await owner.post(`/api/databases/${db.id}/rows`, { title: name, values: { [status]: state, ...values } })).row.id;
const save = async (config: ViewConfig) => ok(await owner.patch(`/api/databases/${db.id}/views/${db.views[0]!.id}`, { config }));
const on = (operator: "is" | "is_not", ...categories: StatusGroup[]): ViewFilter => ({ propertyId: status, operator, categories });

/** A command's id: a UUID of version 7. */
const uuid = () => {
  const hex = Date.now().toString(16).padStart(12, "0") + "7" + randomBytes(2).toString("hex").slice(1) + "8" + randomBytes(8).toString("hex").slice(1);
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ws = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  db = ok(await owner.post("/api/databases", { workspaceId: ws, title: "Items" })).database;
  title = db.properties[0]!.id;
  status = ok(await owner.post(`/api/databases/${db.id}/properties`, { name: "Status", type: "status", config: { options: five } })).property.id;
  row.idea = await add("Idea", "later");
  row.plan = await add("Plan", "open");
  row.work = await add("Work", "doing");
  row.shipped = await add("Ready", "shipped");
  row.dropped = await add("Not wanted", "dropped");
  row.none = await add("Nothing yet", null);
});
afterEach(() => app.close());

describe("the options of a status column", () => {
  it("keep each of the five categories, in their order, and a new column starts with the three it always had", async () => {
    expect(stored()).toEqual(five);
    ok(await setOptions([...five].reverse()));
    expect(stored()).toEqual(five);
    ok(await setOptions(five.map((one) => (one.id === "open" ? { ...one, group: "cancelled" } : one))));
    expect(stored().map(({ id }) => id)).toEqual(["later", "doing", "shipped", "open", "dropped"]);
    expect((await setOptions([{ ...five[0]!, group: "finished" as StatusGroup }])).statusCode).toBe(400);
    const { property } = ok(await owner.post(`/api/databases/${db.id}/properties`, { name: "Progress", type: "status" }));
    expect(property.config.options.map(({ id, group }: SelectOption) => [id, group])).toEqual([
      ["not_started", "todo"],
      ["in_progress", "in_progress"],
      ["done", "done"],
    ]);
  });

  it("change their category with a role on the whole database, and not with one on some of its items", async () => {
    const wanted = five.map((one) => (one.id === "dropped" ? { ...one, group: "done" as const } : one));
    const nina = await inviteUser(app, owner, { name: "Nina", email: "nina@example.com", password: "motdepasse-nina", locale: "en" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: row.work, userId: await nina.id(), role: "full" })
      .run();
    for (const partial of [true, false]) {
      usePartialDatabases(partial);
      const answer = await setOptions(wanted, nina);
      expect([403, 404], answer.body).toContain(answer.statusCode);
      expect(stored()).toEqual(five);
    }
    usePartialDatabases();
    // Nor from an iPad, whose copy has the column.
    const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
    const copy = await collect(deviceDatabase(app, headers), { databaseId: db.id, rowId: row.work });
    expect(JSON.stringify([...copy.frames])).toContain('"group":"cancelled"');
    const { incarnation } = ok(await app.inject({ url: "/api/mobile/v1/catalog/snapshot", headers })).watermark;
    const at = `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: status, kind: "property", databaseId: db.id })}`;
    const { revision } = ok(await app.inject({ url: at, headers: bearer((await signInDevice(new Client(app), owner)).access_token) })).fields.property;
    const command = {
      id: uuid(),
      type: "property.update",
      payload: { id: status, databaseId: db.id, config: { options: wanted } },
      base: { property: revision },
      dependsOn: [],
    };
    const device = await app.inject({ method: "POST", url: "/api/mobile/v1/commands", headers, payload: { incarnation, commands: [command] } });
    expect(ok(device).outcomes[0].outcome, device.body).toBe("refused");
    expect(stored()).toEqual(five);
    ok(await setOptions(wanted));
    expect(stored().find(({ id }) => id === "dropped")!.group).toBe("done");
  });
});

describe("a category this server doesn't know", () => {
  const paused = "paused" as StatusGroup;
  const resting = { ...option("resting", "todo"), group: paused };

  it("is taken from an iPad only for the option that already has it, and never given to one", async () => {
    const kept = [...five.slice(0, 2), resting, ...five.slice(2)];
    app.db.update(databaseProperties).set({ config: { options: kept } }).where(eq(databaseProperties.id, status)).run();
    const headers = bearer((await signInDevice(new Client(app), owner)).access_token);
    const { incarnation } = ok(await app.inject({ url: "/api/mobile/v1/catalog/snapshot", headers })).watermark;
    const at = `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: status, kind: "property", databaseId: db.id })}`;
    const send = async (options: SelectOption[]) => {
      const { revision } = ok(await app.inject({ url: at, headers })).fields.property;
      const command = { id: uuid(), type: "property.update", payload: { id: status, databaseId: db.id, config: { options } }, base: { property: revision }, dependsOn: [] };
      const answer = await app.inject({ method: "POST", url: "/api/mobile/v1/commands", headers, payload: { incarnation, commands: [command] } });
      return { answer, outcome: answer.statusCode === 200 ? answer.json().outcomes[0].outcome : "refused" };
    };
    const renamed = kept.map((one) => (one.id === "resting" ? { ...one, name: "Resting" } : one));
    const sent = await send(renamed);
    expect(sent.outcome, sent.answer.body).toBe("applied");
    expect(stored()).toEqual(renamed);
    const invented = [
      [...renamed, { ...option("other", "todo"), group: paused }],
      renamed.map((one) => (one.id === "open" ? { ...one, group: paused } : one)),
      renamed.map((one) => (one.id === "resting" ? { ...one, group: "asleep" as StatusGroup } : one)),
    ];
    for (const options of invented) {
      const { answer, outcome } = await send(options);
      expect(outcome, answer.body).toBe("refused");
      expect(stored()).toEqual(renamed);
    }
  });
});

describe("closed and done", () => {
  it("a cancelled item holds up nothing, and is in neither number of the progress", async () => {
    const { properties } = ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: true, subItems: true }));
    const { blockedBy } = dependencyProps(properties)!;
    const { children } = subItemProps(properties)!;
    const ready = await add("Ready too", "shipped");
    ok(await owner.patch(`/api/databases/${db.id}/rows/${row.idea}`, { values: { [children.id]: [row.shipped, ready, row.dropped, row.plan] } }));
    const data = await read();
    expect(
      subItemsOf(
        data.properties,
        data.rows,
        data.rows.find(({ id }) => id === row.idea)!,
      ),
    ).toMatchObject({ done: 2, total: 3 });

    ok(await owner.patch(`/api/databases/${db.id}/rows/${row.work}`, { values: { [blockedBy.id]: [row.dropped, row.plan] } }));
    const blocked = async () => ok(await owner.post(`/api/databases/${db.id}/query`, { filters: [{ propertyId: "$blocked", operator: "checked" }] })).total;
    expect(await blocked()).toBe(1);
    const { links } = ok(await owner.get(`/api/databases/${db.id}/rows/${row.work}`));
    expect(links.rows.find(({ id }: { id: string }) => id === row.dropped)).toMatchObject({ done: false, cancelled: true });
    expect(links.rows.find(({ id }: { id: string }) => id === row.dropped)).not.toHaveProperty("holdsUp");
    ok(await owner.patch(`/api/databases/${db.id}/rows/${row.plan}`, { values: { [status]: "dropped" } }));
    expect(await blocked()).toBe(0);
  });
});

describe("a view on categories", () => {
  it("shows what isn't closed with one condition, the same in the app, the API, the exports and on an iPad", async () => {
    const notClosed = on("is_not", "done", "cancelled");
    await save({ filters: [notClosed] });
    const open = ["Idea", "Plan", "Work", "Nothing yet"];
    const data = await read();
    expect(data.views[0]!.config.filters).toEqual([notClosed]);
    expect(applyView({ ...data, me: null }, data.views[0]!.config).map((r) => r.title)).toEqual(open);
    const titles = async (query: object) => ok(await owner.post(`/api/databases/${db.id}/query`, query)).rows.map((r: { title: string }) => r.title);
    expect(await titles({ viewId: data.views[0]!.id })).toEqual(open);
    expect(await titles({ filters: [{ ...notClosed, propertyId: "Status" }] })).toEqual(open);
    expect(await titles({ filters: [on("is", "cancelled")] })).toEqual(["Not wanted"]);
    const { rows } = ok(await owner.get(`/api/databases/${db.id}/export?viewId=${data.views[0]!.id}&format=json`));
    expect(rows).toHaveLength(4);
    const headers = bearer((await signInDevice(new Client(app), owner)).access_token);
    const { frames } = await collect(deviceDatabase(app, headers), { databaseId: db.id });
    expect([...frames.values()].flatMap((frame) => (frame.type === "view" ? [frame.view.config.filters] : []))).toEqual([[notClosed]]);
    const list = await app.inject({
      url: `/api/mobile/v1/database/membership?${new URLSearchParams({ databaseId: db.id, views: data.views[0]!.id })}`,
      headers,
    });
    expect(ok(list).views[0].rows).toEqual([row.idea, row.plan, row.work, row.none]);
    for (const wrong of [{ operator: "contains" }, { value: "open" }, { categories: [] }, { categories: ["gone"] }])
      expect((await owner.patch(`/api/databases/${db.id}/views/${data.views[0]!.id}`, { config: { filters: [{ ...notClosed, ...wrong }] } })).statusCode).toBe(
        400,
      );
  });

  it("is published as it is, names no category of rows it leaves out, and shows no row once the column is no status", async () => {
    await save({
      filters: [on("is_not", "done", "cancelled")],
      groupBy: status,
      groupCategories: true,
      groupOrder: ["$cancelled", "$todo", "$backlog"],
      collapsedGroups: ["$done"],
    });
    const token = (ok(await owner.put(`/api/pages/${db.id}/public-link`, {})).link.url as string).split("/").at(-1)!;
    const visit = async () => ok(await new Client(app).get(`/api/public/${token}/databases/${db.id}`)).database as DatabaseData;
    const shown = await visit();
    expect(shown.rows.map((r) => r.title)).toEqual(["Idea", "Plan", "Work", "Nothing yet"]);
    expect(shown.views[0]!.config).toMatchObject({ groupBy: status, groupCategories: true, groupOrder: ["$todo", "$backlog"], collapsedGroups: [] });
    expect(JSON.stringify(shown)).not.toMatch(/Dropped|Shipped|cancelled/);
    for (const type of ["select", "text"]) {
      ok(await owner.patch(`/api/databases/${db.id}/properties/${status}`, { type }));
      expect((await visit()).rows, type).toEqual([]);
    }
  });
});

describe("through MCP", () => {
  it("options take the five groups, and views filter and group by category", async () => {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const { token } = ok(await owner.post("/api/tokens", { name: "Claude", workspaceIds: [ws], readOnly: false, expiresInDays: null }));
    const client = new McpClient({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: object) => {
      const res = (await client.callTool({ name, arguments: { databaseId: db.id, ...args } })) as { isError?: boolean; content: { text: string }[] };
      return { error: res.isError ?? false, text: res.content[0]!.text };
    };
    const done = async (name: string, args: object = {}) => {
      const res = await call(name, args);
      expect(res.error, res.text).toBe(false);
      return JSON.parse(res.text);
    };
    const refused = async (name: string, args: object) => {
      const res = await call(name, args);
      expect(res.error, res.text).toBe(true);
      return res.text;
    };
    await done("add_column", {
      name: "Phase",
      type: "status",
      options: [
        { name: "Won't do", group: "cancelled" },
        { name: "Someday", group: "backlog" },
      ],
    });
    const phase = (await read()).properties.find(({ name }) => name === "Phase")!;
    expect(phase.config.options!.map(({ name, group }) => [name, group])).toEqual([
      ["Someday", "backlog"],
      ["Won't do", "cancelled"],
    ]);

    const filters = [{ column: "Status", operator: "is_not", categories: ["done", "cancelled"] }];
    const made = await done("create_view", { name: "Open", layout: "board", filters, groupBy: "Status", groupByCategory: true });
    expect(made).toMatchObject({ filters, groupBy: "Status", groupByCategory: true });
    expect((await done("query_database", { filters })).total).toBe(4);
    expect((await done("query_database", { viewId: made.id })).total).toBe(4);
    // Another setting leaves the grouping, "false" goes back to the options, and another column takes it away.
    expect(await done("update_view", { view: "Open", sorts: [] })).toMatchObject({ groupByCategory: true });
    expect(await done("update_view", { view: "Open", groupByCategory: false })).not.toHaveProperty("groupByCategory");
    expect(await done("update_view", { view: "Open", groupByCategory: true })).toMatchObject({ groupBy: "Status", groupByCategory: true });
    expect(await done("update_view", { view: "Open", groupBy: "Phase" })).not.toHaveProperty("groupByCategory");
    expect(await done("update_view", { view: "Open", groupBy: "Phase", subGroupBy: "Status", subGroupByCategory: true })).toMatchObject({
      subGroupBy: "Status",
      subGroupByCategory: true,
    });

    const name = (await read()).properties.find(({ id }) => id === title)!.name;
    expect(await refused("query_database", { filters: [{ ...filters[0], column: name }] })).toContain("only a status column");
    expect(await refused("create_view", { name: "V", filters: [{ ...filters[0], operator: "contains" }] })).toContain("is or is_not");
    expect(await refused("create_view", { name: "V", filters: [{ ...filters[0], value: "Open" }] })).toContain("not both");
    expect(await refused("create_view", { name: "V", groupBy: name, groupByCategory: true })).toMatch(/can't be grouped|goes with a status column/);
    expect(await refused("query_database", { filters: [{ column: "$blocked", operator: "checked", categories: ["done"] }] })).toContain("no categories");
    await client.close();
  });
});

describe("an import from Notion", () => {
  it("tells a group by its place among Notion's three, in any language", () => {
    const groups = (...names: string[]) => [
      ...statusGroups({ options: [], groups: names.map((name, i) => ({ id: `g${i}`, name, color: "gray", option_ids: [`o${i}`] })) }).values(),
    ];
    const three = ["todo", "in_progress", "done"];
    expect(groups("To-do", "In progress", "Complete")).toEqual(three);
    expect(groups("Zu erledigen", "In Bearbeitung", "Abgeschlossen")).toEqual(three);
    expect(groups("À faire", "En cours", "Terminé")).toEqual(three);
    // Nobody guesses that something is cancelled, or that a first group is a backlog.
    expect(groups("Backlog", "Aktiv", "Abgebrochen")).toEqual(three);
    expect(groups("À faire", "En cours", "Terminé", "Annulé")).toEqual([...three, "done"]);
  });
});
