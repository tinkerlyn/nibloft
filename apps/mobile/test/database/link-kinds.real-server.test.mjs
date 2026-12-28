// Databases with kinds of links against the real server: the iPad shows them, links rows offline from either side, and
// leaves the columns what they are when somebody edits or deletes them in its column editor.
import { afterEach, expect, it } from "vitest";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function world() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const db = ok(await browser.post("/api/databases", { workspaceId: await browser.personalWorkspace(), parentId: null, title: "Items" })).database.id;
  const url = "/api/databases/" + db;
  const { properties } = ok(await browser.put(url + "/structure", { duplicates: true, related: true, dependencies: true }));
  const role = (name) => properties.find(({ config }) => config.role === name).id;
  const add = async (title) => ok(await browser.post(url + "/rows", { title, values: {} })).row.id;
  const rows = [await add("A"), await add("B"), await add("C")];
  const { engine, model } = await f.open(await f.connect());
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const selection = { databaseId: db };
  await follow(model, selection);
  const local = async (row, property) => {
    const view = model.openView(selection);
    try {
      return (await view.readRowWindow(row)).rows[0].row.values[property] ?? null;
    } finally {
      view.close();
    }
  };
  return {
    browser,
    url,
    role,
    rows,
    engine,
    model,
    selection,
    local,
    choose: (row, property, targets) => model.setCells(selection, row, { [property]: targets }, { checkAdvancedChoices: true }),
    cell: async (row, property) => ok(await browser.get(`${url}/rows/${row}`)).row.values[property] ?? null,
    columns: async () => ok(await browser.get(url + "/properties")).properties,
    offline: () => f.instance.setOffline(true),
    async online() {
      f.instance.setOffline(false);
      expect(await engine.sync()).toEqual({ phase: "idle" });
      expect(await engine.readNotSent()).toEqual([]);
      await model.refresh(selection);
    },
  };
}

it.each([
  ["related", "related"],
  ["duplicates", "duplicatedBy"],
  ["blockedBy", "blocks"],
])("links rows offline by “%s”: both rows show it at once, and are complete after the sync", async (one, other) => {
  const w = await world();
  const [a, b, c] = w.rows;
  const [here, there] = [w.role(one), w.role(other)];
  w.offline();
  await w.choose(a, here, [b]);
  expect([await w.local(a, here), await w.local(b, there)]).toEqual([[b], [a]]);
  // Goes on from the other row, which shows the link already.
  await w.choose(b, there, [a, c]);
  expect(await w.local(c, here)).toEqual([b]);
  await w.online();
  const expected = [[b], [a, c], [b]];
  expect([await w.cell(a, here), await w.cell(b, there), await w.cell(c, here)]).toEqual(expected);
  expect([await w.local(a, here), await w.local(b, there), await w.local(c, here)]).toEqual(expected);
  // Taken away from the other side once it is known there.
  w.offline();
  await w.choose(b, there, [c]);
  expect(await w.local(a, here)).toBeNull();
  await w.online();
  expect([await w.cell(a, here), await w.cell(b, there)]).toEqual([null, [c]]);
}, 60_000);

it("links a row that a row template links to", async () => {
  const w = await world();
  const [a, b] = w.rows;
  const template = ok(await w.browser.post(w.url + "/templates", {})).template.id;
  const pairs = [["related", "related"], ["blockedBy", "blocks"]];
  for (const [one] of pairs) ok(await w.browser.patch(`${w.url}/rows/${template}`, { values: { [w.role(one)]: [a] } }));
  expect(await w.engine.sync()).toEqual({ phase: "idle" });
  await w.model.refresh(w.selection);
  w.offline();
  for (const [, other] of pairs) await w.choose(a, w.role(other), [b]);
  // Nothing is left in "Changes not sent".
  await w.online();
  for (const [one, other] of pairs) expect([await w.cell(a, w.role(other)), await w.cell(b, w.role(one))]).toEqual([[b], [a]]);
}, 60_000);

it("renames the columns of a kind and deletes them, with their other side, and changes nothing else about them", async () => {
  const w = await world();
  const read = async (id) => (await w.model.readColumns(w.selection)).properties.find((property) => property.id === id);
  const before = await w.columns();
  w.offline();
  for (const name of ["related", "duplicates"]) await w.model.changeProperty(w.selection, { kind: "update", expected: await read(w.role(name)), name: "My " + name });
  await w.online();
  expect(await w.columns()).toEqual(
    before.map((column) => (["related", "duplicates"].includes(column.config.role) ? { ...column, name: "My " + column.config.role } : column)),
  );
  w.offline();
  for (const name of ["related", "duplicatedBy"]) await w.model.changeProperty(w.selection, { kind: "delete", expected: await read(w.role(name)) });
  const left = ["blockedBy", "blocks"];
  expect((await w.model.readColumns(w.selection)).properties.flatMap(({ config }) => config.role ?? [])).toEqual(left);
  await w.online();
  expect((await w.columns()).flatMap(({ config }) => config.role ?? [])).toEqual(left);
}, 60_000);
