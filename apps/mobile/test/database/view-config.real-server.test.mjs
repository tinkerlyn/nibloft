import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { readOutbox } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { advanceCatalogWindow } from "../fixtures/catalog-clock.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const ok = (response) => {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json();
};

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const root = makeTestTempDir("nibloft-real-view-config-");
  cleanup.push(() => removeTestTempDir(root));
  let catalogue = { profiles: [], accounts: [] };
  const secrets = new Map();
  const posts = [];
  const polls = [];
  let dropReply = false;
  let singleCommands = false;
  let now = Date.now();
  const connection = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalogue),
      saveCatalog: async (value) => {
        catalogue = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => secrets.get(key) ?? null,
      write: async (key, value) => {
        secrets.set(key, value);
      },
      remove: async (key) => {
        secrets.delete(key);
      },
    },
    transport: async (request) => {
      if (singleCommands && request.url.endsWith(mobileApiPrefix + "/commands") && JSON.parse(request.body).commands.length > 1) {
        throw new ConnectionError("request_too_large", { status: 413 });
      }
      const response = await local.transport(request);
      if (request.url.endsWith(mobileApiPrefix + "/commands")) {
        posts.push({ commands: JSON.parse(request.body).commands, response: JSON.parse(response.body) });
        if (dropReply) {
          dropReply = false;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      const params = new URL(request.url).searchParams;
      if (params.has("pendingCommands")) polls.push({ ids: params.get("pendingCommands").split(","), result: JSON.parse(response.body) });
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "view-config-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const signIn = async () => {
    const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    return connection.completeAuthorization(handle, await instance.approve(authorizeUrl, instance.cookie));
  };
  const identity = await signIn();
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
    canonicalOrigin: identity.issuer,
    accountId: identity.userId,
    instanceId: identity.instanceId,
  });
  cleanup.push(() => replica.close());
  const engine = SyncEngine.open(replica, {
    transport: connectionTransport(connection, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
    now: () => now,
    jitter: () => 0.5,
  });
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Test views" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await browser.post(db + "/properties", { name: "Amount", type: "number" }));
  const { id } = database.views[0];
  const selection = { databaseId: database.id };
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(connection, identity) });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  const read = async (scope = selection) => {
    const view = model.openView(scope);
    try {
      return (await view.read()).info;
    } finally {
      view.close();
    }
  };
  return {
    browser,
    db,
    id,
    engine,
    replica,
    model,
    selection,
    amount,
    read,
    posts,
    polls,
    space: workspaceId,
    signIn,
    forceSingles: () => {
      singleCommands = true;
    },
    drop: () => {
      dropReply = true;
    },
    next: () => {
      now += 1_000;
    },
    serverView: async () => ok(await browser.get(db)).database.views.find((view) => view.id === id),
    browserPatch: async (patch) => ok(await browser.patch(db + "/views/" + id, patch)),
    configure: (config) => model.changeView(selection, { kind: "update", id, patch: { config } }),
  };
}

it("merges independent settings, conflicts on the same setting, and reapplies with a new base", async () => {
  const f = await fixture();
  const filters = [{ propertyId: f.amount.id, operator: "gte", value: 7 }];
  const sorts = [{ propertyId: f.amount.id, direction: "desc" }];
  await f.configure({ filters });
  expect((await f.read()).view.config.filters).toEqual(filters);
  await f.browserPatch({ config: { sorts } });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(Object.keys(f.posts[0].commands[0].base)).toEqual(["config:filters"]);
  expect((await f.serverView()).config).toEqual({ filters, sorts });
  expect((await f.read()).view.config.filters).toEqual(filters);
  expect(await f.model.refresh(f.selection)).toBe("current");

  const wanted = [{ ...filters[0], value: 11 }];
  const concurrent = [{ ...filters[0], value: 19 }];
  await f.configure({ filters: wanted });
  await f.browserPatch({ config: { filters: concurrent, sorts } });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.serverView()).config).toEqual({ filters: concurrent, sorts });
  const [held] = await f.engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", values: { "config:filters": { intent: { value: wanted }, current: { value: concurrent } } } });
  await f.model.reapplyView(held.command.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.serverView()).config).toEqual({ filters: wanted, sorts });
  expect(await f.engine.readNotSent()).toEqual([]);
});

it("uses the applied ID from a projection to recover a lost reply and unblock the next queued edit", async () => {
  const f = await fixture();
  const newView = randomUUID();
  await f.model.changeView(f.selection, { kind: "create", id: newView, type: "list", name: "Offline list" });
  f.drop();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const creation = f.posts[0].commands[0];
  await f.model.changeView(f.selection, { kind: "update", id: newView, patch: { name: "Renamed" } });
  expect(await f.model.refresh(f.selection)).toBe("current");
  expect(f.polls.at(-1)).toMatchObject({ ids: [creation.id], result: { settledCommands: [creation.id] } });
  expect(await f.replica.read(
    "SELECT wire_id, target_id, scope_id, row_revisions FROM sync_command_proofs WHERE id = ?",
    [creation.id],
  )).toEqual([{ wire_id: creation.id, target_id: newView, scope_id: f.selection.databaseId, row_revisions: null }]);
  expect((await f.replica.readSnapshot((tx) => readOutbox(tx))).map(({ state }) => state)).toEqual(["queued"]);
  f.next();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.posts).toHaveLength(2);
  expect(f.posts[1].commands).toMatchObject([{ type: "view.update", dependsOn: [creation.id], base: { name: { commandId: creation.id } } }]);
  expect(ok(await f.browser.get(f.db)).database.views.filter(({ id }) => id === newView)).toMatchObject([{ name: "Renamed" }]);
  expect(await f.engine.readNotSent()).toEqual([]);
});

it("keeps an inherited placement independent and refuses its queued edit when the host becomes locked", async () => {
  const f = await fixture();
  const owner = { pageId: await f.browser.createPage(f.space, "Placement"), blockId: "linked" };
  const linked = { ...f.selection, owner };
  await f.model.follow(linked);
  expect(await f.model.refresh(linked)).toBe("current");
  expect((await f.read(linked)).schema.linked).toMatchObject({ inherited: true });
  const placementId = randomUUID();
  await f.model.changeView(linked, { kind: "update", id: f.id, placementId, patch: { name: "Linked view" } });
  expect((await f.read(linked)).view).toMatchObject({ id: placementId, name: "Linked view" });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.posts[0].commands).toMatchObject([
    { type: "view.create", payload: { id: placementId, owner, duplicateOf: f.id } },
    { type: "view.update", payload: { id: placementId, owner, name: "Linked view" } },
  ]);
  expect((await f.serverView()).name).not.toBe("Linked view");
  expect(await f.model.refresh(linked)).toBe("current");
  await f.model.changeView(linked, { kind: "update", id: placementId, patch: { name: "Locked edit" } });
  ok(await f.browser.patch("/api/pages/" + owner.pageId, { locked: true }));
  advanceCatalogWindow();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "locked" }]);
  expect((await f.read(linked)).canConfigureViews).toBe(false);
  expect((await f.read(linked)).view.name).toBe("Linked view");
});

it("uses the original creation proof when the creation is recovered in a different session", async () => {
  const f = await fixture();
  const id = randomUUID();
  await f.model.changeView(f.selection, { kind: "create", id, name: "Original creation", type: "table" });
  f.drop();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await f.model.changeView(f.selection, { kind: "update", id, patch: { name: "Device edit" } });
  ok(await f.browser.patch(f.db + "/views/" + id, { name: "Browser edit" }));

  await f.signIn();
  f.next();
  f.forceSingles();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.posts[1].response.outcomes).toMatchObject([{ reason: "already_created" }]);
  const createdCommand = f.posts[0].commands[0].id;
  expect(f.posts[2].commands).toMatchObject([{ base: { name: { commandId: createdCommand } }, dependsOn: [createdCommand] }]);
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "conflicted", values: { name: { intent: "Device edit", current: "Browser edit" } } }]);
  expect(ok(await f.browser.get(f.db)).database.views.find((view) => view.id === id).name).toBe("Browser edit");
});

it("does not adopt a newer field revision when a browser setting changes and then returns to its original value", async () => {
  const f = await fixture();
  await f.configure({ groupBy: f.amount.id });
  await f.browserPatch({ config: { groupBy: f.amount.id } });
  await f.browserPatch({ config: {} });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.serverView()).config).toEqual({});
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "conflicted", values: { "config:groupBy": { current: null } } }]);
});

it("edits a linked placement while its source database is locked and its host remains unlocked", async () => {
  const f = await fixture();
  const owner = { pageId: await f.browser.createPage(f.space, "Placement"), blockId: "linked" };
  const linked = { ...f.selection, owner };
  ok(await f.browser.patch("/api/pages/" + f.selection.databaseId, { locked: true }));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.model.follow(linked);
  expect(await f.model.refresh(linked)).toBe("current");
  expect((await f.read(linked)).schema.database).toMatchObject({ locked: true });
  expect((await f.read(linked)).canConfigureViews).toBe(true);
  const placementId = randomUUID();
  await f.model.changeView(linked, { kind: "update", id: f.id, placementId, patch: { name: "Linked view" } });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.model.refresh(linked)).toBe("current");
  expect((await f.read(linked)).view).toMatchObject({ id: placementId, name: "Linked view" });
  expect(await f.engine.readNotSent()).toEqual([]);
});
