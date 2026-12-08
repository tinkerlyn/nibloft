import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const SERVER = `
export function activate(nibloft) {
  const checked = (run) => (req) => {
    try { return run(req); }
    catch (error) { throw new nibloft.HttpError(400, "invalid_plugin_value", error.message); }
  };
  nibloft.route("GET", "/store", ({ user }) => ({ keys: nibloft.userData.keys(user.id) }));
  nibloft.route("GET", "/store/:key", checked(({ user, params }) => ({ value: nibloft.userData.get(user.id, params.key) })));
  nibloft.route("PUT", "/store/:key", checked(({ user, params, body }) => {
    nibloft.userData.set(user.id, params.key, body.value);
    return { ok: true };
  }));
  nibloft.route("DELETE", "/store/:key", checked(({ user, params }) => {
    nibloft.userData.delete(user.id, params.key);
    return { ok: true };
  }));
  nibloft.route("POST", "/live", checked(({ user, body }) => {
    nibloft.live.send(user.id, body.data);
    return { ok: true };
  }));
  nibloft.route("POST", "/cells/:databaseId", ({ user, params, body }) => ({
    values: nibloft.cells.fromText(user.id, params.databaseId, body.values, body.opts)
  }));
}
`;

function installFixture(dataDir: string, id: string) {
  const dir = path.join(dataDir, "plugins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id, name: id, version: "1.0.0", server: "server.js" }));
  fs.writeFileSync(path.join(dir, "server.js"), SERVER);
}

let app: FastifyInstance;
let admin: Client;
let member: Client;
const password = "alice-password";
const root = "/api/plugins/app_demo";
const store = `${root}/store`;

beforeEach(async () => {
  app = await makeApp((dir) => {
    installFixture(dir, "app_demo");
    installFixture(dir, "second_demo");
  });
  admin = await setupAdmin(app);
  member = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password });
  expect((await admin.patch("/api/admin/plugins/app_demo", { enabled: true })).statusCode).toBe(200);
});
afterEach(() => app.close());

describe("plugin user data", () => {
  it("creates, reads, replaces, lists and deletes JSON for one plugin and user", async () => {
    const key = `${store}/prefs:v1.0-test`;
    expect((await member.get(key)).json()).toEqual({ value: null });
    expect((await member.put(key, { value: { enabled: true, options: [0, "yes"] } })).statusCode).toBe(200);
    expect((await member.get(key)).json()).toEqual({ value: { enabled: true, options: [0, "yes"] } });
    expect((await member.put(key, { value: false })).statusCode).toBe(200);
    expect((await member.get(key)).json()).toEqual({ value: false });
    expect((await member.put(`${store}/empty`, { value: null })).statusCode).toBe(200);
    expect((await member.get(store)).json()).toEqual({ keys: ["empty", "prefs:v1.0-test"] });
    expect((await member.delete(key)).statusCode).toBe(200);
    expect((await member.delete(key)).statusCode).toBe(200);
    expect((await member.get(key)).json()).toEqual({ value: null });
    expect((await member.get(store)).json()).toEqual({ keys: ["empty"] });
  });

  it("separates users and plugins, keeps data when off, and removes it when a user is deleted", async () => {
    const memberId = await member.id();
    const otherStore = "/api/plugins/second_demo/store";
    await admin.patch("/api/admin/plugins/second_demo", { enabled: true });
    await member.put(`${store}/state`, { value: "first" });
    expect((await admin.get(`${store}/state`)).json()).toEqual({ value: null });
    expect((await member.get(`${otherStore}/state`)).json()).toEqual({ value: null });
    await admin.put(`${store}/state`, { value: "admin" });
    await member.put(`${otherStore}/state`, { value: "second" });

    await admin.patch("/api/admin/plugins/app_demo", { enabled: false });
    expect((await member.get(`${store}/state`)).statusCode).toBe(404);
    await admin.patch("/api/admin/plugins/app_demo", { enabled: true });
    expect((await member.get(`${store}/state`)).json()).toEqual({ value: "first" });
    expect((await member.get(`${otherStore}/state`)).json()).toEqual({ value: "second" });
    const stored = app.db.$client.prepare("SELECT value FROM plugin_user_store WHERE user_id = ? ORDER BY plugin_id");
    expect(stored.all(memberId)).toEqual([{ value: '"first"' }, { value: '"second"' }]);

    const deleted = await member.request("DELETE", "/api/auth/me", { password });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(stored.all(memberId)).toEqual([]);
    expect((await admin.get(`${store}/state`)).json()).toEqual({ value: "admin" });
  });

  it("limits keys and JSON by UTF-8 bytes and leaves the old value intact after a refused write", async () => {
    const key = `${store}/${"a".repeat(100)}`;
    const value = "é".repeat((256 * 1024 - 2) / 2);
    expect((await member.put(key, { value })).statusCode).toBe(200);
    expect((await member.put(key, { value: value + "é" })).statusCode).toBe(400);
    expect((await member.put(key, {})).statusCode).toBe(400);
    expect((await member.get(key)).json().value).toBe(value);
    for (const invalid of ["a".repeat(101), "bad key", "a\n", "☃"]) {
      const url = `${store}/${encodeURIComponent(invalid)}`;
      expect((await member.put(url, { value: 1 })).statusCode).toBe(400);
      expect((await member.get(url)).statusCode).toBe(400);
      expect((await member.delete(url)).statusCode).toBe(400);
    }
  });
});

async function openEvents(base: string, client: Client, signal: AbortSignal) {
  const response = await fetch(`${base}/api/events`, { headers: { cookie: client.cookie }, signal });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return response.body!.pipeThrough(new TextDecoderStream()).getReader();
}

async function nextPluginEvent(reader: ReadableStreamDefaultReader<string>): Promise<unknown> {
  let pending = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("The event stream ended before the plugin message arrived.");
    pending += chunk.value;
    const frames = pending.split("\n\n");
    pending = frames.pop()!;
    for (const frame of frames) {
      if (!frame.startsWith("data: ")) continue;
      const event = JSON.parse(frame.slice(6));
      if (event.type === "plugin") return event;
    }
  }
}

it("sends a bounded plugin message to all of the intended user's event streams", async () => {
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const streams = new AbortController();
  const signal = AbortSignal.any([streams.signal, AbortSignal.timeout(4000)]);
  try {
    const [first, second, other] = await Promise.all([openEvents(base, member, signal), openEvents(base, member, signal), openEvents(base, admin, signal)]);
    const limit = "é".repeat((16 * 1024 - 2) / 2);
    expect((await member.post(`${root}/live`, { data: limit + "é" })).statusCode).toBe(400);
    expect((await member.post(`${root}/live`, {})).statusCode).toBe(400);
    expect((await member.post(`${root}/live`, { data: limit })).statusCode).toBe(200);
    expect((await admin.post(`${root}/live`, { data: { kind: "own-message" } })).statusCode).toBe(200);

    const expected = { type: "plugin", pluginId: "app_demo", data: limit };
    expect(await Promise.all([nextPluginEvent(first), nextPluginEvent(second), nextPluginEvent(other)])).toEqual([
      expected,
      expected,
      { type: "plugin", pluginId: "app_demo", data: { kind: "own-message" } },
    ]);
  } finally {
    streams.abort();
  }
});

it("reads cell presets with the same texts as Quick capture, even for a database viewer", async () => {
  const workspaceId = await admin.personalWorkspace();
  const database = (await admin.post("/api/databases", { workspaceId, parentId: null, title: "Test" })).json().database;
  const add = async (name: string, type: string, config = {}) =>
    (await admin.post(`/api/databases/${database.id}/properties`, { name, type, config })).json().property.id as string;
  const date = await add("When", "date");
  const person = await add("Who", "person");
  const select = await add("Mode", "select", { options: [{ id: "focus", name: "Focus", color: "green" }] });
  const number = await add("Minutes", "number");
  const title = database.properties.find((prop: { type: string }) => prop.type === "title").id;
  const memberId = await member.id();
  const url = `${root}/cells/${database.id}`;
  const opts = { now: "2027-01-23T09:30" };
  const values = { [date]: "today", [person]: "{{user}}, Boris", [select]: "Focus", [number]: "12,5", [title]: "ignored", missing: "ignored" };

  expect((await member.post(url, { values, opts })).statusCode).toBe(404);
  const shared = await admin.put(`/api/pages/${database.id}/shares`, { userId: memberId, role: "viewer" });
  expect(shared.statusCode, shared.body).toBe(200);
  const read = await member.post(url, { values, opts });
  expect(read.statusCode, read.body).toBe(200);
  expect(read.json().values).toEqual({
    [date]: { start: "2027-01-23", end: null },
    [person]: [memberId, await admin.id()],
    [select]: "Focus",
    [number]: 12.5,
  });

  // Someone Alice shares nothing with can't be found through a preset (no looking up who has an account here).
  await inviteUser(app, admin, { name: "Carol", email: "carol@example.com", password: "carol-password" });
  expect((await member.post(url, { values: { [person]: "carol@example.com" }, opts: { ...opts, strict: true } })).statusCode).toBe(400);
  expect((await member.post(url, { values: { [person]: "Carol", [number]: "3" }, opts: { ...opts, strict: false } })).json()).toEqual({
    values: { [number]: 3 },
  });

  const unreadable = { [date]: "nonsense date", [select]: "missing option", [number]: "2" };
  expect((await member.post(url, { values: unreadable, opts: { ...opts, strict: true } })).statusCode).toBe(400);
  expect((await member.post(url, { values: { [select]: "missing option" }, opts })).statusCode).toBe(400);
  expect((await member.post(url, { values: unreadable, opts: { ...opts, strict: false } })).json()).toEqual({ values: { [number]: 2 } });
  const page = await member.createPage(await member.personalWorkspace(), "Ordinary page");
  expect((await member.post(`${root}/cells/${page}`, { values })).statusCode).toBe(404);
});

it("stores hidden plugin sidebar items with the existing items and rejects malformed ids", async () => {
  const hidden = ["search", "plugin:app_demo", "plugin:ab", `plugin:a${"0".repeat(39)}`];
  const response = await member.put("/api/auth/me/sidebar", { hidden });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().user.sidebarHidden).toEqual(hidden);
  expect((await member.get("/api/auth/me")).json().user.sidebarHidden).toEqual(hidden);
  for (const junk of ["made_up", "plugin:a", "plugin:App", "plugin:1ab", "plugin:with-dash", "plugin:ab\n", `plugin:a${"0".repeat(40)}`]) {
    expect((await member.put("/api/auth/me/sidebar", { hidden: [junk] })).statusCode).toBe(400);
  }
  expect((await member.put("/api/auth/me/sidebar", { hidden: Array.from({ length: 51 }, (_, i) => `plugin:a${i}`) })).statusCode).toBe(400);
  expect((await member.get("/api/auth/me")).json().user.sidebarHidden).toEqual(hidden);
});
