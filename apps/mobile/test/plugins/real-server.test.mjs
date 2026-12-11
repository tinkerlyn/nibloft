import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { commitDatabaseCell } from "../../src/database/writes";
import { rowDefaults } from "../../src/database/defaults";
import { RatingConflict } from "../../src/plugins/rating/conflict";
import { ratingEdit } from "../../src/plugins/rating/value";
import { canWritePluginCell } from "../../src/plugins/registry";
import { applyView, computeCalc } from "../../src/reuse/database";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { ok, opaqueValue, seedPluginData } from "./server-data.mjs";

const cleanups = [];
let fixture;
let nextInstance = 0;
beforeAll(async () => {
  fixture = await startConnectionServers();
}, 120_000);
afterAll(async () => fixture?.close());
afterEach(async () => {
  for (const instance of fixture?.instances ?? []) instance.setOffline(false);
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function setup({ pages = false } = {}) {
  const instance = fixture.instances[nextInstance++ % fixture.instances.length];
  const data = await seedPluginData(instance, { viewSettings: true, pages });
  const { browser, rating, first, route, databaseId } = data;
  let catalog = { profiles: [], accounts: [] };
  let pluginReply;
  const credentials = new Map();
  const commands = [];
  const deps = {
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (next) => (catalog = structuredClone(next)),
      loadRevocations: async () => [],
      saveRevocations: async () => undefined,
      read: async (key) => structuredClone(credentials.get(key) ?? null),
      write: async (key, value) => credentials.set(key, structuredClone(value)),
      remove: async (key) => credentials.delete(key),
    },
    transport: async (request) => {
      if (pluginReply && request.url.endsWith("/api/plugins")) return pluginReply(request);
      const reply = await fixture.transport(request);
      if (request.url.endsWith(mobileApiPrefix + "/commands")) commands.push(...JSON.parse(request.body).commands);
      return reply;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "rating-integration" }),
  };
  const connection = new ConnectionClient(deps);
  const profile = await connection.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  const directory = makeTestTempDir("nibloft-rating-");
  cleanups.push(() => removeTestTempDir(directory));
  const selection = { databaseId };
  const open = async () => {
    const replica = await new ReplicaManager(nodeSql, nodeFiles(directory)).open(replicaIdentity);
    cleanups.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(connection, identity),
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
    });
    const model = new DatabaseModel(replica, {
      accountId: identity.userId,
      sync: engine,
      transport: databaseTransport(connection, identity),
      plugins: () => connection.getSnapshot().profiles.find(({ profile }) => profile.instanceId === identity.instanceId)?.profile.plugins,
    });
    const view = model.openView(selection);
    cleanups.push(async () => view.close());
    return { replica, engine, model, view };
  };
  const account = await open();
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await account.model.follow(selection);
  expect(await account.model.refresh(selection)).toBe("current");
  const readBrowser = async () => ok(await browser.get(route + "/rows/" + first.id)).row.values;
  const browserEdit = async (value) => browser.patch(route + "/rows/" + first.id, { values: { [rating.id]: value } });
  return {
    ...data,
    ...account,
    open,
    selection,
    directory,
    replicaIdentity,
    profile,
    connection,
    identity,
    commands,
    instance,
    readBrowser,
    browserEdit,
    setPluginReply: (reply) => {
      pluginReply = reply;
    },
    restartConnection: () => new ConnectionClient(deps),
  };
}

it("replays a rating saved before SIGKILL exactly once and preserves the other plugin's bytes", async () => {
  const f = await setup();
  const { rating, external, note, first, selection, directory, replicaIdentity } = f;
  expect(canWritePluginCell(rating, "4", f.profile.plugins)).toBe(true);
  f.instance.setOffline(true);
  await f.replica.close();
  const cli = fileURLToPath(new URL("../../../server/node_modules/tsx/dist/cli.mjs", import.meta.url));
  const runner = fileURLToPath(new URL("crash-rating.mts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [cli, runner, directory, JSON.stringify({ identity: replicaIdentity, selection, rowId: first.id, ratingId: rating.id, plugins: f.profile.plugins })],
    {
      timeout: 90_000,
      encoding: "utf8",
    },
  );
  expect(result.signal === "SIGKILL" || result.status === 137, result.stderr).toBe(true);
  const id = result.stdout.trim();
  expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);

  const { model, view, engine } = await f.open();
  expect((await view.readRow(first.id)).row.values).toMatchObject({ [rating.id]: "4", [external.id]: opaqueValue });
  const { info } = await view.readRowWindow(first.id);
  await commitDatabaseCell(model, selection, info, true, first.id, note, "Edited offline");
  expect((await view.readRow(first.id)).row.values[external.id]).toBe(opaqueValue);
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.refresh(selection);
  await engine.sync();
  expect(f.commands.filter((command) => command.id === id)).toHaveLength(1);
  expect(f.commands.map((command) => command.payload.values)).toEqual([{ [rating.id]: "4" }, { [note.id]: "Edited offline" }]);
  expect(await f.readBrowser()).toMatchObject({ [rating.id]: "4", [external.id]: opaqueValue, [note.id]: "Edited offline" });

  await model.setCells(selection, first.id, { [rating.id]: ratingEdit("4", { tap: 4 }) }, { expected: { [rating.id]: "4" } });
  expect((await view.readRow(first.id)).row.values[rating.id] ?? null).toBeNull();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await f.readBrowser())[rating.id] ?? null).toBeNull();
  expect((await f.readBrowser())[external.id]).toBe(opaqueValue);
}, 150_000);

it.each(["browser-first", "ipad-first"])(
  "reconciles an edit of the same rating with %s",
  async (order) => {
    const f = await setup();
    const { rating, first, engine, view, model, selection } = f;
    const command = await model.setCells(selection, first.id, { [rating.id]: ratingEdit("3", { tap: 4 }) }, { expected: { [rating.id]: "3" } });
    if (order === "browser-first") ok(await f.browserEdit("2"));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (order === "ipad-first") {
      expect((await f.readBrowser())[rating.id]).toBe("4");
      ok(await f.browserEdit("2"));
    }
    await model.refresh(selection);
    expect((await f.readBrowser())[rating.id]).toBe("2");
    expect((await view.readRow(first.id)).row.values[rating.id]).toBe("2");
    expect((await model.readWriteFailures(selection)).map(({ command: failed }) => failed.id)).toEqual(order === "browser-first" ? [command] : []);
  },
  120_000,
);

it("uses the browser text filter, sort and summary both before and after an offline rating edit", async () => {
  const f = await setup();
  const { rating, first, model, selection, view, route, browser, config } = f;
  const { database } = ok(await browser.get(route));
  async function parity(titles, unique) {
    const rows = applyView({ ...database, people: {}, related: {}, rollupTargets: {}, locale: "en", timeZone: "UTC" }, config);
    expect(rows.map(({ title }) => title)).toEqual(titles);
    expect(
      computeCalc(
        "count_unique",
        rows.map(({ values }) => values[rating.id]),
        "plugin",
      ),
    ).toEqual({ kind: "count", value: unique });
    const window = await view.read();
    expect(window.rows.map(({ row }) => row.title)).toEqual(titles);
    expect(window.info.summaries[rating.id].value).toEqual({ kind: "count", value: unique });
  }
  await parity(["Second observation", "First observation"], 2);
  f.instance.setOffline(true);
  const next = ratingEdit("3", { tap: 3 });
  await model.setCells(selection, first.id, { [rating.id]: next }, { expected: { [rating.id]: "3" } });
  database.rows.find((row) => row.id === first.id).values[rating.id] = next;
  await parity(["Second observation"], 1);
}, 120_000);

it("keeps a disabled instance's existing rating readable after discovery and refuses native writes", async () => {
  const f = await setup();
  ok(await f.browser.patch("/api/admin/plugins/rating", { enabled: false }));
  const profile = await f.connection.checkServerProfile(f.identity);
  const catalog = profile.plugins;
  expect(catalog.find(({ id }) => id === "rating").enabled).toBe(false);
  expect(f.connection.getSnapshot().profiles[0].profile.plugins).toEqual(catalog);
  expect(canWritePluginCell(f.rating, "2", catalog)).toBe(false);
  await expect(f.model.setCells(f.selection, f.first.id, { [f.rating.id]: "2" }, { expected: { [f.rating.id]: "3" } })).rejects.toThrow(
    "plugin property cannot be edited",
  );
  expect((await f.view.readRow(f.first.id)).row.values[f.rating.id]).toBe("3");
  expect((await f.browserEdit(2)).statusCode).toBe(400);
}, 120_000);

it("refuses opaque, noncanonical and unbased writes without losing any of the row", async () => {
  const { model, view, selection, first, rating, external, note, replica } = await setup();
  const edit = (values, base) => model.setCells(selection, first.id, values, { expected: base });
  await expect(edit({ [external.id]: "changed", [note.id]: "changed" }, { [external.id]: opaqueValue })).rejects.toThrow("plugin property cannot be edited");
  await expect(edit({ [rating.id]: "6" }, { [rating.id]: "3" })).rejects.toThrow("plugin property cannot be edited");
  await expect(edit({ [rating.id]: "" }, { [rating.id]: "3" })).rejects.toThrow("plugin property cannot be edited");
  await expect(edit({ [rating.id]: "4" })).rejects.toThrow("plugin property cannot be edited");
  await expect(edit({ [rating.id]: "4" }, {})).rejects.toThrow("plugin property cannot be edited");
  await expect(model.createRow(selection, { id: randomUUID(), values: { [external.id]: opaqueValue } })).rejects.toThrow("plugin property cannot be edited");
  await expect(model.createRow(selection, { id: randomUUID(), values: { [rating.id]: "3.5" } })).rejects.toThrow("plugin property cannot be edited");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect((await view.readRow(first.id)).row.values).toMatchObject({ [rating.id]: "3", [external.id]: opaqueValue, [note.id]: "Original" });
}, 120_000);

it("keeps both relation authorization and the rating comparison in a mixed cell write", async () => {
  const { browser, databaseId, engine, first, model, rating, readBrowser, replica, route, selection, view } = await setup();
  const linked = ok(await browser.post(route + "/rows", { title: "Linkable observation" })).row;
  const { property: relation } = ok(await browser.post(route + "/properties", { name: "Related observations", type: "relation", config: { databaseId } }));
  expect(await model.refresh(selection)).toBe("current");
  const edit = (related, expected) =>
    model.setCells(
      selection,
      first.id,
      { [rating.id]: "4", [relation.id]: [related] },
      {
        expected: { [rating.id]: expected },
        checkAdvancedChoices: true,
      },
    );
  await expect(edit(randomUUID(), "3")).rejects.toThrow("related row is unavailable");
  await expect(edit(linked.id, "2")).rejects.toBeInstanceOf(RatingConflict);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  await edit(linked.id, "3");
  const expected = { [rating.id]: "4", [relation.id]: [linked.id] };
  expect((await view.readRow(first.id)).row.values).toMatchObject(expected);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await readBrowser()).toMatchObject(expected);
}, 120_000);

it("prefills an enabled rating from the view filter and keeps unsupported, disabled and invalid plugin values out", async () => {
  const { view, identity, external, note, rating, profile, model, selection, engine, browser, route, connection } = await setup();
  const { info } = await view.read();
  const filtered = (value) => ({
    ...info,
    view: {
      ...info.view,
      config: {
        filters: [
          { propertyId: external.id, operator: "is", value: opaqueValue },
          { propertyId: rating.id, operator: "is", value },
          { propertyId: note.id, operator: "is", value: "From the view" },
        ],
      },
    },
  });
  const values = rowDefaults(filtered("5"), identity.userId, 0, undefined, profile.plugins).values;
  expect(values).toEqual({ [note.id]: "From the view", [rating.id]: "5" });
  const id = randomUUID();
  await model.createRow(selection, { id, values });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await browser.get(route + "/rows/" + id)).row.values[rating.id]).toBe("5");
  expect(rowDefaults(filtered("3.5"), identity.userId, 0, undefined, profile.plugins).values).toEqual({ [note.id]: "From the view" });
  expect(rowDefaults(filtered("5"), identity.userId, 0).values).toEqual({ [note.id]: "From the view" });
  ok(await browser.patch("/api/admin/plugins/rating", { enabled: false }));
  const refreshed = await connection.checkServerProfile(identity);
  expect(rowDefaults(filtered("5"), identity.userId, 0, undefined, refreshed.plugins).values).toEqual({ [note.id]: "From the view" });
  await expect(model.createRow(selection, { id: randomUUID(), values })).rejects.toThrow("plugin property cannot be edited");
}, 120_000);

it("rejects a stale second selection even when two writes start from the same projection", async () => {
  const { model, view, selection, first, rating, replica } = await setup();
  const info = (await view.readRowWindow(first.id)).info;
  const edit = (value) => commitDatabaseCell(model, selection, info, true, first.id, rating, value, undefined, "3");
  const writes = await Promise.allSettled([edit("4"), edit(null)]);
  const won = writes[0].status === "fulfilled" ? "4" : null;
  expect(writes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(writes.find(({ status }) => status === "rejected").reason).toMatchObject({ current: won });
  expect(await replica.read("SELECT id FROM sync_outbox")).toHaveLength(1);
  expect((await view.readRow(first.id)).row.values[rating.id]).toBe(won);
}, 120_000);

it("protects the observed rating and applies the same late row-lock gate as common cells", async () => {
  const { model, view, selection, first, rating, browser, browserEdit, replica } = await setup();
  const observed = (await view.readRowWindow(first.id)).info;
  const write = (from, value, canEdit = true) => commitDatabaseCell(model, selection, observed, canEdit, first.id, rating, value, undefined, from);
  ok(await browserEdit("2"));
  await model.refresh(selection);
  await expect(write("3", "4")).rejects.toBeInstanceOf(RatingConflict);
  await expect(write("2", "4", false)).rejects.toThrow("cannot be edited");
  ok(await browser.patch("/api/pages/" + first.id, { locked: true }));
  // Ordinary database rows can be absent from the sidebar delta. Model the
  // catalog lock arriving after a grid or inspector has calculated its gate.
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "INSERT OR REPLACE INTO sync_frames VALUES (?, ?)", ["page:" + first.id, JSON.stringify({ locked: true })]);
  });
  await expect(write("2", "4")).rejects.toThrow("row is locked");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
}, 120_000);

it("keeps the rating editable when the database itself is locked", async () => {
  const { model, view, selection, first, rating, browser, engine, databaseId, readBrowser } = await setup();
  ok(await browser.patch("/api/pages/" + databaseId, { locked: true }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.refresh(selection);
  const { info } = await view.readRowWindow(first.id);
  expect(info.schema.database.locked).toBe(true);
  await commitDatabaseCell(model, selection, info, true, first.id, rating, "4", undefined, "3");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await readBrowser())[rating.id]).toBe("4");
}, 120_000);

it("preserves the Document plugin wire bytes when an iPad renames the page and the browser reads it back", async () => {
  const { browser, engine, instance, documentId } = await setup({ pages: true });
  const sql = instance.app.db.$client.prepare("SELECT content_state FROM pages WHERE id = ?");
  const before = sql.get(documentId).content_state;
  expect(before.byteLength).toBeGreaterThan(0);
  const seen = await engine.revisions(documentId);
  instance.setOffline(true);
  await engine.enqueue(
    {
      type: "page.rename",
      payload: { id: documentId, title: "Renamed on the iPad" },
      base: { title: seen.target.fields.title.revision },
      dependsOn: [],
    },
    {},
    seen,
  );
  instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await browser.get("/api/pages/" + documentId)).page.title).toBe("Renamed on the iPad");
  expect(sql.get(documentId).content_state).toEqual(before);
  const content = ok(await browser.get("/api/pages/" + documentId + "/content"));
  expect(JSON.stringify(content)).toContain("plugin_map__map");
}, 120_000);

it("a rating queued offline is applied by the server after the admin disables the plugin", async () => {
  const f = await setup();
  const { rating, first, engine, model, selection, browser, readBrowser } = f;
  f.instance.setOffline(true);
  await model.setCells(selection, first.id, { [rating.id]: "4" }, { expected: { [rating.id]: "3" } });
  f.instance.setOffline(false);
  ok(await browser.patch("/api/admin/plugins/rating", { enabled: false }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await readBrowser())[rating.id]).toBe("4");
}, 120_000);

it("a transient plugin-list failure during a profile check keeps the cached catalogue", async () => {
  const f = await setup();
  expect(canWritePluginCell(f.rating, "2", f.connection.getSnapshot().profiles[0].profile.plugins)).toBe(true);
  const timeouts = [];
  f.setPluginReply((request) => {
    timeouts.push(request.timeoutMs);
    throw new Error("timeout");
  });
  const checked = await f.connection.checkServerProfile(f.identity);
  const cached = f.connection.getSnapshot().profiles[0].profile.plugins;
  expect(checked.plugins).toEqual(f.profile.plugins);
  expect(canWritePluginCell(f.rating, "2", cached)).toBe(true);
  expect((await f.connection.connectServer(f.identity.issuer)).plugins).toEqual(cached);
  expect(timeouts).toEqual([2_000, 2_000]);
}, 120_000);

it("publishes and persists refreshed enablement, including a successful empty catalogue", async () => {
  const f = await setup();
  const ratingInfo = (plugins) => plugins?.find(({ id }) => id === "rating");
  const restart = async () => {
    const fresh = f.restartConnection();
    await fresh.initialize();
    return fresh.getSnapshot().profiles[0].profile.plugins;
  };
  ok(await f.browser.patch("/api/admin/plugins/rating", { enabled: false }));
  await f.connection.checkServerProfile(f.identity);
  expect(ratingInfo(f.connection.getSnapshot().profiles[0].profile.plugins)?.enabled).toBe(false);
  expect(ratingInfo(await restart())?.enabled).toBe(false);
  f.setPluginReply(() => ({ status: 200, headers: {}, body: JSON.stringify({ plugins: [] }) }));
  expect((await f.connection.checkServerProfile(f.identity)).plugins).toEqual([]);
  expect(await restart()).toEqual([]);
}, 120_000);

it("iPad neighbouring, title and rating edits keep the opaque value bytes in the stored props", async () => {
  const f = await setup();
  const { model, view, selection, first, external, note, engine, rating } = f;
  const { info } = await view.readRowWindow(first.id);
  const title = info.schema.properties.find((p) => p.type === "title");
  await commitDatabaseCell(model, selection, info, true, first.id, note, "Edited");
  await commitDatabaseCell(model, selection, info, true, first.id, title, "Renamed row");
  await commitDatabaseCell(model, selection, info, true, first.id, rating, "5", undefined, "3");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const values = await f.readBrowser();
  expect(values[external.id]).toBe(opaqueValue);
  const sql = f.instance.app.db.$client.prepare("SELECT props FROM pages WHERE id = ?");
  const raw = sql.get(first.id).props;
  expect(String(raw)).toContain(JSON.stringify(opaqueValue).slice(1, -1));
}, 120_000);
