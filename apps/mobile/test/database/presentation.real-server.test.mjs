import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const ok = (response) => {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json();
};
const idle = { phase: "idle" };

const layout = (id, name, properties = [], when) => ({
  id,
  name,
  ...(when && { when }),
  tabs: [
    {
      id: "tab",
      name: "",
      main: [{ id: "section", kind: "properties", title: name, folded: false, items: properties.map((propertyId) => ({ propertyId, show: "always" })) }],
      side: [],
    },
  ],
});
const doc = (layouts, properties = {}) => ({ format: 1, layouts, properties });

/** One iPad of one person, with their own replica. */
async function ipad(local, instance, browser) {
  const root = makeTestTempDir("nibloft-real-presentation-");
  cleanup.push(() => removeTestTempDir(root));
  let catalogue = { profiles: [], accounts: [] };
  const secrets = new Map();
  const posts = [];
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
    setOffline: (value) => {
      offline = value;
    },
    drop: () => {
      dropReply = true;
    },
    later: () => {
      now += 60_000;
    },
    open: async (selection) => {
      expect(await engine.sync()).toEqual(idle);
      await model.follow(selection);
      expect(await model.refresh(selection)).toBe("current");
    },
  };
}

async function fixture() {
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

it("carries the document to the iPad and back, with several changes made without a connection", async () => {
  const f = await fixture();
  const device = await ipad(f.local, f.instance, f.browser);
  const { databaseId, note } = f;
  await device.open({ databaseId });
  expect(await device.model.readPresentation({ databaseId })).toEqual({ version: 0, document: null, pending: false });

  const saved = doc([layout("a", "From the browser", [note])]);
  await f.save(0, saved);
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await device.model.readPresentation({ databaseId })).toEqual({ version: 1, document: saved, pending: false });

  device.setOffline(true);
  const [first, second] = [
    doc([layout("a", "First", [note])]),
    doc([layout("a", "Second"), layout("b", "Open", [note], { propertyId: f.project, isAnyOf: [f.open] })]),
  ];
  await device.model.changePresentation(databaseId, saved, first);
  await device.model.changePresentation(databaseId, first, second);
  expect(await device.model.readPresentation({ databaseId })).toEqual({ version: 1, document: second, pending: true });
  expect(await f.server()).toEqual({ version: 1, document: saved });

  device.setOffline(false);
  device.later();
  expect(await device.engine.sync()).toEqual(idle);
  expect(await f.server()).toEqual({ version: 3, document: second });
  expect(await device.model.readPresentation({ databaseId })).toMatchObject({ document: second });
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await device.model.readPresentation({ databaseId })).toEqual({ version: 3, document: second, pending: false });
  expect(await device.replica.read("SELECT 1 FROM sync_outbox")).toEqual([]);

  // Back to the standard page, based on the version the last one made.
  await device.model.changePresentation(databaseId, second, null);
  expect(await device.engine.sync()).toEqual(idle);
  expect(await f.server()).toEqual({ version: 4, document: null });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("doesn't save twice after a lost answer, and goes on with the next change", async () => {
  const f = await fixture();
  const device = await ipad(f.local, f.instance, f.browser);
  const { databaseId } = f;
  await device.open({ databaseId });
  const [first, second] = [doc([layout("a", "First")]), doc([layout("a", "Second")])];
  await device.model.changePresentation(databaseId, null, first);
  device.drop();
  expect(await device.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(await f.server()).toEqual({ version: 1, document: first });
  await device.model.changePresentation(databaseId, first, second);
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await device.model.readPresentation({ databaseId })).toMatchObject({ document: second, pending: true });
  device.later();
  expect(await device.engine.sync()).toEqual(idle);
  expect(await f.server()).toEqual({ version: 2, document: second });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("keeps what somebody else saved meanwhile, and the iPad's change in Not sent", async () => {
  const f = await fixture();
  const device = await ipad(f.local, f.instance, f.browser);
  const { databaseId } = f;
  await device.open({ databaseId });
  const [mine, theirs] = [doc([layout("a", "Mine")]), doc([layout("a", "Theirs")])];
  await device.model.changePresentation(databaseId, null, mine);
  await f.save(0, theirs);
  expect(await device.engine.sync()).toEqual(idle);
  expect(await f.server()).toEqual({ version: 1, document: theirs });
  const [held] = await device.engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", command: { type: "presentation.update", payload: { document: mine } } });
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await device.model.readPresentation({ databaseId })).toEqual({ version: 1, document: theirs, pending: false });
  // Made again on top of what is there now, it replaces the one that was held.
  await device.model.changePresentation(databaseId, theirs, mine, held.command.id);
  expect(await device.engine.sync()).toEqual(idle);
  expect(await f.server()).toEqual({ version: 2, document: mine });
  expect(await device.engine.readNotSent()).toEqual([]);
});

it("gives a person with one row their part only, which they can't change", async () => {
  const f = await fixture();
  const { databaseId, item, note, project, open, secret } = f;
  const guest = await inviteUser(f.instance.app, f.browser, { name: "Guest", email: "guest@example.test", password: "guest-password", locale: "en" });
  for (const id of [item, open]) ok(await f.browser.put(`/api/pages/${id}/shares`, { userId: await guest.id(), role: "editor" }));
  await f.save(
    0,
    doc([layout("s", "Secret layout", [note], { propertyId: project, isAnyOf: [secret] })], { [note]: { propertyId: project, isAnyOf: [open, secret] } }),
  );
  const device = await ipad(f.local, f.instance, guest);
  const selection = { databaseId, rowId: item };
  await device.open(selection);
  const part = doc([], { [note]: { propertyId: project, isAnyOf: [open] } });
  expect(await device.model.readPresentation(selection)).toEqual({ version: null, document: part, pending: false });
  const stored = JSON.stringify(await device.replica.read("SELECT body FROM database_frames"));
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("Secret layout");
  await expect(device.model.changePresentation(databaseId, part, null)).rejects.toThrow();

  ok(await f.browser.put(`/api/pages/${secret}/shares`, { userId: await guest.id(), role: "viewer" }));
  expect(await device.model.refresh(selection)).toBe("current");
  expect((await device.model.readPresentation(selection)).document.layouts).toHaveLength(1);
});
