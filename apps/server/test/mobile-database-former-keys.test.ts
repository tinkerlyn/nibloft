import type { DatabaseRow, MobileDatabaseFrame } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pagePermissions } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * The keys a row had before, in the copy of a device (`formerKeys` of its frame): by them the iPad finds the row offline, as
 * `GET /api/items/by-key/:key` does for the same person.
 */

let app: FastifyInstance;
let owner: Client;
let ada: Client;
let items: string;
let projects: string;
let ref: string;
let project: string;
let key: string;
let web: string;
let mobile: string;

const ok = (response: LightMyRequestResponse) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const column = async (databaseId: string, name: string, type: string, config = {}): Promise<string> =>
  ok(await owner.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id;
const add = async (databaseId: string, title: string, values = {}): Promise<DatabaseRow> =>
  ok(await owner.post(`/api/databases/${databaseId}/rows`, { title, values })).row;
const move = async (row: string, to: string[]) => ok(await owner.patch(`/api/databases/${items}/rows/${row}`, { values: { [project]: to } }));
const numbering = async (numberBy: object | null) => ok(await owner.put(`/api/databases/${items}/properties/${ref}/meaning`, { numberBy }));
const switchOn = () => numbering({ relationPropertyId: project, keyPropertyId: key });
const device = async (client: Client) => deviceDatabase(app, bearer((await signInDevice(new Client(app), client)).access_token));
const share = async (pageId: string) =>
  app.db
    .insert(pagePermissions)
    .values({ pageId, userId: await ada.id(), role: "viewer" })
    .run();
const unshare = async (pageId: string) =>
  app.db
    .delete(pagePermissions)
    .where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, await ada.id())))
    .run();
const keysIn = (frames: Map<string, MobileDatabaseFrame>, row: string) => {
  const frame = frames.get(JSON.stringify(["row", row]));
  return frame?.type === "row" ? [frame.row.keys?.[ref], frame.formerKeys] : undefined;
};

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "keys-passphrase" });
  const workspaceId = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title: string) => ok(await owner.post("/api/databases", { workspaceId, title })).database.id as string;
  [items, projects] = [await database("Items"), await database("Projects")];
  key = await column(projects, "Key", "text");
  ref = await column(items, "Ref", "unique_id", { prefix: "TASK" });
  project = await column(items, "Project", "relation", { databaseId: projects });
  web = (await add(projects, "Website", { [key]: "WEB" })).id;
  mobile = (await add(projects, "App", { [key]: "APP" })).id;
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("come with the change that made them former, and are absent before", async () => {
  const row = (await add(items, "Header", { [project]: [web] })).id;
  const read = await device(owner);
  const { frames, page } = await collect(read, { databaseId: items });
  expect(keysIn(frames, row)).toEqual([undefined, undefined]);
  let cursor = page.cursor;
  const pull = async () => {
    const reply = responsePage(await read("changes", { databaseId: items }, cursor));
    applyPage(frames, reply);
    cursor = reply.cursor;
    return keysIn(frames, row);
  };

  await switchOn();
  expect(await pull()).toEqual(["WEB-1", ["TASK-1"]]);
  await move(row, [mobile]);
  expect(await pull()).toEqual(["APP-1", ["TASK-1", "WEB-1"]]);
  await move(row, [web]);
  expect(await pull()).toEqual(["WEB-1", ["APP-1", "TASK-1"]]);
  await numbering(null);
  // The column shows TASK-<number> again, which its settings and the number say.
  expect(await pull()).toEqual([undefined, expect.arrayContaining(["APP-1", "WEB-1"])]);
  // What was sent bit by bit is what a new copy gets.
  expect(keysIn((await collect(read, { databaseId: items })).frames, row)).toEqual(keysIn(frames, row));
});

it("of a project that the reader can't read are never sent, and go when it can no longer be read", async () => {
  await switchOn();
  const row = (await add(items, "Header", { [project]: [web] })).id;
  await move(row, [mobile]);
  await share(row);
  const selection = { databaseId: items, rowId: row };
  const read = await device(ada);
  const hidden = await collect(read, selection);
  expect(keysIn(hidden.frames, row)?.[1]).toBeUndefined();
  expect(JSON.stringify([...hidden.frames.values()])).not.toContain("WEB-1");

  await share(web);
  const shown = await collect(read, selection);
  expect(keysIn(shown.frames, row)?.[1]).toEqual(["WEB-1"]);
  expect(ok(await ada.get("/api/items/by-key/WEB-1")).matches).toHaveLength(1);
  const same = responsePage(await read("changes", selection, shown.page.cursor));
  expect(same.changes).toEqual([]);

  // The row didn't change: only the access to the project it was in.
  await unshare(web);
  const refused = await read("changes", selection, same.cursor);
  expect([refused.statusCode, refused.json()]).toEqual([409, expect.objectContaining({ reason: "grants_changed" })]);
  expect(keysIn((await collect(read, selection)).frames, row)?.[1]).toBeUndefined();
  expect((await ada.get("/api/items/by-key/WEB-1")).statusCode).toBe(404);
});

it("take back a present key that a row without a project kept, when the project can no longer be read", async () => {
  await switchOn();
  const row = (await add(items, "Header", { [project]: [web] })).id;
  await move(row, []);
  await share(row);
  await share(web);
  const selection = { databaseId: items, rowId: row };
  const read = await device(ada);
  const { frames, page } = await collect(read, selection);
  expect(keysIn(frames, row)?.[0]).toBe("WEB-1");
  await unshare(web);
  expect((await read("changes", selection, page.cursor)).statusCode).toBe(409);
  expect(JSON.stringify([...(await collect(read, selection)).frames.values()])).not.toContain("WEB-1");
});
