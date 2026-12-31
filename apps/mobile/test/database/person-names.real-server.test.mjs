// The names of people in a kept copy, against the real server: an edited cell sends its row and whom it newly names; a
// renamed person has the new name in rows nobody changed, in a table, a board and an open item, also on an iPad that was
// offline meanwhile and kept edits of its own; whoever is in no row any more is no longer named.
import { afterEach, expect, it } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function tracker() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const people = {};
  for (const name of ["Anna", "Ben"]) {
    const client = await inviteUser(f.instance.app, browser, { name, email: `${name.toLowerCase()}@example.test`, password: "people-passphrase" });
    people[name] = { client, id: await client.id() };
    ok(await browser.put(`/api/workspaces/${workspaceId}/members`, { userId: people[name].id, role: "editor" }));
  }
  const selection = { databaseId: ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Items" })).database.id };
  const url = `/api/databases/${selection.databaseId}`;
  const column = async (name, type, config = {}) => ok(await browser.post(`${url}/properties`, { name, type, config })).property.id;
  const columns = { assignee: await column("Assignee", "person"), estimate: await column("Estimate", "number") };
  columns.names = await column("Names", "formula", { expression: 'join(prop("Assignee"), ", ")' });
  const board = ok(await browser.post(`${url}/views`, { name: "Board", type: "board", config: { groupBy: columns.assignee } })).view.id;
  const rows = [];
  for (let at = 0; at < 12; at++)
    rows.push(ok(await browser.post(`${url}/rows`, { title: `Item ${at}`, values: { [columns.assignee]: at < 4 ? [people.Anna.id] : null } })).row.id);
  const { replica, model, engine } = await f.open(await f.connect());
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, selection);
  const edit = async (row, values, client = browser) => ok(await client.patch(`${url}/rows/${row}`, { values }));
  const names = async () =>
    (await replica.read("SELECT body FROM database_frames")).map(({ body }) => JSON.parse(body)).filter(({ type }) => type === "person");
  return { f, browser, people, selection, columns, board, rows, replica, model, engine, edit, names };
}

/** The names as the table, the board and the open item show them. */
async function shown({ model, selection, columns, board, rows }, row = rows[1]) {
  const [table, cards, item] = [model.openView(selection), model.openView(selection, { viewId: board }), model.openView(selection, { rowPageId: row })];
  try {
    const all = await table.read(0, 50);
    const found = all.rows.find((entry) => entry.row.id === row).row;
    const named = (window) => (found.values[columns.assignee] ?? []).map((id) => window.people[id]);
    return {
      table: named(all),
      board: named(await cards.read(0, 50)),
      item: named(await item.readRowWindow(row)),
      formula: found.values[columns.names]?.value,
    };
  } finally {
    for (const view of [table, cards, item]) view.close();
  }
}
const everywhere = (name) => ({ table: [name], board: [name], item: [name], formula: name });

it("names somebody from the first cell that has them to the last, and renames them in rows nobody changed", { timeout: 60_000 }, async () => {
  const w = await tracker();
  const { Anna, Ben } = w.people;
  const { assignee, estimate } = w.columns;
  expect(await shown(w)).toEqual(everywhere("Anna"));
  await w.edit(w.rows[7], { [assignee]: [Ben.id] }, Anna.client);
  expect(await w.model.refresh(w.selection)).toBe("current");
  expect(await shown(w, w.rows[7])).toEqual(everywhere("Ben"));

  ok(await Anna.client.patch("/api/auth/me", { name: "Anne" }));
  await w.edit(w.rows[7], { [estimate]: 3 });
  expect(await w.model.refresh(w.selection)).toBe("current");
  for (const row of w.rows.slice(0, 4)) expect(await shown(w, row)).toEqual(everywhere("Anne"));
  expect(await shown(w, w.rows[7])).toEqual(everywhere("Ben"));

  await w.edit(w.rows[7], { [assignee]: null });
  expect(await w.model.refresh(w.selection)).toBe("current");
  expect((await w.names()).map(({ name }) => name)).not.toContain("Ben");
  expect(await shown(w)).toEqual(everywhere("Anne"));
});

it("shows new names after many changes without a connection, and keeps and sends what was edited meanwhile", { timeout: 60_000 }, async () => {
  const w = await tracker();
  const { Anna, Ben } = w.people;
  const { assignee, estimate } = w.columns;
  w.f.instance.setOffline(true);
  await w.model.setCells(w.selection, w.rows[1], { [estimate]: 8 });
  await w.model.setCells(w.selection, w.rows[2], { [assignee]: null });
  ok(await Anna.client.patch("/api/auth/me", { name: "Anne" }));
  for (const [at, row] of w.rows.slice(4).entries()) await w.edit(row, { [estimate]: at, [assignee]: at % 2 ? [Ben.id] : [Anna.id, Ben.id] });
  ok(await Ben.client.patch("/api/auth/me", { name: "Benedikt" }));
  ok(await w.browser.delete(`/api/pages/${w.rows[11]}`));
  expect(await shown(w)).toEqual(everywhere("Anna"));

  w.f.instance.setOffline(false);
  expect(await w.model.refresh(w.selection)).toBe("current");
  expect(await shown(w)).toEqual(everywhere("Anne"));
  expect(await shown(w, w.rows[5])).toEqual(everywhere("Benedikt"));
  expect(await w.engine.sync()).toEqual({ phase: "idle" });
  expect(await w.engine.readNotSent()).toEqual([]);
  expect(await w.model.refresh(w.selection)).toBe("current");

  // The same frames as a second iPad gets that has nothing yet.
  const second = await w.f.secondDevice();
  expect(await second.engine.sync()).toEqual({ phase: "idle" });
  await follow(second.model, w.selection);
  const frames = async ({ replica }) =>
    Object.fromEntries((await replica.read("SELECT key, body FROM database_frames ORDER BY key")).map(({ key, body }) => [key, JSON.parse(body)]));
  expect(await frames(w)).toEqual(await frames(second));
  const { rows } = ok(await w.browser.get(`/api/databases/${w.selection.databaseId}`)).database;
  expect(rows.find(({ id }) => id === w.rows[1]).values[estimate]).toBe(8);
  expect(rows.find(({ id }) => id === w.rows[2]).values[assignee]).toBeNull();
});
