import {
  BLOCKED_FILTER_ID,
  applyView,
  dependencyProps,
  openBlockers,
  type DatabaseData,
  type DatabaseProperty,
  type ViewConfig,
  type ViewFilter,
} from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseViews, pagePermissions } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { collect, deviceDatabase } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** Rows that wait for others ("Blocked by"): the filter "Is blocked" in every answer, and what public pages say of it. */
let app: FastifyInstance;
let owner: Client;
let ws: string;
let db: DatabaseData;
let status: DatabaseProperty;
let blockedBy: string;
let blocks: string;
const row = {} as Record<"open" | "ready" | "waits" | "half" | "free", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const option = (group: string) => status.config.options!.find((o) => o.group === group)!.id;
const read = async (client = owner): Promise<DatabaseData> => ok(await client.get(`/api/databases/${db.id}`)).database;
const add = async (title: string, state: string, waitsFor: string[] = []): Promise<string> =>
  ok(await owner.post(`/api/databases/${db.id}/rows`, { title, values: { [status.id]: option(state), [blockedBy]: waitsFor } })).row.id;
const patch = async (id: string, values: object) => ok(await owner.patch(`/api/databases/${db.id}/rows/${id}`, { values }));
const isBlocked: ViewFilter = { propertyId: BLOCKED_FILTER_ID, operator: "checked", value: null };
const isNotBlocked: ViewFilter = { ...isBlocked, operator: "unchecked" };
const save = async (config: ViewConfig, view = db.views[0]!.id) => ok(await owner.patch(`/api/databases/${db.id}/views/${view}`, { config }));
/** Somebody else, with this role on the database. */
async function person(role: "viewer" | "full") {
  const client = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "blocked-passphrase" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: db.id, userId: await client.id(), role })
    .run();
  return client;
}
/** The titles in a view, as the app, the API and both exports have them. They must agree. */
async function shown(client = owner) {
  const data = await read(client);
  const view = data.views[0]!;
  const inApp = applyView({ ...data, me: null }, view.config).map(({ title }) => title);
  const queried = ok(await client.post(`/api/databases/${db.id}/query`, { viewId: view.id }));
  expect(queried.rows.map(({ title }: { title: string }) => title)).toEqual(inApp);
  expect(queried.total).toBe(inApp.length);
  const json = ok(await client.get(`/api/databases/${db.id}/export?viewId=${view.id}&format=json`)).rows as { id: string }[];
  expect(json.map(({ id }) => data.rows.find((r) => r.id === id)!.title)).toEqual(inApp);
  const csv = (await client.get(`/api/databases/${db.id}/export?viewId=${view.id}`)).body.trim().split("\r\n").slice(1);
  expect(csv.map((line) => line.split(",")[0])).toEqual(inApp);
  return inApp;
}
/** Which rows are blocked, after checking that "Is not blocked" is the exact rest. */
async function blocked(client = owner) {
  await save({ filters: [isNotBlocked] });
  const rest = await shown(client);
  await save({ filters: [isBlocked] });
  const yes = await shown(client);
  expect([...yes, ...rest].sort()).toEqual((await read(client)).rows.map(({ title }) => title).sort());
  return yes;
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ws = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  db = ok(await owner.post("/api/databases", { workspaceId: ws, title: "Items" })).database;
  status = ok(await owner.post(`/api/databases/${db.id}/properties`, { name: "Status", type: "status" })).property;
  const { properties } = ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: true }));
  ({
    blockedBy: { id: blockedBy },
    blocks: { id: blocks },
  } = dependencyProps(properties)!);
  row.open = await add("Open", "todo");
  row.ready = await add("Ready", "done");
  row.waits = await add("Waits", "todo", [row.open]);
  row.half = await add("Half", "todo", [row.open, row.ready]);
  row.free = await add("Free", "todo", [row.ready]);
});
afterEach(() => app.close());

describe("the filter on blocked rows", () => {
  it("follows the status of the blockers, their links from both sides, the trash and the restore", async () => {
    expect(await blocked()).toEqual(["Waits", "Half"]);
    await patch(row.open, { [status.id]: option("done") });
    expect(await blocked()).toEqual([]);
    await patch(row.ready, { [status.id]: option("in_progress") });
    expect(await blocked()).toEqual(["Half", "Free"]);
    ok(await owner.delete(`/api/pages/${row.ready}`));
    expect(await blocked()).toEqual([]);
    ok(await owner.post(`/api/pages/${row.ready}/restore`, {}));
    expect(await blocked()).toEqual(["Half", "Free"]);
    // From the other side.
    await patch(row.ready, { [blocks]: [row.free] });
    expect(await blocked()).toEqual(["Free"]);
    await patch(row.free, { [blockedBy]: [] });
    expect(await blocked()).toEqual([]);
  });

  it("is the same for a second person, who sees each change", async () => {
    const reader = await person("viewer");
    expect(await blocked(reader)).toEqual(["Waits", "Half"]);
    await patch(row.open, { [status.id]: option("done") });
    expect(await blocked(reader)).toEqual([]);
  });

  it("can be asked for in a query, and only of a database with dependencies", async () => {
    const query = (filters: object[], id = db.id) => owner.post(`/api/databases/${id}/query`, { filters });
    expect(ok(await query([isBlocked])).rows.map(({ id }: { id: string }) => id)).toEqual([row.waits, row.half]);
    expect(ok(await query([{ propertyId: BLOCKED_FILTER_ID, operator: "unchecked" }])).total).toBe(3);
    const plain = ok(await owner.post("/api/databases", { workspaceId: ws, title: "Recipes" })).database;
    const refused = await query([isBlocked], plain.id);
    const unknown = await query([{ ...isBlocked, propertyId: "Nothing" }], plain.id);
    expect([refused.statusCode, refused.json().error]).toEqual([unknown.statusCode, unknown.json().error]);
  });

  it("is skipped while dependencies are off, like a filter on a deleted column, and stays in the view", async () => {
    await save({ filters: [isBlocked] });
    ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: false }));
    expect(await shown()).toHaveLength(5);
    expect((await read()).views[0]!.config.filters).toEqual([isBlocked]);
    ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: true }));
    expect(await shown()).toEqual([]);
  });

  it("reaches a device with its view, whose list is made with it", async () => {
    await save({ filters: [isBlocked] });
    const headers = bearer((await signInDevice(new Client(app), owner)).access_token);
    const { frames } = await collect(deviceDatabase(app, headers), { databaseId: db.id });
    expect([...frames.values()].flatMap((frame) => (frame.type === "view" ? [frame.view.config.filters] : []))).toEqual([[isBlocked]]);
    const query = new URLSearchParams({ databaseId: db.id, views: db.views[0]!.id });
    const answer = ok(await new Client(app).request("GET", `/api/mobile/v1/database/membership?${query}`, undefined, headers)).views[0];
    expect(answer.rows).toEqual([row.waits, row.half]);
  });
});

describe("a public page", () => {
  const visitor = () => new Client(app);
  const publish = async (body: object = {}) => ok(await owner.put(`/api/pages/${db.id}/public-link`, body)).link.token as string;
  const visit = async (token: string) => {
    const answer = await visitor().get(`/api/public/${token}/databases/${db.id}`);
    return { database: ok(answer).database as DatabaseData, body: answer.body };
  };
  const titles = (data: DatabaseData) => data.rows.map(({ title }) => title);
  const hidden = (...ids: string[]) => ids.map((propertyId) => ({ propertyId, hidden: true }));

  it("shows the rows of the view, and names what blocks them", async () => {
    await save({});
    const token = await publish();
    expect((await visit(token)).database.blockers).toEqual({ [row.waits]: [row.open], [row.half]: [row.open] });
    await patch(row.open, { [status.id]: option("done") });
    const { database, body } = await visit(token);
    expect(database).not.toHaveProperty("blockers");
    expect(body).not.toContain(`"blockers"`);
    await patch(row.ready, { [status.id]: option("todo") });
    await save({ filters: [isBlocked] });
    expect(titles((await visit(token)).database)).toEqual(["Half", "Free"]);
    await save({ simpleFilters: [isNotBlocked] });
    expect(titles((await visit(token)).database)).toEqual(["Open", "Ready", "Waits"]);
  });

  it("says nothing of a blocker, its status or a link that it doesn't show", async () => {
    await save({ filters: [{ propertyId: status.id, operator: "is", value: option("todo") }] });
    const token = await publish();
    expect((await visit(token)).database.blockers).toEqual({ [row.waits]: [row.open], [row.half]: [row.open] });
    // The blocker isn't on the page.
    await patch(row.open, { [status.id]: option("in_progress") });
    const without = await visit(token);
    expect(titles(without.database)).toEqual(["Waits", "Half", "Free"]);
    expect(without.body).not.toContain(row.open);
    expect(without.body).not.toContain("blockers");
    // Its status isn't, or the link isn't. A checkbox that is shown doesn't stand in for the status.
    ok(await owner.post(`/api/databases/${db.id}/properties`, { name: "Seen", type: "checkbox" }));
    for (const column of [status.id, blockedBy]) {
      await save({ columns: hidden(column) });
      expect((await visit(token)).body, column).not.toContain("blockers");
    }
  });

  it("doesn't mark a row where the arrangement of the pages hides the link or the blocker's status, and still filters", async () => {
    const { property: open } = ok(await owner.post(`/api/databases/${db.id}/properties`, { name: "Told", type: "checkbox" }));
    for (const id of [row.waits, row.half]) await patch(id, { [open.id]: true });
    await save({});
    const arrange = async (properties: object) => {
      const url = `/api/databases/${db.id}/presentation`;
      const { version } = ok(await owner.get(url));
      ok(await owner.put(url, { baseVersion: version, document: { format: 1, layouts: [], properties } }));
    };
    const told = { propertyId: open.id, isAnyOf: ["true"] };
    const marks = { [row.waits]: [row.open], [row.half]: [row.open] };
    for (const wholeDatabases of [true, false]) {
      const token = await publish({ wholeDatabases });
      await arrange({});
      expect((await visit(token)).database.blockers).toEqual(marks);
      // Shown where the row waits, not on the row it waits for.
      await arrange({ [status.id]: told });
      expect((await visit(token)).body).not.toContain("blockers");
      // The link is there on the rows that wait. A view has no column with a condition: only a whole database sends it.
      await arrange({ [blockedBy]: told });
      expect((await visit(token)).database.blockers).toEqual(wholeDatabases ? marks : undefined);
      await arrange({ [blockedBy]: { ...told, isAnyOf: ["false"] } });
      expect((await visit(token)).body).not.toContain("blockers");
    }
    await arrange({ [status.id]: told, [blockedBy]: { ...told, isAnyOf: ["false"] } });
    await save({ filters: [isBlocked] });
    expect(titles((await visit(await publish())).database)).toEqual(["Waits", "Half"]);
  });

  it("shows no row when the filter can't work any more", async () => {
    await save({ filters: [isNotBlocked] });
    const token = await publish();
    expect(titles((await visit(token)).database)).toEqual(["Open", "Ready", "Free"]);
    ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: false }));
    expect(titles((await visit(token)).database)).toEqual([]);
    // Nor when its condition doesn't fit, as another version may have stored it.
    ok(await owner.put(`/api/databases/${db.id}/structure`, { dependencies: true }));
    app.db
      .update(databaseViews)
      .set({ config: { filters: [{ ...isBlocked, operator: "is", value: "x" }] } })
      .where(eq(databaseViews.id, db.views[0]!.id))
      .run();
    expect(titles((await visit(token)).database)).toEqual([]);
  });

  it("shows nothing once the author of the link lost the database", async () => {
    const author = await person("full");
    await save({});
    const { token } = ok(await author.put(`/api/pages/${db.id}/public-link`, {})).link;
    expect((await visit(token)).database.blockers).toBeDefined();
    app.db
      .delete(pagePermissions)
      .where(and(eq(pagePermissions.pageId, db.id), eq(pagePermissions.userId, await author.id())))
      .run();
    const { database, body } = await visit(token);
    expect(titles(database)).toEqual([]);
    expect(body).not.toContain("blockers");
  });
});

it("works out the same from the rows an answer gives", async () => {
  const data = await read();
  expect([...openBlockers(data.properties, data.rows)].map(([id, open]) => [id, open.map((r) => r.id)])).toEqual([
    [row.waits, [row.open]],
    [row.half, [row.open]],
  ]);
});
