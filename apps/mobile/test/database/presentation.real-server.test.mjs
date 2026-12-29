import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client, inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { rowSections } from "../../src/database/rowSections";
import { tableColumns } from "../../src/database/table/columns";
import { orderedColumns } from "../../src/reuse/database";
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

const part = (id, title, items, extra = {}) => ({
  id,
  kind: "properties",
  title,
  folded: false,
  items: items.map((propertyId) => ({ propertyId, show: "always" })),
  ...extra,
});
const sections = (main, properties) => doc([{ id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] }], properties);

const table = async (f) => ok(await f.browser.get(`/api/databases/${f.databaseId}`)).database;

/** What the page of a row lists, by name: its sections, and how many are hidden. */
function lines(document, folds, columns, values) {
  const properties = columns.filter(({ type }) => type !== "title");
  const { sections, hidden } = rowSections({ document, folds, properties, values, view: "all" });
  return [...sections.map(({ title, properties }) => [title, ...properties.map(({ name }) => name)]), hidden.length];
}
async function listed(device, selection, rowId = selection.rowId) {
  const view = device.model.openView(selection, { rowPageId: rowId });
  try {
    const { info, rows, arrangement } = await view.readRowWindow(rowId);
    return lines(arrangement.document, arrangement.folds, info.schema.properties, rows[0].row.values);
  } finally {
    view.close();
  }
}

it("arranges the page of a row as saved on the web, applies a project changed offline at once, and sends it", async () => {
  const f = await fixture();
  const device = await ipad(f.local, f.instance, f.browser);
  const { databaseId, item, project, note, secret } = f;
  await device.open({ databaseId });
  expect(await listed(device, { databaseId }, item)).toEqual([["", "Tags", "Project", "Note"], 0]);
  await f.save(0, sections([part("s", "Of the project", [note], { when: { propertyId: project, isAnyOf: [secret] } })]));
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await listed(device, { databaseId }, item)).toEqual([["", "Tags", "Project"], 1]);

  device.setOffline(true);
  await device.model.setCells({ databaseId }, item, { [project]: [secret] });
  const shown = [["Of the project", "Note"], ["", "Tags", "Project"], 0];
  expect(await listed(device, { databaseId }, item)).toEqual(shown);
  // A new row is filled in on its page, which follows its project too.
  const made = await device.model.createRow({ databaseId }, { id: randomUUID(), values: { [project]: [secret] }, pageType: "document" });
  const rows = async () => (await table(f)).rows;
  expect(await rows()).toHaveLength(1);

  device.setOffline(false);
  device.later();
  expect(await device.engine.sync()).toEqual(idle);
  expect((await rows()).map(({ values }) => values[project])).toEqual([[secret], [secret]]);
  expect(await device.model.refresh({ databaseId })).toBe("current");
  expect(await listed(device, { databaseId }, item)).toEqual(shown);
  expect(made).toBeTruthy();
  const added = (await rows()).find(({ id }) => id !== item).id;
  expect(await listed(device, { databaseId }, added)).toEqual(shown);
});

it("shows the columns of a table that the web shows after an arrangement is saved, and leaves a column to whoever switched it", async () => {
  const f = await fixture();
  const device = await ipad(f.local, f.instance, f.browser);
  const { databaseId, project, note, open, secret } = f;
  const selection = { databaseId };
  const onlySecret = ok(await f.browser.post(`/api/databases/${databaseId}/views`, { name: "Of the project", type: "table" })).view.id;
  ok(
    await f.browser.patch(`/api/databases/${databaseId}/views/${onlySecret}`, {
      config: { filters: [{ propertyId: project, operator: "contains", rowIds: [secret] }] },
    }),
  );
  await device.open(selection);
  /** By view: the columns that each of the two draws. */
  const both = async () => {
    const { properties, views } = await table(f);
    const web = views.map(({ config }) =>
      orderedColumns(properties, config.columns).flatMap(({ col, prop }) => (col.hidden && prop.type !== "title" ? [] : [prop.name])),
    );
    const ipad = [];
    for (const { id } of views) {
      const view = device.model.openView(selection, { viewId: id });
      const { info } = await view.read();
      view.close();
      const { config } = info.views.find((entry) => entry.id === id);
      ipad.push(tableColumns(info.schema.properties, config.columns, 1000, 1).map(({ prop }) => prop.name));
    }
    return { web, ipad };
  };
  const refresh = async () => expect(await device.model.refresh(selection)).toBe("current");
  const all = ["Name", "Tags", "Project", "Note"];
  const without = ["Name", "Tags", "Project"];
  await refresh();
  expect(await both()).toEqual({ web: [all, all], ipad: [all, all] });

  const when = (...isAnyOf) => ({ [note]: { propertyId: project, isAnyOf } });
  await f.save(0, sections([part("s", "", [note, project])], when(secret)));
  await refresh();
  // The view of that project alone keeps the column.
  expect(await both()).toEqual({ web: [without, all], ipad: [without, all] });

  // Somebody shows it in the first view on the iPad, as its list of columns does.
  const [first] = (await table(f)).views;
  const view = device.model.openView(selection, { viewId: first.id });
  const { info } = await view.read();
  view.close();
  const columns = orderedColumns(info.schema.properties, info.views.find(({ id }) => id === first.id).config.columns).map(({ col }) =>
    col.propertyId === note ? { ...col, hidden: !col.hidden } : col,
  );
  await device.model.changeView(selection, { kind: "update", id: first.id, patch: { config: { columns } } });
  device.later();
  expect(await device.engine.sync()).toEqual(idle);
  await refresh();
  expect(await both()).toEqual({ web: [all, all], ipad: [all, all] });
  // It is theirs from then on: another condition hides it in the other view only.
  await f.save(1, sections([], when(open)));
  await refresh();
  expect(await both()).toEqual({ web: [all, without], ipad: [all, without] });
});

it.each([false, true])("arranges each row by its own part for somebody who has two rows (access to a part: %s)", async (on) => {
  usePartialDatabases(on);
  cleanup.push(async () => usePartialDatabases(false));
  const f = await fixture();
  const { databaseId, item, project, note, open, secret } = f;
  const guest = await inviteUser(f.instance.app, f.browser, { name: "Guest", email: "guest@example.test", password: "guest-password", locale: "en" });
  const title = (await table(f)).properties.find(({ type }) => type === "title").id;
  const other = ok(await f.browser.post(`/api/databases/${databaseId}/rows`, { values: { [title]: "Other", [project]: [secret] } })).row.id;
  for (const id of [item, other, open]) ok(await f.browser.put(`/api/pages/${id}/shares`, { userId: await guest.id(), role: "editor" }));
  await f.save(
    0,
    sections([
      part("a", "Open", [note], { when: { propertyId: project, isAnyOf: [open] } }),
      part("b", "Secret part", [project], { when: { propertyId: project, isAnyOf: [secret] } }),
    ]),
  );
  const device = await ipad(f.local, f.instance, guest);
  const pages = [item, other].map((rowId) => ({ databaseId, rowId }));
  const shown = [];
  for (const selection of pages) {
    await device.open(selection);
    const web = ok(await guest.get(`/api/databases/${databaseId}/rows/${selection.rowId}`));
    const { document } = ok(await guest.get(`/api/databases/${databaseId}/presentation?${new URLSearchParams({ row: selection.rowId })}`));
    expect((await device.model.readPresentation(selection)).document).toEqual(document);
    shown.push(await listed(device, selection));
    expect(shown.at(-1)).toEqual(lines(document, {}, web.properties, web.row.values));
  }
  // Without access to a part, the link to a project of a database that isn't theirs is no value for either of the two.
  const unmet = [["", "Tags", "Project"], 1];
  expect(shown).toEqual([on ? [["Open", "Note"], ["", "Tags", "Project"], 0] : unmet, unmet]);
  // The project they can't read, and what is there for it, isn't on the iPad.
  const stored = JSON.stringify(await device.replica.read("SELECT body FROM database_frames"));
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("Secret part");
});
