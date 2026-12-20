// The person picker of a database's person cell against the real server (archive issue 270): the iPad offers the
// browser picker's people for an editor, a guest with one shared row and a member of a second space, online and
// offline after a relaunch; the kept copy goes when access ends; a queued edit naming someone disabled meanwhile is
// refused and shown in Changes not sent; an older server keeps the earlier behaviour.
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { inviteUser } from "../../../server/test/helpers.ts";
import { personChoices } from "../../src/database/cells/advanced/people";
import { collectDatabaseFailures, describeDatabaseFailure } from "../../src/database/notSent";
import { tIn } from "../../src/reuse/i18n";
import { forgetDirectories } from "../../src/people/store";
import { purgeReplicaDerivedData } from "../../src/storage";
import { withPersonDirectories } from "../people/migrations";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const t = (key, params) => tIn("en", key, params);
const migrations = withPersonDirectories();
const browserPicker = async (client) => ok(await client.get("/api/users")).users.map(({ id, name }) => ({ id, name }));

async function world({ olderServer = false } = {}) {
  const f = await fixture(cleanup);
  const app = f.instance.app;
  const admin = f.browser;
  const root = makeTestTempDir("nibloft-people-devices-");
  cleanup.push(() => removeTestTempDir(root));
  const person = async (name) => {
    const client = await inviteUser(app, admin, { name, email: name.split(" ")[0].toLowerCase() + "@example.test", password: "people-passphrase" });
    return { client, id: await client.id(), name };
  };
  const editor = await person("Ada Editor");
  const recruit = await person("Rita Recruit");
  const guest = await person("Gwen Guest");
  const outsider = await person("Olga Outsider");
  const colleague = await person("Otto Colleague");
  const team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const member of [editor, recruit]) ok(await admin.put(`/api/workspaces/${team}/members`, { userId: member.id, role: "editor" }));
  const { database } = ok(await admin.post("/api/databases", { workspaceId: team, parentId: null, title: "Tasks" }));
  const db = "/api/databases/" + database.id;
  const owner = ok(await admin.post(db + "/properties", { type: "person", name: "Owner" })).property.id;
  const { row } = ok(await admin.post(db + "/rows", { title: "Shared row", values: { [owner]: [editor.id] } }));
  app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(guest.id);
  ok(await admin.put(`/api/pages/${row.id}/shares`, { userId: guest.id, role: "editor" }));
  const elsewhere = ok(await outsider.client.post("/api/workspaces", { name: "Elsewhere" })).workspace.id;
  ok(await outsider.client.put(`/api/workspaces/${elsewhere}/members`, { userId: colleague.id, role: "editor" }));
  const theirs = ok(await outsider.client.post("/api/databases", { workspaceId: elsewhere, parentId: null, title: "Their tasks" })).database;

  const peopleRequests = [];
  const peopleRoute = { unavailable: false };
  if (olderServer) {
    // The discovery and routes of a server from before the directory.
    f.intercept(async (path) => {
      if (path.endsWith("/database/people")) {
        peopleRequests.push(path);
        return { status: 404, headers: { "content-type": "application/json" }, body: '{"error":"not_found","message":"Not found"}' };
      }
      if (path !== "/api/mobile/discovery") return;
      const real = await app.inject({ method: "GET", url: path });
      const body = real.json();
      delete body.operations.database.people;
      return { status: 200, headers: { "content-type": "application/json", etag: '"older-server"' }, body: JSON.stringify(body) };
    });
  } else {
    f.intercept(async (path) => {
      if (!path.endsWith("/database/people")) return;
      peopleRequests.push(path);
      if (peopleRoute.unavailable)
        return { status: 503, headers: { "content-type": "application/json" }, body: '{"error":"server_error","message":"Unavailable"}' };
    });
  }

  async function device(who, label) {
    const connection = await f.connect(who.client.cookie);
    const directory = join(root, label);
    const opened = await f.open(connection, directory, migrations);
    const account = { identity: connection.identity, displayName: who.name };
    return {
      ...opened,
      account,
      async relaunch() {
        await opened.replica.close();
        return { ...(await f.open(connection, directory, migrations)), account };
      },
    };
  }
  return { f, app, admin, editor, recruit, guest, outsider, colleague, team, database, db, owner, row, theirs, device, peopleRequests, peopleRoute };
}

async function offered(device, selection) {
  expect(await device.engine.sync()).toEqual({ phase: "idle" });
  await follow(device.model, selection);
  await device.model.people.refresh(selection);
  return device.model.people.read(selection);
}
const kept = (replica) => replica.read("SELECT kind, page_id FROM person_directories ORDER BY kind, page_id");

it("offers the browser picker's people to an editor, a guest with one shared row and a member of a second space, online and offline after a relaunch", async () => {
  const w = await world();
  for (const [who, selection, label] of [
    [w.editor, { databaseId: w.database.id }, "editor"],
    [w.guest, { databaseId: w.database.id, rowId: w.row.id }, "guest"],
    [w.outsider, { databaseId: w.theirs.id }, "outsider"],
  ]) {
    const device = await w.device(who, label);
    const browser = await browserPicker(who.client);
    const online = await offered(device, selection);
    expect(online?.users, label).toEqual(browser);
    expect(personChoices(online, device.account, {}, [], ""), label).toEqual(browser);
    expect(await kept(device.replica), label).toEqual([{ kind: selection.rowId ? "row" : "database", page_id: selection.rowId ?? selection.databaseId }]);

    w.f.instance.setOffline(true);
    const relaunched = await device.relaunch();
    const offline = await relaunched.model.people.read(selection);
    expect(offline?.users, `${label} offline after a relaunch`).toEqual(browser);
    expect(personChoices(offline, relaunched.account, {}, [], ""), label).toEqual(browser);
    w.f.instance.setOffline(false);
  }
  const ids = (list) => list.map(({ id }) => id).sort();
  expect(ids(await browserPicker(w.guest.client))).toEqual(ids([{ id: await w.admin.id() }, w.guest]));
  expect(ids(await browserPicker(w.outsider.client))).toEqual(ids([w.outsider, w.colleague]));
}, 120_000);

it("removes the kept copy when access to the database or the shared row ends", async () => {
  const w = await world();
  const editor = await w.device(w.editor, "editor");
  await offered(editor, { databaseId: w.database.id });
  expect(await kept(editor.replica)).toHaveLength(1);
  ok(await w.admin.delete(`/api/workspaces/${w.team}/members/${w.editor.id}`));
  expect(await editor.engine.sync()).toEqual({ phase: "idle" });
  expect(await kept(editor.replica), "the catalog's purge removes it").toEqual([]);
  await expect(editor.model.people.refresh({ databaseId: w.database.id })).rejects.toThrow();
  expect(await editor.model.people.read({ databaseId: w.database.id })).toBeNull();

  const guest = await w.device(w.guest, "guest");
  const single = { databaseId: w.database.id, rowId: w.row.id };
  await offered(guest, single);
  expect(await kept(guest.replica)).toHaveLength(1);
  ok(await w.admin.delete(`/api/pages/${w.row.id}/shares/${w.guest.id}`));
  await expect(guest.model.people.refresh(single), "a refusal removes it at once").rejects.toThrow();
  expect(await kept(guest.replica)).toEqual([]);
  expect(await guest.model.people.read(single)).toBeNull();
}, 120_000);

it("offers nothing from memory after account recovery's purge, even when a read answered while the purge ran", async () => {
  const w = await world();
  const editor = await w.device(w.editor, "editor");
  const selection = { databaseId: w.database.id };
  expect((await offered(editor, selection))?.users).toEqual(await browserPicker(w.editor.client));
  // Recovery clears the replica's derived data; a read whose answer arrives afterwards has no projection to go with.
  await editor.replica.write((tx) => purgeReplicaDerivedData(tx));
  await editor.model.people.refresh(selection);
  expect(await kept(editor.replica)).toEqual([]);
  // Followed again while the directory cannot be read: no list until the server answers.
  w.peopleRoute.unavailable = true;
  expect(await editor.engine.sync()).toEqual({ phase: "idle" });
  await follow(editor.model, selection);
  await expect(editor.model.people.refresh(selection)).rejects.toThrow();
  expect(await editor.model.people.read(selection)).toBeNull();
  w.peopleRoute.unavailable = false;
  expect((await offered(editor, selection))?.users).toEqual(await browserPicker(w.editor.client));
}, 120_000);

it("queues a person from the kept directory offline, refuses someone outside it, and shows the edit in Changes not sent once the person is disabled meanwhile", async () => {
  const w = await world();
  const editor = await w.device(w.editor, "editor");
  const selection = { databaseId: w.database.id };
  const directory = await offered(editor, selection);
  expect(directory?.users.map(({ id }) => id)).toContain(w.recruit.id);
  w.f.instance.setOffline(true);
  // As the picker writes it (commitDatabaseCell): only people of the kept directory, or yourself, are taken.
  const choose = (ids) => editor.model.setCells(selection, w.row.id, { [w.owner]: ids }, { checkAdvancedChoices: true });
  await expect(choose([w.editor.id, w.outsider.id]), "someone outside the directory").rejects.toThrow("The selected person is unavailable.");
  expect(await editor.engine.readNotSent()).toEqual([]);
  await choose([w.editor.id, w.recruit.id]);
  // Rita is in no cell yet, so the server never named her: the kept list does, in the cell, before any sync.
  const view = editor.model.openView(selection);
  try {
    const row = await view.readRowWindow(w.row.id);
    expect(row.rows[0].row.values[w.owner]).toEqual([w.editor.id, w.recruit.id]);
    expect(row.people[w.recruit.id]).toBe("Rita Recruit");
    expect((await view.read()).people[w.recruit.id], "the table's window").toBe("Rita Recruit");
    // An open view follows the kept list: without it she is unnamed, and named again once it is read.
    await editor.replica.write((tx) => forgetDirectories(tx, w.database.id, "database"));
    expect((await view.read()).people[w.recruit.id]).toBeUndefined();
    w.f.instance.setOffline(false);
    await editor.model.people.refresh(selection);
    w.f.instance.setOffline(true);
    expect((await view.read()).people[w.recruit.id]).toBe("Rita Recruit");
  } finally {
    view.close();
  }
  w.app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(w.recruit.id);
  w.f.instance.setOffline(false);
  expect(await editor.engine.sync()).toEqual({ phase: "idle" });
  const notSent = await editor.engine.readNotSent();
  expect(notSent).toMatchObject([{ reason: "validation", outcome: { cell: { rowId: w.row.id, propertyId: w.owner } } }]);
  const failures = await collectDatabaseFailures(editor.model, notSent);
  const shown = describeDatabaseFailure(failures.get(notSent[0].command.id), undefined, t, { locale: "en", dateOrder: "mdy" });
  expect(shown).toMatchObject({ title: "Shared row", label: "Owner", message: t("mobileDatabase.personUnavailable") });
  // Changes not sent names her too, not "User".
  expect(shown.intent).toBe(t("mobileDatabase.attemptedValue", { property: "Owner", value: "Ada Editor, Rita Recruit" }));
  expect(ok(await w.admin.get(w.db + "/rows/" + w.row.id)).row.values[w.owner]).toEqual([w.editor.id]);
  // The next read of the directory no longer offers the disabled person.
  await editor.model.people.refresh(selection);
  expect((await editor.model.people.read(selection))?.users.map(({ id }) => id)).not.toContain(w.recruit.id);
}, 120_000);

it("keeps today's picker against a server without the directory", async () => {
  const w = await world({ olderServer: true });
  const editor = await w.device(w.editor, "editor");
  const selection = { databaseId: w.database.id };
  expect(await editor.engine.sync()).toEqual({ phase: "idle" });
  await follow(editor.model, selection);
  expect(editor.model.people.supported()).toBe(false);
  await editor.model.people.refresh(selection);
  expect(await editor.model.people.read(selection)).toBeUndefined();
  expect(personChoices(undefined, editor.account, {}, [], "")).toEqual([{ id: w.editor.id, name: "Ada Editor" }]);
  expect(w.peopleRequests).toEqual([]);
  expect(await kept(editor.replica)).toEqual([]);
}, 120_000);
