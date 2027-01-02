// The links between items on the iPad against the real server, with a connection and without one: both items hold the same
// afterwards as in the browser, nobody's link gets lost, a new item is one operation, and kinds are switched on, taken off
// and made of existing columns. Without a server: item-links.test.ts and links-section.test.tsx.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { changesOfDatabase } from "../../../server/src/row-change-log.ts";
import { setAccessColumn } from "../../../server/src/access-columns.ts";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { linkChange } from "../../src/database/cells/advanced/registry";
import { linkItem, linkNewItem, unlinkItem } from "../../src/database/links/actions";
import { making } from "../../src/database/model/rights";
import { collectDatabaseFailures, describeDatabaseFailure } from "../../src/database/notSent";
import { tIn } from "../../src/reuse/i18n";
import { LINK_ROLES, linkGroups } from "../../src/reuse/links";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  usePartialDatabases(false);
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const t = (key, params) => tIn("en", key, params);
const roles = Object.keys(LINK_ROLES);
const kinds = { subItems: true, dependencies: true, duplicates: true, related: true };

async function setup({ structure = kinds } = {}) {
  const f = await fixture(cleanup);
  const { browser: admin } = f;
  const { app } = f.instance;
  const workspaceId = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await admin.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const [projects, items] = [await database("Projects"), await database("Items")];
  const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
  const column = async (name, type, config = {}, id = items, twoWay = false) => ok(await admin.post(url("/properties", id), { name, type, config, twoWay })).property.id;
  const keyOfProject = await column("Key", "text", {}, projects);
  const inProject = await column("Project", "relation", { databaseId: projects });
  const id = await column("ID", "unique_id");
  const status = await column("Status", "status", {
    options: [
      { id: "open", name: "Open", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ],
  });
  ok(await admin.put(url(`/properties/${id}/meaning`), { numberBy: { relationPropertyId: inProject, keyPropertyId: keyOfProject, prefix: "X" } }));
  if (structure) ok(await admin.put(url("/structure"), structure));
  const columns = async () => ok(await admin.get(url("/properties"))).properties;
  const known = await columns();
  const role = (name) => known.find(({ config }) => config.role === name).id;
  const add = async (title, values = {}, to = items) => ok(await admin.post(url("/rows", to), { title, values })).row.id;
  const website = await add("Website", { [keyOfProject]: "WEB" }, projects);
  const rows = {};
  for (const title of ["A", "B", "C", "D"]) rows[title] = await add(title, { [inProject]: [website], [status]: "open" });
  const root = makeTestTempDir("nibloft-links-");
  cleanup.push(() => removeTestTempDir(root));
  const selection = { databaseId: items };

  /** The section as the browser has it: each kind with its rows, as they are shown there. */
  const web = async (row, client = admin) => {
    const { row: own, properties, links } = ok(await client.get(url(`/rows/${row}`)));
    return Object.fromEntries(linkGroups(properties, own.values, links.rows).flatMap(({ role, rows }) => (rows.length ? [[role, rows]] : [])));
  };
  const titles = (section) => Object.fromEntries(Object.entries(section).map(([role, rows]) => [role, rows.map(({ title }) => title)]));
  const change = async (row, name, value, client = admin) => client.patch(url(`/rows/${row}`), { values: { [role(name)]: value } });

  async function ipad(client, name, selected = selection) {
    const { model, engine, replica } = await f.open(await f.connect(client.cookie), join(root, name));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await follow(model, selected);
    const page = async (row) => {
      const view = model.openView(selected, { rowPageId: row });
      try {
        return await view.readRowWindow(row);
      } finally {
        view.close();
      }
    };
    const item = async (row) => {
      const { info, rows, links } = await page(row);
      return { model, selection: selected, properties: info.schema.properties, row: rows[0].row, groups: links, making: making(info.schema) };
    };
    const section = async (row) => Object.fromEntries(((await page(row)).links ?? []).flatMap(({ role, rows }) => (rows.length ? [[role, rows]] : [])));
    return {
      model,
      engine,
      replica,
      page,
      section,
      link: async (row, role, to, status) => linkItem(await item(row), role, to, status),
      unlink: async (row, role, to) => unlinkItem(await item(row), role, to),
      create: async (row, role, title, status) => {
        const id = randomUUID();
        await linkNewItem(await item(row), role, id, title, status);
        return id;
      },
      marked: async () => {
        const view = model.openView(selected);
        try {
          return (await view.read(0, 200)).rows.flatMap(({ row, blockers }) => (blockers ? [row.title] : []));
        } finally {
          view.close();
        }
      },
      sync: async () => {
        // As often as something still waits.
        for (let i = 0; i < 4; i++) {
          await engine.signedIn();
          await engine.sync();
          if (!(await replica.read("SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent')")).length) break;
        }
        await model.refresh(selected);
      },
      notSent: async () => {
        const held = await engine.readNotSent();
        const details = await collectDatabaseFailures(model, held);
        return held.map((entry) => ({ type: entry.command.type, ...describeDatabaseFailure(details.get(entry.command.id) ?? entry, undefined, t) }));
      },
    };
  }
  const offline = async (run) => {
    f.intercept(() => {
      throw new ConnectionError("offline");
    });
    try {
      return await run();
    } finally {
      f.intercept();
    }
  };
  const changes = async () => changesOfDatabase(app.db, await admin.id(), items, { since: 0 });
  return { f, app, admin, workspaceId, items, projects, url, column, columns, role, add, website, status, inProject, rows, selection, web, titles, change, ipad, offline, changes };
}

it.each(roles)("“%s”: linked, seen and removed from both items without a connection, and complete on both after the sync", async (role) => {
  const s = await setup();
  const pad = await s.ipad(s.admin, "one");
  const { A, B } = s.rows;
  const { twin } = LINK_ROLES[role];
  const both = async () => [s.titles(await pad.section(A)), s.titles(await pad.section(B))];
  const linked = [{ [role]: ["B"] }, { [twin]: ["A"] }];
  await s.offline(async () => {
    await pad.link(A, role, B);
    expect(await both()).toEqual(linked);
  });
  await pad.sync();
  expect(await pad.notSent()).toEqual([]);
  expect(await both()).toEqual(linked);
  // The same rows with the same keys, status and state, in the same groups.
  for (const row of [A, B]) expect(await pad.section(row)).toEqual(await s.web(row));
  expect((await s.web(A))[role][0]).toMatchObject({ key: "WEB-2", status: { name: "Open" }, done: false });
  // Taken out from the other item.
  await s.offline(async () => {
    await pad.unlink(B, twin, A);
    expect(await both()).toEqual([{}, {}]);
  });
  await pad.sync();
  expect([await pad.notSent(), await both(), await s.web(A), await s.web(B)]).toEqual([[], [{}, {}], {}, {}]);
  // Linked and taken out again on the other item before anything was sent.
  await s.offline(async () => {
    await pad.link(B, twin, A);
    await pad.unlink(A, role, B);
    expect(await both()).toEqual([{}, {}]);
  });
  await pad.sync();
  expect([await pad.notSent(), await both(), await s.web(A), await s.web(B)]).toEqual([[], [{}, {}], {}, {}]);
}, 120_000);

// Not for a link made again in a cell that takes one entry: that is a list on the cell as the server had it, which the
// first edit has changed by then. It shows on both items, and waits in "Changes not sent" after the sync.
it.each(roles.filter((role) => !LINK_ROLES[LINK_ROLES[role].twin].single))("“%s”: taken away on one item and made again on the other without a connection is there afterwards", async (role) => {
  const s = await setup();
  const { A, B } = s.rows;
  const { twin } = LINK_ROLES[role];
  ok(await s.change(A, role, [B]));
  const pad = await s.ipad(s.admin, "one");
  const linked = [{ [role]: ["B"] }, { [twin]: ["A"] }];
  await s.offline(async () => {
    await pad.unlink(A, role, B);
    await pad.link(B, twin, A);
    expect([s.titles(await pad.section(A)), s.titles(await pad.section(B))]).toEqual(linked);
  });
  await pad.sync();
  expect(await pad.notSent()).toEqual([]);
  expect([s.titles(await s.web(A)), s.titles(await s.web(B))]).toEqual(linked);
  for (const row of [A, B]) expect(await pad.section(row)).toEqual(await s.web(row));
}, 120_000);

it("two iPads and a browser link the same items at once: all links stay, on all sides", async () => {
  const s = await setup();
  const [one, two] = [await s.ipad(s.admin, "one"), await s.ipad(s.admin, "two")];
  const { A, B, C, D } = s.rows;
  await s.offline(async () => {
    await one.link(A, "related", B);
    await one.link(A, "blocks", B);
    await two.link(A, "related", C);
    await two.link(C, "blockedBy", A);
  });
  ok(await s.change(A, "related", { add: [D] }));
  ok(await s.change(D, "blockedBy", { add: [A] }));
  await one.sync();
  await two.sync();
  await one.sync();
  expect([await one.notSent(), await two.notSent()]).toEqual([[], []]);
  const all = s.titles(await s.web(A));
  expect([all.related.toSorted(), all.blocks.toSorted()]).toEqual([["B", "C", "D"], ["B", "C", "D"]]);
  for (const row of [B, C, D]) expect(s.titles(await s.web(row))).toEqual({ related: ["A"], blockedBy: ["A"] });
  for (const pad of [one, two]) for (const row of [A, B, C, D]) expect(await pad.section(row)).toEqual(await s.web(row));
}, 120_000);

it("several edits of the same links before anything is sent all arrive, also around somebody else's", async () => {
  const s = await setup();
  const pad = await s.ipad(s.admin, "one");
  const { A, B, C, D } = s.rows;
  await pad.link(A, "related", B);
  await pad.sync();
  await s.offline(async () => {
    await pad.link(A, "related", C);
    await pad.unlink(A, "related", B);
    await pad.link(D, "related", A);
    await pad.unlink(C, "related", A);
    await pad.link(A, "related", C);
  });
  const E = await s.add("E");
  ok(await s.change(A, "related", { add: [E] }));
  await pad.sync();
  expect(await pad.notSent()).toEqual([]);
  expect(s.titles(await s.web(A)).related.toSorted()).toEqual(["C", "D", "E"]);
  for (const row of [A, B, C, D, E]) expect(await pad.section(row)).toEqual(await s.web(row));
}, 120_000);

it("keeps a link to a row in the trash when the section or the editor of a cell changes the others", async () => {
  const s = await setup();
  const { A, B, C, D } = s.rows;
  ok(await s.change(A, "related", [B, C]));
  ok(await s.admin.delete(`/api/pages/${B}`));
  const pad = await s.ipad(s.admin, "one");
  expect(s.titles(await pad.section(A))).toEqual({ related: ["C"] });
  await s.offline(() => pad.link(A, "related", D));
  await pad.sync();
  // As the editor of a relation cell writes it (`PopoverCellEditor`).
  const { rows, info } = await pad.page(A);
  const property = info.schema.properties.find(({ id }) => id === s.role("related"));
  const before = rows[0].row.values[property.id];
  const after = before.filter((id) => id !== C);
  await s.offline(() => pad.model.setCells(s.selection, A, { [property.id]: after }, { checkAdvancedChoices: true, links: { [property.id]: linkChange(property, before, after) } }));
  await pad.sync();
  expect(await pad.notSent()).toEqual([]);
  ok(await s.admin.post(`/api/pages/${B}/restore`));
  await pad.sync();
  expect(s.titles(await s.web(A)).related.toSorted()).toEqual(["B", "D"]);
  expect(s.titles(await pad.section(B))).toEqual({ related: ["A"] });
}, 120_000);

describe("a new item", () => {
  it.each(roles)("made and linked as “%s” without a connection is one operation, keeps the project and gets its key", async (role) => {
    const s = await setup();
    const pad = await s.ipad(s.admin, "one");
    const { A, B } = s.rows;
    const before = await s.changes();
    const id = await s.offline(async () => {
      const id = await pad.create(A, role, "Made here");
      expect(s.titles(await pad.section(A))).toEqual({ [role]: ["Made here"] });
      expect((await pad.section(A))[role][0].key).toBeUndefined();
      return id;
    });
    await pad.sync();
    expect(await pad.notSent()).toEqual([]);
    expect((await pad.section(A))[role]).toMatchObject([{ id, key: "WEB-5", title: "Made here" }]);
    for (const row of [A, B, id]) expect(await pad.section(row)).toEqual(await s.web(row));
    const now = await s.changes();
    const operations = new Map();
    for (const { operationId, rowId, op } of now.changes ?? now) operations.set(operationId, [...(operations.get(operationId) ?? []), [rowId, op]]);
    for (const { operationId } of before.changes ?? before) operations.delete(operationId);
    expect(operations.size).toBe(1);
    expect(new Set([...operations.values()][0].map(([rowId]) => rowId))).toEqual(new Set([A, id]));
  }, 120_000);

  it("takes the status its project starts with from the server, and sends none itself", async () => {
    const s = await setup();
    const { A } = s.rows;
    const when = { propertyId: s.inProject, isAnyOf: [s.website] };
    const options = [
      { id: "idea", name: "Idea", color: "gray", group: "todo", when },
      { id: "open", name: "Open", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ];
    ok(await s.admin.patch(s.url(`/properties/${s.status}`), { config: { options } }));
    const pad = await s.ipad(s.admin, "one");
    const id = await s.offline(() => pad.create(A, "blockedBy", "Made here"));
    const [{ payload }] = (await pad.replica.read("SELECT command FROM sync_outbox")).map(({ command }) => JSON.parse(command));
    expect(Object.keys(payload.values)).not.toContain(s.status);
    await pad.sync();
    expect(await pad.notSent()).toEqual([]);
    expect((await pad.section(A)).blockedBy).toMatchObject([{ id, key: "WEB-5", status: { name: "Idea" }, done: false, holdsUp: true }]);
    for (const row of [A, id]) expect(await pad.section(row)).toEqual(await s.web(row));
  }, 120_000);

  it("isn't left behind when the link is refused, and is named in “Changes not sent”", async () => {
    const s = await setup();
    const pad = await s.ipad(s.admin, "one");
    const { A } = s.rows;
    const id = await s.offline(() => pad.create(A, "duplicates", "Original", "done"));
    // The kind is gone when the iPad is back.
    ok(await s.admin.put(s.url("/structure"), { duplicates: false }));
    await pad.sync();
    expect((await s.admin.get(s.url(`/rows/${id}`))).statusCode).toBe(404);
    // Nor is the item closed as the duplicate of nothing.
    expect(ok(await s.admin.get(s.url(`/rows/${A}`))).row.values[s.status]).toBe("open");
    const held = await pad.notSent();
    expect(held.map(({ type }) => type)).toEqual(["row.create", "row.setCells"]);
    expect(held[0].title).toBe("Original");
  }, 120_000);
});

it("a circle that others closed meanwhile is refused with its reason, and nothing of the edit is kept", async () => {
  const s = await setup();
  const pad = await s.ipad(s.admin, "one");
  const { A, B, C } = s.rows;
  await s.offline(async () => {
    await pad.link(A, "blocks", B);
    await pad.link(A, "duplicates", C, "done");
  });
  ok(await s.change(B, "blocks", { add: [A] }));
  ok(await s.change(C, "duplicates", [A]));
  await pad.sync();
  const held = await pad.notSent();
  expect(held).toHaveLength(2);
  expect(held.map(({ title, message }) => [title, message])).toEqual([["A", t("error.dependencyLoop")], ["A", t("error.duplicateLoop")]]);
  const { row } = ok(await s.admin.get(s.url(`/rows/${A}`)));
  expect(row.values[s.status]).toBe("open");
  expect([s.titles(await s.web(A)), s.titles(await s.web(B)), s.titles(await s.web(C))]).toEqual([{ blockedBy: ["B"], duplicatedBy: ["C"] }, { blocks: ["A"] }, { duplicates: ["A"] }]);
  for (const id of [A, B, C]) expect(await pad.section(id)).toEqual(await s.web(id));
}, 120_000);

it("the mark goes when the blocker is done, without a connection", async () => {
  const s = await setup();
  const { A, B } = s.rows;
  ok(await s.change(A, "blocks", [B]));
  const pad = await s.ipad(s.admin, "one");
  expect(await pad.marked()).toEqual(["B"]);
  await s.offline(async () => {
    await pad.model.setCells(s.selection, A, { [s.status]: "done" });
    expect(await pad.marked()).toEqual([]);
    expect((await pad.section(B)).blockedBy).toMatchObject([{ title: "A", done: true }]);
  });
  await pad.sync();
  expect(await pad.section(B)).toEqual(await s.web(B));
}, 60_000);

describe("“Organise rows”", () => {
  it("switches each kind on and off from the iPad", async () => {
    const s = await setup({ structure: null });
    const pad = await s.ipad(s.admin, "one");
    const { A, B } = s.rows;
    const roles = async () => (await s.columns()).flatMap(({ config }) => config.role ?? []);
    const save = async (change) => {
      await pad.model.linkKinds.save(s.items, change);
      await pad.model.refreshForViewing(s.selection);
    };
    expect([pad.model.linkKinds.supported(), (await pad.page(A)).links]).toEqual([true, undefined]);
    for (const [kind, first] of [
      ["subItems", "children"],
      ["dependencies", "blocks"],
      ["duplicates", "duplicates"],
      ["related", "related"],
    ]) {
      await save({ [kind]: true });
      await pad.link(A, first, B);
      await pad.sync();
      expect([kind, s.titles(await s.web(A)), await pad.section(A)]).toEqual([kind, { [first]: ["B"] }, await s.web(A)]);
      const columns = (await pad.page(A)).links.map(({ column }) => column.id);
      expect(await pad.model.countLinkedRows(s.selection, columns)).toBe(2);
      await save({ [kind]: false });
      expect([await roles(), (await pad.page(A)).links]).toEqual([[], undefined]);
    }
  }, 120_000);

  it("adopts an existing column once its links fit, and names the rows until then", async () => {
    const s = await setup({ structure: null });
    const up = await s.column("Belongs to", "relation", { databaseId: s.items }, s.items, true);
    const { A, B, C } = s.rows;
    ok(await s.admin.patch(s.url(`/rows/${C}`), { values: { [up]: [A, B] } }));
    const pad = await s.ipad(s.admin, "one");
    const adopt = () => pad.model.linkKinds.save(s.items, { adopt: { propertyId: up, role: "parent" } });
    const refused = await adopt().catch((error) => error);
    expect(refused.details).toMatchObject({ status: 409, linkConflicts: { total: 1, rows: [{ id: C, title: "C", problem: "several" }] } });
    expect(refused.details.refusal).toBe(t("error.linksConflict", { name: "Belongs to" }));
    expect((await s.columns()).flatMap(({ config }) => config.role ?? [])).toEqual([]);
    ok(await s.admin.patch(s.url(`/rows/${C}`), { values: { [up]: [A] } }));
    await adopt();
    await pad.model.refreshForViewing(s.selection);
    expect(s.titles(await pad.section(A))).toEqual({ children: ["C"] });
    expect(s.titles(await pad.section(C))).toEqual({ parent: ["A"] });
    for (const row of [A, B, C]) expect(await pad.section(row)).toEqual(await s.web(row));
  }, 60_000);

  it("the same change sent again after a lost answer isn't made twice", async () => {
    const s = await setup({ structure: null });
    const pad = await s.ipad(s.admin, "one");
    const before = (await s.columns()).length;
    let lost = false;
    s.f.intercept(async (path, body) => {
      if (lost || !path.endsWith("/structure")) return;
      lost = true;
      // The server does it, and the answer never comes.
      ok(await s.admin.put(path, JSON.parse(body)));
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    await expect(pad.model.linkKinds.save(s.items, { related: true })).rejects.toThrow();
    await pad.model.linkKinds.save(s.items, { related: true });
    expect(await s.columns()).toHaveLength(before + 1);
  }, 60_000);

  it("is refused to somebody who may only read", async () => {
    const s = await setup({ structure: null });
    const reader = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "links-passphrase" });
    ok(await s.admin.put(`/api/pages/${s.items}/shares`, { userId: await reader.id(), role: "viewer" }));
    const pad = await s.ipad(reader, "reader");
    await expect(pad.model.linkKinds.save(s.items, { related: true })).rejects.toThrow();
    expect((await s.columns()).flatMap(({ config }) => config.role ?? [])).toEqual([]);
  }, 60_000);
});

describe("somebody who may read a part", () => {
  const known = async (pad) => JSON.stringify([await pad.replica.read("SELECT * FROM database_frames"), await pad.replica.read("SELECT command, effect, base_values, receipt FROM sync_outbox")]);

  it("sees, counts and is blocked by nothing they weren't sent, and changes none of it", async () => {
    const s = await setup();
    const { A, B, C, D } = s.rows;
    // B is an item of a project that this reader has no part in.
    const secret = await s.add("Secret", {}, s.projects);
    ok(await s.admin.patch(s.url(`/rows/${B}`), { values: { [s.inProject]: [secret] } }));
    ok(await s.change(A, "blockedBy", [B, C]));
    ok(await s.change(D, "blockedBy", [B]));
    ok(await s.change(A, "related", [B]));
    const owner = await s.admin.id();
    usePartialDatabases();
    s.app.db.transaction((tx) => setAccessColumn(tx, owner, s.items, s.inProject));
    const ada = await inviteUser(s.app, s.admin, { name: "Ada", email: "ada@example.test", password: "links-passphrase" });
    ok(await s.admin.put(`/api/pages/${s.website}/shares`, { userId: await ada.id(), role: "editor" }));
    // An iPad has a part of a database as single rows, which it shows and doesn't link from.
    const pad = await s.ipad(ada, "part", { ...s.selection, rowId: A });
    expect(s.titles(await s.web(A, ada))).toEqual({ blockedBy: ["C"] });
    expect(s.titles(await pad.section(A))).toEqual({ blockedBy: ["C"] });
    expect(JSON.stringify((await pad.page(A)).links)).not.toContain(B);
    const copy = await known(pad);
    expect([copy.includes(B), copy.includes('"B"')]).toEqual([false, false]);
    await expect(pad.link(A, "related", D)).rejects.toThrow();
    expect(s.titles(await s.web(A))).toEqual({ blockedBy: ["B", "C"], related: ["B"] });
  }, 120_000);
});
