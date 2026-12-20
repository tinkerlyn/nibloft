// Saved views the iPad cannot order itself, against the real server (archive issue 246): a filter on a plugin formula
// and a filter on a related row's relation show the browser's rows in the browser's order, in table, list and board,
// online and offline after a relaunch; a view the iPad orders itself asks nothing; access to a row and to the whole
// database ends between two syncs and in the middle of one; an older server keeps today's view with a notice.
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { registerServerFormula } from "../../../server/test/formula-function.ts";
import { inviteUser } from "../../../server/test/helpers.ts";
import { applyView } from "../../src/reuse/database";
import { orderingNotice } from "../../src/database/cells/core/value";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
let unregister;
beforeEach(() => {
  unregister = registerServerFormula("membershipTriple", (value) => (typeof value === "number" ? value * 3 : null));
});
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  unregister();
});

const kept = (replica) => replica.read("SELECT selection, view_id, state FROM database_view_members ORDER BY view_id");

async function world({ olderServer = false } = {}) {
  const f = await fixture(cleanup);
  const app = f.instance.app;
  const admin = f.browser;
  const root = makeTestTempDir("nibloft-membership-devices-");
  cleanup.push(() => removeTestTempDir(root));
  const editorClient = await inviteUser(app, admin, { name: "Ada Editor", email: "ada@example.test", password: "membership-passphrase" });
  const editor = { client: editorClient, id: await editorClient.id() };
  const team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: editor.id, role: "editor" }));
  const database = async (title) => ok(await admin.post("/api/databases", { workspaceId: team, parentId: null, title })).database.id;
  const property = async (db, name, type, config = {}) => ok(await admin.post(`/api/databases/${db}/properties`, { name, type, config })).property.id;
  const addRow = async (db, title, values = {}) => ok(await admin.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const clients = await database("Clients");
  const projects = await database("Projects");
  const tasks = await database("Tasks");
  const client = await property(projects, "Client", "relation", { databaseId: clients });
  const amount = await property(tasks, "Amount", "number");
  const stage = await property(tasks, "Stage", "select", {
    options: [
      { id: "todo", name: "To do", color: "gray" },
      { id: "done", name: "Done", color: "green" },
    ],
  });
  const tripled = await property(tasks, "Tripled", "formula", { expression: 'membershipTriple(prop("Amount"))' });
  const project = await property(tasks, "Project", "relation", { databaseId: projects });
  const nested = await property(tasks, "Clients reached", "formula", { expression: 'length(prop("Project").prop("Client").flat())' });
  const acme = await addRow(clients, "Acme");
  const globex = await addRow(clients, "Globex");
  const big = await addRow(projects, "Big", { [client]: [acme, globex] });
  const small = await addRow(projects, "Small", { [client]: [acme] });
  const rows = {
    alpha: await addRow(tasks, "Alpha", { [amount]: 1, [stage]: "todo", [project]: [small] }),
    bravo: await addRow(tasks, "Bravo", { [amount]: 5, [stage]: "done", [project]: [big] }),
    charlie: await addRow(tasks, "Charlie", { [amount]: 9, [stage]: "todo", [project]: [big] }),
  };
  const saveView = async (name, type, config) => {
    const created = ok(await admin.post(`/api/databases/${tasks}/views`, { name, type }));
    const id = (created.view ?? created).id;
    ok(await admin.patch(`/api/databases/${tasks}/views/${id}`, { config }));
    return id;
  };
  const pluginConfig = { filters: [{ propertyId: tripled, operator: "gt", value: 6 }], sorts: [{ propertyId: tripled, direction: "desc" }] };
  const views = {
    table: await saveView("Tripled table", "table", pluginConfig),
    list: await saveView("Tripled list", "list", pluginConfig),
    board: await saveView("Tripled board", "board", { ...pluginConfig, groupBy: stage }),
    nested: await saveView("Two clients", "table", { filters: [{ propertyId: nested, operator: "gte", value: 2 }], sorts: [{ propertyId: amount, direction: "asc" }] }),
    plain: await saveView("Over two", "table", { filters: [{ propertyId: amount, operator: "gt", value: 2 }] }),
  };

  const requests = [];
  const route = { during: undefined };
  f.intercept(async (path) => {
    if (path.endsWith("/database/membership")) {
      requests.push(path);
      if (olderServer) return { status: 404, headers: { "content-type": "application/json" }, body: '{"error":"not_found","message":"Not found"}' };
      const during = route.during;
      route.during = undefined;
      await during?.();
      return;
    }
    if (!olderServer || path !== "/api/mobile/discovery") return;
    const real = await app.inject({ method: "GET", url: path });
    const body = real.json();
    delete body.operations.database.membership;
    return { status: 200, headers: { "content-type": "application/json", etag: '"older-server"' }, body: JSON.stringify(body) };
  });

  async function device(who, label) {
    const connection = await f.connect(who.client.cookie);
    const directory = join(root, label);
    const opened = await f.open(connection, directory);
    return {
      ...opened,
      async relaunch() {
        await opened.replica.close();
        return f.open(connection, directory);
      },
    };
  }
  /** The rows the browser shows this account in a view: its database read, filtered and sorted by the web app. */
  async function browserView(who, viewId) {
    const data = ok(await who.client.get(`/api/databases/${tasks}`)).database;
    return applyView({ ...data, me: who.id }, data.views.find(({ id }) => id === viewId).config).map(({ id }) => id);
  }
  return { f, app, admin, editor, team, tasks, rows, views, stage, amount, device, browserView, requests, route };
}

async function windowOf(model, selection, viewId, group) {
  const handle = model.openView(selection, { viewId });
  try {
    const window = await handle.read(0, 100, group);
    return { info: window.info, ids: window.rows.map(({ row }) => row.id) };
  } finally {
    handle.close();
  }
}

it("shows a plugin-formula view and a related-input view as the browser does, in table, list and board, online and offline after a relaunch", async () => {
  const w = await world();
  const ada = await w.device(w.editor, "ada");
  const selection = { databaseId: w.tasks };
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  await follow(ada.model, selection);
  // One request for the four views the iPad cannot order; none for the plain view.
  expect(w.requests).toHaveLength(1);
  expect((await kept(ada.replica)).map(({ view_id }) => view_id).sort()).toEqual([w.views.table, w.views.list, w.views.board, w.views.nested].sort());

  const expected = {};
  for (const name of ["table", "list", "board", "nested"]) {
    expected[name] = await w.browserView(w.editor, w.views[name]);
    const { info, ids } = await windowOf(ada.model, selection, w.views[name]);
    expect(info.ordering, name).toBe("server");
    expect(orderingNotice(info), name).toBe("mobileDatabase.viewFromServer");
    expect(ids, name).toEqual(expected[name]);
  }
  expect(expected.table).toEqual([w.rows.charlie, w.rows.bravo]);
  expect(expected.nested).toEqual([w.rows.bravo, w.rows.charlie]);
  // The board groups the listed rows by its column, in the listed order.
  expect((await windowOf(ada.model, selection, w.views.board, "todo")).ids).toEqual([w.rows.charlie]);
  expect((await windowOf(ada.model, selection, w.views.board, "done")).ids).toEqual([w.rows.bravo]);
  // The view the iPad orders itself is as on main.
  const plain = await windowOf(ada.model, selection, w.views.plain);
  expect(plain.info.ordering).toBe("local");
  expect(plain.ids).toEqual(await w.browserView(w.editor, w.views.plain));

  // A later sync with nothing changed asks nothing; a browser edit asks again.
  await ada.model.refresh(selection);
  expect(w.requests).toHaveLength(1);
  ok(await w.admin.patch(`/api/databases/${w.tasks}/rows/${w.rows.charlie}`, { values: { [w.amount]: 1 } }));
  expect(await ada.model.refresh(selection)).toBe("current");
  expect(w.requests).toHaveLength(2);
  expect((await windowOf(ada.model, selection, w.views.table)).ids).toEqual([w.rows.bravo]);
  expect(await w.browserView(w.editor, w.views.table)).toEqual([w.rows.bravo]);

  w.f.instance.setOffline(true);
  const relaunched = await ada.relaunch();
  for (const name of ["table", "list", "nested"]) {
    const { info, ids } = await windowOf(relaunched.model, selection, w.views[name]);
    expect(info.ordering, `${name} offline`).toBe("server");
    expect(ids, `${name} offline`).toEqual(await w.browserView(w.editor, w.views[name]));
  }
  w.f.instance.setOffline(false);
}, 120_000);

it("follows access to a row and to the database that ends between two syncs and in the middle of one", async () => {
  const w = await world();
  const ada = await w.device(w.editor, "ada");
  const selection = { databaseId: w.tasks };
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  await follow(ada.model, selection);
  expect((await windowOf(ada.model, selection, w.views.table)).ids).toEqual([w.rows.charlie, w.rows.bravo]);

  // A row trashed in the browser between two syncs is in no list, kept or shown.
  ok(await w.admin.delete(`/api/pages/${w.rows.charlie}`));
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  expect(await ada.model.refresh(selection)).toBe("current");
  expect((await windowOf(ada.model, selection, w.views.table)).ids).toEqual([w.rows.bravo]);
  const lists = await ada.replica.read("SELECT row_ids FROM database_view_members");
  expect(lists.some(({ row_ids }) => row_ids.includes(w.rows.charlie))).toBe(false);

  // Access to the whole database ends after the projection read of a sync and before its membership read.
  ok(await w.admin.patch(`/api/databases/${w.tasks}/rows/${w.rows.bravo}`, { values: { [w.amount]: 6 } }));
  w.route.during = async () => {
    ok(await w.admin.delete(`/api/workspaces/${w.team}/members/${w.editor.id}`));
  };
  const before = w.requests.length;
  await ada.model.refresh(selection);
  expect(w.requests.length, "the membership read ran").toBe(before + 1);
  expect(w.route.during, "access ended during it").toBeUndefined();
  expect(await kept(ada.replica), "the refused read removes every kept list").toEqual([]);
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  expect(await kept(ada.replica)).toEqual([]);
  const handle = ada.model.openView(selection, { viewId: w.views.table });
  expect(await handle.read(), "the projection itself is gone").toBeUndefined();
  handle.close();

  // Access comes back, then ends between two syncs: the catalog's purge removes the lists with the projection.
  ok(await w.admin.put(`/api/workspaces/${w.team}/members`, { userId: w.editor.id, role: "editor" }));
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  await follow(ada.model, selection);
  expect((await kept(ada.replica)).length).toBeGreaterThan(0);
  ok(await w.admin.delete(`/api/workspaces/${w.team}/members/${w.editor.id}`));
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  expect(await kept(ada.replica)).toEqual([]);
}, 120_000);

it("keeps today's view, with a notice, against a server without membership", async () => {
  const w = await world({ olderServer: true });
  const ada = await w.device(w.editor, "ada");
  const selection = { databaseId: w.tasks };
  expect(await ada.engine.sync()).toEqual({ phase: "idle" });
  await follow(ada.model, selection);
  expect(ada.model.memberships.supported()).toBe(false);
  expect(w.requests).toEqual([]);
  expect(await kept(ada.replica)).toEqual([]);
  const { info, ids } = await windowOf(ada.model, selection, w.views.table);
  expect(info.ordering).toBe("disabled");
  expect(orderingNotice(info)).toBe("mobileDatabase.viewNotExact");
  expect(ids).toEqual([w.rows.alpha, w.rows.bravo, w.rows.charlie]);
}, 120_000);
