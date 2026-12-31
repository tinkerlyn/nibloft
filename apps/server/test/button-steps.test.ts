import type { DatabaseProperty } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { pagePermissions } from "../src/db/schema.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { collect, deviceDatabase } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** Who is told what the button of a column does: readers of the database. Who only has a row of it can press it. */
const ADDRESS = "https://example.test/address";
const NOW = "2026-11-02T08:30";

let app: FastifyInstance;
let owner: Client;
let things: string;
let row: string;
let done: string;
let go: string;
let button: { label: string; color: string; steps: object[]; form: object | null };
const ok = (answer: { statusCode: number; body: string; json: () => any }) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const column = async (databaseId: string, input: object) => ok(await owner.post(`/api/databases/${databaseId}/properties`, input)).property.id as string;

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  const workspaceId = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  things = ok(await owner.post("/api/databases", { workspaceId, title: "Things" })).database.id;
  row = ok(await owner.post(`/api/databases/${things}/rows`, { title: "Shared" })).row.id;
  done = await column(things, { name: "Done", type: "checkbox" });
  button = {
    label: "Finish",
    color: "blue",
    steps: [
      { type: "update_row", values: { [done]: "yes" } },
      { type: "open", url: ADDRESS },
    ],
    form: null,
  };
  go = await column(things, { name: "Go", type: "button", config: { button } });
  await column(things, { name: "Empty", type: "button", config: { button: { label: "Nothing" } } });
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

async function person(role: "member" | "guest", shares: Record<string, "viewer" | "editor">) {
  const userId = app.db.transaction((tx) => insertUser(tx, { name: "Reader", email: "reader@example.test", role, locale: "en", passwordHash: "fixture" })).id;
  for (const [pageId, right] of Object.entries(shares)) app.db.insert(pagePermissions).values({ pageId, userId, role: right }).run();
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return client;
}
const device = async (client: Client) => bearer((await signInDevice(new Client(app), client)).access_token);
const definition = async (headers: Record<string, string>) =>
  ok(await app.inject({ method: "GET", url: `/api/mobile/v1/actions/revisions?${new URLSearchParams({ kind: "column", databaseId: things, rowId: row, propertyId: go })}`, headers }));
const press = (client: Client) => client.post("/api/buttons/run", { now: NOW, source: { kind: "column", databaseId: things, propertyId: go, rowId: row } });
const buttonIn = (properties: DatabaseProperty[], id = go) => properties.find((property) => property.id === id)!.config.button;
const copyOf = async (headers: Record<string, string>, selection: Record<string, string>) => [...(await collect(deviceDatabase(app, headers), selection)).frames.values()];
const columnsOf = (frames: Awaited<ReturnType<typeof copyOf>>) => frames.flatMap((frame) => (frame.type === "schema" ? frame.properties : []));

const withoutSteps = () => ({ ...button, steps: [], runs: true });

describe.each([
  ["a member who may read one row", "member", "viewer"],
  ["a member who may change one row", "member", "editor"],
  ["a guest who may read one row", "guest", "viewer"],
  ["a guest who may change one row", "guest", "editor"],
] as const)("%s", (_who, role, right) => {
  let reader: Client;
  beforeEach(async () => void (reader = await person(role, { [row]: right })));

  it("isn't told in the browser what the buttons do, only whether they do something", async () => {
    const answers = [await reader.get(`/api/databases/${things}/rows/${row}`)];
    if (right === "editor") answers.push(await reader.patch(`/api/databases/${things}/rows/${row}`, { values: { [done]: false } }));
    for (const answer of answers) {
      expect(answer.body).not.toContain(ADDRESS);
      expect(ok(answer).row.id).toBe(row);
    }
    const { properties } = answers[0]!.json();
    expect(buttonIn(properties)).toEqual(withoutSteps());
    expect(properties.find(({ name }: DatabaseProperty) => name === "Empty").config.button).toMatchObject({ steps: [], runs: false });
  });

  it("isn't told in the copy of an iPad", async () => {
    const frames = await copyOf(await device(reader), { databaseId: things, rowId: row });
    expect(JSON.stringify(frames)).not.toContain(ADDRESS);
    expect(buttonIn(columnsOf(frames))).toEqual(withoutSteps());
  });

  it("isn't told when a device asks for the button", async () => {
    const answer = await definition(await device(reader));
    // No other keys: the app refuses an answer with one it doesn't know.
    expect(answer.definition).toEqual({ ...button, steps: [] });
  });

  it("can still press the button", async () => {
    const answer = await press(reader);
    // The steps run with the rights of who presses it.
    if (right === "viewer") expect(answer.statusCode).toBeGreaterThanOrEqual(400);
    else expect(ok(answer).open).toBe(ADDRESS);
    expect(ok(await owner.get(`/api/databases/${things}/rows/${row}`)).row.values[done] ?? false).toBe(right === "editor");
  });
});

it("a reader of one row can press a button that changes nothing", async () => {
  ok(await owner.patch(`/api/databases/${things}/properties/${go}`, { config: { button: { ...button, steps: [{ type: "open", url: ADDRESS }] } } }));
  expect(ok(await press(await person("guest", { [row]: "viewer" }))).open).toBe(ADDRESS);
});

it("somebody with a role on the database gets the steps, and an editor changes them", async () => {
  const editor = await person("member", { [things]: "editor" });
  const headers = await device(editor);
  const read = async () => ok(await editor.get(`/api/databases/${things}/rows/${row}`)).properties as DatabaseProperty[];
  expect(buttonIn(await read())).toEqual(button);
  expect(buttonIn(ok(await editor.get(`/api/databases/${things}`)).database.properties)).toEqual(button);
  expect(buttonIn(columnsOf(await copyOf(headers, { databaseId: things, rowId: row })))).toEqual(button);
  expect(buttonIn(columnsOf(await copyOf(headers, { databaseId: things })))).toEqual(button);
  expect((await definition(headers)).definition).toEqual(button);

  const changed = { ...button, steps: [{ type: "open", url: `${ADDRESS}/new` }] };
  ok(await editor.patch(`/api/databases/${things}/properties/${go}`, { config: { button: changed } }));
  expect(buttonIn(await read())).toEqual(changed);
});

it("somebody who gets the row through a rollup of another database isn't told either", async () => {
  // Such a rollup reads a database of which they have only rows once access to a part is switched on.
  usePartialDatabases();
  const workspaceId = ok(await owner.get(`/api/pages/${things}`)).page.workspaceId;
  const notes = ok(await owner.post("/api/databases", { workspaceId, title: "Notes" })).database.id;
  const relation = await column(notes, { name: "Things", type: "relation", config: { databaseId: things } });
  const rollup = await column(notes, { name: "Buttons", type: "rollup", config: { relationPropertyId: relation, targetPropertyId: go, rollupFunction: "count_all" } });
  ok(await owner.post(`/api/databases/${notes}/rows`, { title: "Note", values: { [relation]: [row] } }));
  const answer = await (await person("member", { [row]: "viewer", [notes]: "viewer" })).get(`/api/databases/${notes}`);
  expect(answer.body).not.toContain(ADDRESS);
  expect(ok(answer).database.rollupTargets[rollup].config.button).toEqual(withoutSteps());
});
