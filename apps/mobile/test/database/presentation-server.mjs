// One iPad and one database of items with projects, on a real server: for the tests of the arrangement of item pages.
import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

export const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
export const ok = (response) => {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json();
};
export const idle = { phase: "idle" };

/** One iPad of one person, with their own replica. */
export async function ipad(local, instance, browser) {
  const root = makeTestTempDir("nibloft-real-presentation-");
  cleanup.push(() => removeTestTempDir(root));
  let catalogue = { profiles: [], accounts: [] };
  const secrets = new Map();
  const posts = [];
  const requests = [];
  let offline = false;
  let dropReply = false;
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
      if (offline) throw new ConnectionError("offline");
      requests.push(request.url);
      const response = await local.transport(request);
      if (request.url.endsWith(mobileApiPrefix + "/commands")) {
        posts.push(JSON.parse(request.body).commands);
        if (dropReply) {
          dropReply = false;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "presentation-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl, browser.cookie));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
    canonicalOrigin: identity.issuer,
    accountId: identity.userId,
    instanceId: identity.instanceId,
  });
  cleanup.push(() => replica.close());
  let now = Date.now();
  const engine = SyncEngine.open(replica, {
    transport: connectionTransport(connection, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
    now: () => now,
    jitter: () => 0.5,
  });
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(connection, identity) });
  return {
    engine,
    model,
    replica,
    posts,
    requests,
    connection,
    identity,
    now: () => now,
    setOffline: (value) => {
      offline = value;
    },
    drop: () => {
      dropReply = true;
    },
    later: (time = 60_000) => {
      now += time;
    },
    open: async (selection) => {
      expect(await engine.sync()).toEqual(idle);
      await model.follow(selection);
      expect(await model.refresh(selection)).toBe("current");
    },
  };
}

export async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const workspaceId = await browser.personalWorkspace();
  const create = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database;
  const row = async (database, title, values = {}) =>
    ok(await browser.post(`/api/databases/${database.id}/rows`, { values: { [database.properties[0].id]: title, ...values } })).row.id;
  const projects = await create("Projects");
  const items = await create("Items");
  const property = async (name, type, config = {}) => ok(await browser.post(`/api/databases/${items.id}/properties`, { name, type, config })).property.id;
  const project = await property("Project", "relation", { databaseId: projects.id });
  const note = await property("Note", "text");
  const [open, secret] = [await row(projects, "Open"), await row(projects, "Secret")];
  const item = await row(items, "Item", { [project]: [open] });
  const url = `/api/databases/${items.id}/presentation`;
  return {
    local,
    instance,
    browser,
    databaseId: items.id,
    project,
    note,
    open,
    secret,
    item,
    server: async () => ok(await browser.get(url)),
    save: async (baseVersion, document) => ok(await browser.put(url, { baseVersion, document })),
  };
}
