import { FOUND_ROWS, mobileDatabaseRowsSchema } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pagePermissions, users } from "../src/db/schema.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * The rows a device offers for a filter, of a related database that it doesn't hold: the browser picker's answer
 * (GET /api/databases/:id/rows/search) for the same account, byte for byte, refusals included.
 */

const ROUTE = "/api/mobile/v1/database/rows";
let app: FastifyInstance;
let owner: Client;
let ada: Client;
let space: string;
let sprints: string;

const ok = (response: LightMyRequestResponse) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const device = async (client: Client) => bearer((await signInDevice(new Client(app), client)).access_token);
const ask = (headers: Record<string, string>, query: Record<string, string>) =>
  new Client(app).request("GET", `${ROUTE}?${new URLSearchParams(query)}`, undefined, headers);
const add = async (title: string): Promise<string> => ok(await owner.post(`/api/databases/${sprints}/rows`, { title })).row.id;
const share = async (pageId: string, client: Client) =>
  app.db
    .insert(pagePermissions)
    .values({ pageId, userId: await client.id(), role: "viewer" })
    .run();
/** What both say for a text. */
async function same(client: Client, headers: Record<string, string>, q: string) {
  const browser = await client.get(`/api/databases/${sprints}/rows/search?${new URLSearchParams({ q })}`);
  const answer = await ask(headers, { databaseId: sprints, q });
  expect([answer.statusCode, answer.body]).toEqual([browser.statusCode, browser.body]);
  return answer;
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "rows-passphrase" });
  space = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  sprints = ok(await owner.post("/api/databases", { workspaceId: space, title: "Sprints" })).database.id;
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("finds what the browser's picker finds, by title and key, some at a time", async () => {
  ok(await owner.post(`/api/databases/${sprints}/properties`, { name: "ID", type: "unique_id", config: { prefix: "SPR" } }));
  for (let i = 1; i <= FOUND_ROWS + 1; i++) await add(`Sprint ${i}`);
  const headers = await device(owner);
  for (const q of ["", "Sprint", "sprint 12", "spr-12", "nothing"]) mobileDatabaseRowsSchema.parse(ok(await same(owner, headers, q)));
  const { rows, more } = ok(await ask(headers, { databaseId: sprints }));
  expect([rows.length, more]).toEqual([FOUND_ROWS, true]);
  const answer = await ask(headers, { databaseId: sprints, q: "SPR-12" });
  expect(ok(answer)).toEqual({ rows: [expect.objectContaining({ title: "Sprint 12", key: "SPR-12" })], more: false });
  expect(answer.headers["cache-control"]).toBe("private, no-store");
});

it("offers only readable rows, and a database without any is one that doesn't exist", async () => {
  const [seen, hidden] = [await add("Sprint 1"), await add("Sprint 2")];
  const headers = await device(ada);
  const unknown = await ask(headers, { databaseId: "nowhere", q: "Sprint" });
  expect(unknown.statusCode).toBe(404);
  expect((await same(ada, headers, "Sprint")).body).toBe(unknown.body);
  await share(seen, ada);
  expect((await same(ada, headers, "Sprint")).body).toBe(unknown.body);
  usePartialDatabases();
  const part = await same(ada, headers, "Sprint");
  expect(ok(part)).toEqual({ rows: [{ id: seen, title: "Sprint 1", icon: null, pageType: "document" }], more: false });
  expect(part.body).not.toContain(hidden);
  app.db.delete(pagePermissions).where(eq(pagePermissions.pageId, seen)).run();
  expect((await same(ada, headers, "Sprint")).body).toBe(unknown.body);
});

it("answers a guest as the browser does", async () => {
  const seen = await add("Sprint 1");
  app.db
    .update(users)
    .set({ role: "guest" })
    .where(eq(users.id, await ada.id()))
    .run();
  await share(seen, ada);
  usePartialDatabases();
  await same(ada, await device(ada), "Sprint");
});

it("finds a row by a key it had in another project, with its present one, only for whoever may know the former", async () => {
  const projects = ok(await owner.post("/api/databases", { workspaceId: space, title: "Projects" })).database.id;
  const property = async (database: string, body: object) => ok(await owner.post(`/api/databases/${database}/properties`, body)).property.id as string;
  const key = await property(projects, { name: "Key", type: "text" });
  const ref = await property(sprints, { name: "ID", type: "unique_id", config: {} });
  const project = await property(sprints, { name: "Project", type: "relation", config: { databaseId: projects } });
  const addProject = async (name: string) => ok(await owner.post(`/api/databases/${projects}/rows`, { title: name, values: { [key]: name } })).row.id as string;
  const [web, mobile] = [await addProject("WEB"), await addProject("APP")];
  ok(await owner.put(`/api/databases/${sprints}/properties/${ref}/meaning`, { numberBy: { relationPropertyId: project, keyPropertyId: key } }));
  const moved = ok(await owner.post(`/api/databases/${sprints}/rows`, { title: "Moved", values: { [project]: [web] } })).row.id as string;
  ok(await owner.patch(`/api/databases/${sprints}/rows/${moved}`, { values: { [project]: [mobile] } }));
  const rows = [{ id: moved, title: "Moved", icon: null, pageType: "document", key: "APP-1" }];

  const mine = await device(owner);
  for (const q of ["WEB-1", " web-1 ", "app-1"]) expect(ok(await same(owner, mine, q)), q).toEqual({ rows, more: false });
  // Only typed in full.
  expect(ok(await same(owner, mine, "WEB-"))).toEqual({ rows: [], more: false });

  usePartialDatabases();
  await share(moved, ada);
  const theirs = await device(ada);
  expect(ok(await same(ada, theirs, "app-1"))).toEqual({ rows, more: false });
  // Like a key that never existed, until they may read the former project.
  const never = await same(ada, theirs, "WEB-999");
  expect(ok(never)).toEqual({ rows: [], more: false });
  expect((await same(ada, theirs, "WEB-1")).body).toBe(never.body);
  await share(web, ada);
  expect(ok(await same(ada, theirs, "WEB-1"))).toEqual({ rows, more: false });
});

it("takes device sessions only, and checks what it is asked", async () => {
  await add("Sprint 1");
  expect((await owner.get(`${ROUTE}?databaseId=${sprints}`)).statusCode).toBe(401);
  const headers = await device(owner);
  for (const query of [{}, { databaseId: "" }, { databaseId: sprints, q: "x".repeat(501) }, { databaseId: sprints, limit: "500" }] as Record<string, string>[])
    expect((await ask(headers, query)).statusCode).toBe(400);
  // The browser's address stays closed to it.
  expect((await new Client(app).request("GET", `/api/databases/${sprints}/rows/search`, undefined, headers)).statusCode).toBeGreaterThanOrEqual(400);
  app.db
    .update(deviceSessions)
    .set({ revokedAt: Date.now() })
    .where(eq(deviceSessions.userId, await owner.id()))
    .run();
  expect((await ask(headers, { databaseId: sprints })).statusCode).toBe(401);
});

it("limits how often a device asks, without holding up its copies", async () => {
  await add("Sprint 1");
  const headers = await device(owner);
  const codes = [];
  for (let i = 0; i < 125; i++) codes.push((await ask(headers, { databaseId: sprints, q: String(i) })).statusCode);
  expect([codes[0], codes.at(-1)]).toEqual([200, 429]);
  const copy = await new Client(app).request("GET", `/api/mobile/v1/database/projection?databaseId=${sprints}`, undefined, headers);
  expect(copy.statusCode).toBe(200);
});

it("sends the number of each related row, that its key finds it in the copy too, also in small changes and of rows only a filter names", async () => {
  const number = ok(await owner.post(`/api/databases/${sprints}/properties`, { name: "ID", type: "unique_id", config: { prefix: "SPR" } })).property.id;
  const [one, two, three] = [await add("Sprint 1"), await add("Sprint 2"), await add("Sprint 3")];
  const { id: tasks, views } = ok(await owner.post("/api/databases", { workspaceId: space, title: "Tasks" })).database;
  const sprint = ok(await owner.post(`/api/databases/${tasks}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints } })).property.id;
  const task = ok(await owner.post(`/api/databases/${tasks}/rows`, { title: "Task", values: { [sprint]: [one] } })).row.id;
  const read = deviceDatabase(app, await device(owner));
  const { frames, ...first } = await collect(read, { databaseId: tasks });
  let { page } = first;
  const pull = async () => {
    do applyPage(frames, (page = responsePage(await read("changes", { databaseId: tasks }, page.cursor))));
    while (page.more);
  };
  const numbers = () =>
    Object.fromEntries([...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [[frame.label.title, frame.raw.values[number]]] : [])));
  expect(numbers()).toEqual({ "Sprint 1": 1 });
  expect([...frames.values()].filter((frame) => frame.type === "relatedSchema")).toMatchObject([
    { databaseId: sprints, properties: [{ id: number, type: "unique_id", config: { prefix: "SPR" } }] },
  ]);
  // A cell that names another one, and a filter that names a third.
  ok(await owner.patch(`/api/databases/${tasks}/rows/${task}`, { values: { [sprint]: [one, two] } }));
  await pull();
  expect(numbers()).toEqual({ "Sprint 1": 1, "Sprint 2": 2 });
  ok(
    await owner.patch(`/api/databases/${tasks}/views/${views[0].id}`, { config: { filters: [{ propertyId: sprint, operator: "contains", rowIds: [three] }] } }),
  );
  await pull();
  expect(numbers()).toEqual({ "Sprint 1": 1, "Sprint 2": 2, "Sprint 3": 3 });
  // Only a filter names one: the column is sent for it alone.
  ok(await owner.patch(`/api/databases/${tasks}/rows/${task}`, { values: { [sprint]: null } }));
  await pull();
  expect(numbers()).toEqual({ "Sprint 3": 3 });
  ok(await owner.patch(`/api/databases/${sprints}/properties/${number}`, { config: { prefix: "S" } }));
  await pull();
  expect([...frames.values()].filter((frame) => frame.type === "relatedSchema")).toMatchObject([{ properties: [{ id: number, config: { prefix: "S" } }] }]);
});
