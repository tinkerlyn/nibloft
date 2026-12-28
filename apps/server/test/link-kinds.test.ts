import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import { columnsOfKind, LINK_KINDS, type LinkConflicts, type LinkKind } from "@nibloft/shared/link-kinds";
import type { LinkRole } from "@nibloft/shared/property-meanings";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { databaseProperties, pagePermissions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let db: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = db) => `/api/databases/${id}${rest}`;
const read = async (id = db): Promise<DatabaseData> => ok(await boris.get(url("", id))).database;
const structure = (body: object, id = db) => boris.put(url("/structure", id), body);
const switched = async (...kinds: LinkKind[]) => {
  const { properties } = ok(await structure(Object.fromEntries(kinds.map((kind) => [kind, true])))) as { properties: DatabaseProperty[] };
  return (role: LinkRole) => properties.find((p) => p.config.role === role)!.id;
};
const add = async (title: string, values: Record<string, unknown> = {}) => ok(await boris.post(url("/rows"), { title, values })).row.id as string;
const write = (row: string, column: string, targets: string[], by = boris) => by.patch(url(`/rows/${row}`), { values: { [column]: targets } });
/** What is stored in a cell, whatever the row is: also in the trash, and with ids that aren't shown. */
const stored = (row: string, column: string) =>
  ((app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, row)).get()!.props as Record<string, string[]> | null)?.[column] ?? []) as string[];
const store = (row: string, cells: Record<string, string[]>) => app.db.update(pages).set({ props: cells }).where(eq(pages.id, row)).run();
const relation = async (name: string, twoWay = false, config = {}) =>
  ok(await boris.post(url("/properties"), { name, type: "relation", config: { databaseId: db, ...config }, twoWay })).property as DatabaseProperty;
const columnOf = async (id: string) => (await read()).properties.find((p) => p.id === id)!;
const adopt = (propertyId: string, role: LinkRole) => structure({ adopt: { propertyId, role } });
const conflicts = async (propertyId: string, role: LinkRole) => {
  const before = [app.db.select().from(pages).all(), app.db.select().from(databaseProperties).all()];
  const answer = ok<LinkConflicts & { error: string; data?: LinkConflicts }>(await adopt(propertyId, role), 409);
  expect(answer.error).toBe("links_conflict");
  // Nothing was changed.
  expect([app.db.select().from(pages).all(), app.db.select().from(databaseProperties).all()]).toEqual(before);
  const { total, rows } = answer.data ?? answer;
  expect(total).toBe(rows.length);
  return rows.map(({ title, problem }) => `${title}: ${problem}`).sort();
};

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  db = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title: "Items" })).database.id;
});

describe("switching kinds on and off", () => {
  it("makes the columns of each kind once, two that point to each other and one for related that points to itself", async () => {
    const on = await switched("subItems", "dependencies", "duplicates", "related");
    const { properties } = await read();
    for (const [kind, roles] of Object.entries(LINK_KINDS) as [LinkKind, readonly LinkRole[]][]) {
      const columns = columnsOfKind(properties, kind);
      expect(columns.map((p) => p.config.role)).toEqual(roles);
      columns.forEach((p, i) => expect(p.config).toEqual({ databaseId: db, role: roles[i], twinPropertyId: columns[(i + 1) % columns.length]!.id }));
    }
    expect(new Set(properties.map((p) => p.name)).size).toBe(properties.length);
    const again = await switched("subItems", "dependencies", "duplicates", "related");
    for (const role of ["parent", "blocks", "duplicates", "related"] as const) expect(again(role)).toBe(on(role));
  });

  it("removes the columns and links of that kind only", async () => {
    const on = await switched("duplicates", "related", "subItems");
    const [a, b] = [await add("A"), await add("B")];
    ok(await write(a, on("duplicates"), [b]));
    ok(await write(a, on("related"), [b]));
    ok(await write(a, on("parent"), [b]));
    ok(await structure({ related: false }));
    expect(columnsOfKind((await read()).properties, "related")).toEqual([]);
    expect([stored(a, on("related")), stored(b, on("related"))]).toEqual([[], []]);
    expect([stored(a, on("duplicates")), stored(b, on("duplicatedBy"))]).toEqual([[b], [a]]);
    // By its column too: the other side goes with it.
    ok(await boris.delete(url(`/properties/${on("duplicatedBy")}`)));
    expect(columnsOfKind((await read()).properties, "duplicates")).toEqual([]);
    expect([stored(a, on("duplicates")), stored(a, on("parent")), stored(b, on("children"))]).toEqual([[], [b], [a]]);
    const related = (await switched("related"))("related");
    ok(await boris.delete(url(`/properties/${related}`)));
    expect((await read()).properties.map((p) => p.config.role).filter(Boolean)).toEqual(["parent", "children"]);
  });

  it("is refused in a locked database, for readers, and with settings it doesn't know", async () => {
    const reader = await inviteUser(app, boris, { name: "Rita", email: "rita@example.test", password: "db-password" });
    app.db.insert(pagePermissions).values({ pageId: db, userId: await reader.id(), role: "viewer" }).run();
    expect((await reader.put(url("/structure"), { related: true })).statusCode).toBe(404);
    expect((await structure({ siblings: true })).statusCode).toBe(400);
    ok(await boris.patch(`/api/pages/${db}`, { locked: true }));
    expect((await structure({ related: true })).statusCode).not.toBe(200);
    expect((await read()).properties.some((p) => p.config.role)).toBe(false);
  });

  it("can't be done, or undone, by an ordinary change of a column", async () => {
    const on = await switched("related", "duplicates");
    const before = await columnOf(on("related"));
    ok(await boris.patch(url(`/properties/${on("related")}`), { name: "See also", config: { databaseId: db, role: "blocks", twinPropertyId: null } }));
    expect(await columnOf(on("related"))).toEqual({ ...before, name: "See also" });
    expect((await boris.put(url(`/properties/${on("duplicates")}/meaning`), { single: true })).statusCode).toBe(400);
    expect((await boris.put(url(`/properties/${on("duplicates")}/meaning`), { role: "blocks" })).statusCode).toBe(400);
    expect((await boris.patch(url(`/properties/${on("related")}`), { type: "text" })).statusCode).toBe(400);
  });
});

describe("the rules of the kinds, from both sides", () => {
  it.each(Object.values(LINK_KINDS).flat())("a row can't be linked to itself by “%s”", async (role) => {
    const on = await switched("subItems", "dependencies", "duplicates", "related");
    const a = await add("A");
    expect(ok(await write(a, on(role), [a]), 400).error).toBe("self_link");
  });

  it.each([
    ["duplicates", "duplicates", "duplicatedBy"],
    ["dependencies", "blockedBy", "blocks"],
    ["subItems", "parent", "children"],
  ] as const)("a circle of %s is refused with a text of its own, however it is closed", async (kind, one, other) => {
    const on = await switched(kind);
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    ok(await write(a, on(one), [b]));
    ok(await write(b, on(one), [c]));
    for (const res of [await write(b, on(one), [a]), await write(a, on(other), [b]), await write(c, on(one), [a]), await write(a, on(other), [c])]) {
      const { error, message } = ok(res, 400);
      expect(error).toBe("link_loop");
      expect(message).toMatch({ duplicates: /doublon/, dependencies: /s'attendre elle-même/, subItems: /propres sous-éléments/ }[kind]);
    }
    // Closed by a new row with links on both sides, in one step.
    expect(ok(await boris.post(url("/rows"), { title: "D", values: { [on(one)]: [a], [on(other)]: [c] } }), 400).error).toBe("link_loop");
    // Turned round in one step: what the same change takes away doesn't count.
    ok(await boris.patch(url(`/rows/${b}`), { values: { [on(one)]: [a], [on(other)]: [] } }));
    expect([stored(b, on(one)), stored(a, on(other)), stored(a, on(one)), stored(c, on(other))]).toEqual([[a], [b], [], []]);
  });

  it("a duplicate has one original: a second one is refused, and choosing it from the other side moves the row", async () => {
    const on = await switched("duplicates");
    const [copy, first, second] = [await add("Copy"), await add("First"), await add("Second")];
    expect(ok(await write(copy, on("duplicates"), [first, second]), 400).error).toBe("one_entry");
    ok(await write(copy, on("duplicates"), [first]));
    ok(await write(second, on("duplicatedBy"), [copy]));
    expect([stored(copy, on("duplicates")), stored(first, on("duplicatedBy")), stored(second, on("duplicatedBy"))]).toEqual([[second], [], [copy]]);
  });

  it("related stands on both rows, may go round in a circle, and is taken away from either", async () => {
    const related = (await switched("related"))("related");
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    ok(await write(a, related, [b]));
    ok(await write(b, related, [a, c]));
    ok(await write(c, related, [b, a]));
    expect([a, b, c].map((row) => [...stored(row, related)].sort())).toEqual([[b, c].sort(), [a, c].sort(), [a, b].sort()]);
    ok(await write(c, related, [a]));
    expect(stored(b, related)).toEqual([a]);
    // A new row, and a copy with its links.
    const d = await add("D", { [related]: [c] });
    expect(stored(c, related)).toEqual([a, d]);
    const copy = ok(await boris.post(url(`/rows/${d}/duplicate`), {})).row.id;
    expect([stored(copy, related), stored(c, related)]).toEqual([[c], [a, d, copy]]);
  });

  it("two people link the same rows at the same time, each from the other side", async () => {
    const eva = await inviteUser(app, boris, { name: "Eva", email: "eva@example.test", password: "db-password" });
    app.db.insert(pagePermissions).values({ pageId: db, userId: await eva.id(), role: "editor" }).run();
    const on = await switched("related", "dependencies");
    const [a, b] = [await add("A"), await add("B")];
    for (const res of await Promise.all([write(a, on("related"), [b]), write(b, on("related"), [a], eva)])) ok(res);
    expect([stored(a, on("related")), stored(b, on("related"))]).toEqual([[b], [a]]);
    // Each says that the other blocks: the second one is a circle.
    const both = await Promise.all([write(a, on("blockedBy"), [b]), write(b, on("blockedBy"), [a], eva)]);
    expect(both.map((res) => res.statusCode).sort()).toEqual([200, 400]);
    expect(stored(a, on("blockedBy")).length + stored(b, on("blockedBy")).length).toBe(1);
  });

  it("a chosen row has to be one the person may edit, and a hidden one is answered like an unknown one", async () => {
    const on = await switched("related", "subItems");
    const [mine, hidden, parent] = [await add("Mine"), await add("Hidden"), await add("Parent")];
    ok(await write(parent, on("children"), [hidden]));
    const guest = await inviteUser(app, boris, { name: "Guy", email: "guy@example.test", password: "db-password" });
    app.db.insert(pagePermissions).values({ pageId: mine, userId: await guest.id(), role: "editor" }).run();
    ok(await guest.patch(url(`/rows/${mine}`), { title: "Still mine" }));
    for (const role of ["related", "parent", "children"] as const) {
      const [known, unknown] = [await write(mine, on(role), [hidden], guest), await write(mine, on(role), ["invented"], guest)];
      expect(known.statusCode).not.toBe(200);
      expect([known.statusCode, known.json()]).toEqual([unknown.statusCode, unknown.json()]);
    }
    expect([stored(hidden, on("related")), stored(hidden, on("parent"))]).toEqual([[], [parent]]);
  });

  it("an import can't close a circle either", async () => {
    const on = await switched("dependencies");
    const [first, second] = [await add("First"), await add("Second")];
    ok(await write(second, on("blockedBy"), [first]));
    const { properties } = await read();
    const name = (id: string) => properties.find((p) => p.id === id)!.name;
    const csv = `${properties[0]!.name},${name(on("blockedBy"))},${name(on("blocks"))}\nBetween,Second,First\n`;
    const refused = ok(await boris.post(url("/import"), { csv }), 400);
    expect(refused).toMatchObject({ error: "link_loop", message: expect.stringContaining("Between") });
    expect((await read()).rows).toHaveLength(2);
  });
});

describe("a column that is there becomes a kind", () => {
  it("one-way as related: both sides are complete, and the column keeps its name and links", async () => {
    const column = await relation("See also");
    const [a, b, c, trashed] = [await add("A"), await add("B"), await add("C"), await add("Trashed")];
    ok(await write(a, column.id, [c, b]));
    ok(await write(b, column.id, [a]));
    ok(await write(trashed, column.id, [c]));
    ok(await boris.post(url("/rows/delete"), { ids: [trashed] }));
    ok(await adopt(column.id, "related"));
    expect(await columnOf(column.id)).toMatchObject({ name: "See also", config: { databaseId: db, role: "related", twinPropertyId: column.id } });
    expect([a, b, c, trashed].map((row) => stored(row, column.id))).toEqual([[c, b], [a], [a, trashed], [c]]);
    expect((await read()).properties.filter((p) => p.type === "relation")).toHaveLength(1);
    // The one in the trash comes back complete.
    ok(await boris.post(`/api/pages/${trashed}/restore`, {}));
    const values = new Map((await read()).rows.map((row) => [row.id, row.values[column.id]]));
    expect([values.get(trashed), values.get(c)]).toEqual([[c], [a, trashed]]);
  });

  it.each([
    ["blockedBy", "blocks"],
    ["blocks", "blockedBy"],
    ["parent", "children"],
    ["duplicatedBy", "duplicates"],
  ] as const)("one-way as “%s”: the column of the other side is added", async (role, other) => {
    const column = await relation("Links");
    const [a, b] = [await add("A"), await add("B")];
    ok(await write(a, column.id, [b]));
    ok(await adopt(column.id, role));
    const { properties } = await read();
    const twin = properties.find((p) => p.config.role === other)!;
    expect(twin.config).toEqual({ databaseId: db, role: other, twinPropertyId: column.id });
    expect((await columnOf(column.id)).config).toEqual({ databaseId: db, role, twinPropertyId: twin.id });
    expect([stored(a, column.id), stored(b, twin.id), stored(a, twin.id)]).toEqual([[b], [a], []]);
    // It is a kind like one that was switched on.
    expect((await write(b, column.id, [a])).statusCode).toBe(400);
    ok(await write(a, column.id, []));
    expect(stored(b, twin.id)).toEqual([]);
  });

  it("two-way as a pair: both columns stay, and a link that one side lost is there again", async () => {
    const column = await relation("Blocked by", true);
    const twin = column.config.twinPropertyId!;
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    ok(await write(a, column.id, [b]));
    store(c, { [twin]: [b] });
    ok(await adopt(column.id, "blockedBy"));
    expect(await columnOf(twin)).toMatchObject({ config: { role: "blocks", twinPropertyId: column.id } });
    expect([stored(a, column.id), stored(b, column.id), stored(b, twin), stored(c, twin)]).toEqual([[b], [c], [a], [b]]);
    expect((await read()).properties.filter((p) => p.type === "relation")).toHaveLength(2);
  });

  it("two-way as related: the links of both are in one column, and the other stays as it was, one-way", async () => {
    const column = await relation("Goes with", true);
    const twin = column.config.twinPropertyId!;
    const [a, b] = [await add("A"), await add("B")];
    ok(await write(a, column.id, [b]));
    ok(await adopt(column.id, "related"));
    expect([stored(a, column.id), stored(b, column.id), stored(b, twin)]).toEqual([[b], [a], [a]]);
    expect((await columnOf(twin)).config).toEqual({ databaseId: db, twinPropertyId: null });
    ok(await boris.delete(url(`/properties/${twin}`)));
    expect([stored(a, column.id), stored(b, column.id)]).toEqual([[b], [a]]);
  });

  it("names the rows that don't fit, and changes nothing", async () => {
    const column = await relation("Links");
    const [a, b, c, d] = [await add("A"), await add("B"), await add("C"), await add("D")];
    ok(await write(a, column.id, [b]));
    ok(await write(b, column.id, [c]));
    ok(await write(c, column.id, [a]));
    ok(await write(d, column.id, [a, b, d]));
    expect(await conflicts(column.id, "blockedBy")).toEqual(["A: loop", "B: loop", "C: loop", "D: self"]);
    expect(await conflicts(column.id, "parent")).toEqual(["A: loop", "B: loop", "C: loop", "D: self", "D: several"]);
    // As the list of an original, it is A and B that would have two.
    expect(await conflicts(column.id, "duplicatedBy")).toEqual(["A: loop", "A: several", "B: loop", "B: several", "C: loop", "D: self"]);
    expect(await conflicts(column.id, "related")).toEqual(["D: self"]);
    ok(await write(d, column.id, [a, b]));
    ok(await adopt(column.id, "related"));
    ok(await structure({ related: false }));
  });

  it("asks nothing about a second entry in the trash, but does about a row template", async () => {
    const column = await relation("Parent");
    const [child, live, trashed] = [await add("Child"), await add("Live"), await add("Trashed")];
    ok(await write(child, column.id, [trashed, live]));
    ok(await boris.post(url("/rows/delete"), { ids: [trashed] }));
    const template = ok(await boris.post(url("/templates"), {})).template.id;
    store(template, { [column.id]: [live, child] });
    expect(await conflicts(column.id, "parent")).toHaveLength(1);
    store(template, { [column.id]: [live] });
    ok(await adopt(column.id, "parent"));
    const children = (await read()).properties.find((p) => p.config.role === "children")!.id;
    expect([stored(child, column.id), stored(live, children), stored(trashed, children)]).toEqual([[live], [child], []]);
    // The template gives its rows a parent, and is nobody's sub-item itself.
    const made = ok(await boris.post(url("/rows"), { title: "Made", templateId: template })).row.id;
    expect([stored(made, column.id), stored(live, children)]).toEqual([[live], [child, made]]);
  });

  it("a row template that links to a row doesn't show in that row's cell, and leaves nothing behind", async () => {
    const of = await switched("dependencies", "related");
    const [a, b] = [await add("A"), await add("B")];
    const template = ok(await boris.post(url("/templates"), {})).template.id;
    for (const role of ["blockedBy", "related"] as const) ok(await write(template, of(role), [a]));
    expect([stored(template, of("blockedBy")), stored(template, of("related"))]).toEqual([[a], [a]]);
    expect([stored(a, of("blocks")), stored(a, of("related"))]).toEqual([[], []]);
    ok(await write(b, of("related"), [a]));
    ok(await write(template, of("related"), []));
    expect(stored(a, of("related"))).toEqual([b]);
    // A cell that holds a template from before is tidied up with the template's link.
    store(a, { [of("related")]: [b], [of("blocks")]: [template, b] });
    ok(await write(template, of("blockedBy"), []));
    expect(stored(a, of("blocks"))).toEqual([b]);
  });

  it("refuses an other side with more than 500 rows", async () => {
    const column = await relation("Blocked by");
    const hub = await add("Hub");
    const { workspaceId } = app.db.select().from(pages).where(eq(pages.id, db)).get()!;
    app.db.transaction((tx) => {
      for (let i = 0; i < 501; i++) tx.insert(pages).values({ id: `row-${i}`, kind: "row", workspaceId, parentId: db, title: `${i}`, props: { [column.id]: [hub] } }).run();
    });
    expect(await conflicts(column.id, "blockedBy")).toEqual(["Hub: full"]);
    expect(await conflicts(column.id, "related")).toEqual(["Hub: full"]);
  });

  it("only a relation of the database to itself without another use, and only while the kind is off", async () => {
    const other = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title: "Other" })).database.id;
    const [elsewhere, own, second] = [await relation("Elsewhere", false, { databaseId: other }), await relation("Own"), await relation("Second")];
    const text = ok(await boris.post(url("/properties"), { name: "Text", type: "text" })).property.id;
    for (const id of [elsewhere.id, text]) expect(ok(await adopt(id, "related"), 400).error).toBe("link_unfit");
    expect((await adopt("nothing", "related")).statusCode).toBe(404);
    ok(await boris.put(url(`/properties/${second.id}/meaning`), { meaning: ["tracker.release"] }));
    expect(ok(await adopt(second.id, "related"), 400).error).toBe("link_unfit");
    ok(await adopt(own.id, "blocks"));
    expect(ok(await adopt(own.id, "related"), 400).error).toBe("link_unfit");
    const third = await relation("Third");
    expect(ok(await adopt(third.id, "blockedBy"), 409)).toMatchObject({ error: "link_kind_taken", message: expect.stringContaining("Bloqu") });
    ok(await adopt(third.id, "related"));
  });

  it("“one entry only” gives way to the limit of the kind", async () => {
    const column = await relation("Blocked by");
    ok(await boris.put(url(`/properties/${column.id}/meaning`), { single: true }));
    ok(await adopt(column.id, "blockedBy"));
    expect((await columnOf(column.id)).config.single).toBeUndefined();
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    ok(await write(a, column.id, [b, c]));
  });
});

it("a copied database has the kinds for itself, with the links of its rows", async () => {
  const on = await switched("related", "duplicates");
  const [a, b] = [await add("A"), await add("B")];
  ok(await write(a, on("related"), [b]));
  ok(await write(a, on("duplicates"), [b]));
  const copy = ok(await boris.post(`/api/pages/${db}/duplicate`, {})).page.id;
  const { properties, rows } = await read(copy);
  const column = (role: LinkRole) => properties.find((p) => p.config.role === role)!;
  expect(column("related").config).toEqual({ databaseId: copy, role: "related", twinPropertyId: column("related").id });
  const [copyA, copyB] = ["A", "B"].map((title) => rows.find((row) => row.title === title)!);
  expect(copyA!.values).toMatchObject({ [column("related").id]: [copyB!.id], [column("duplicates").id]: [copyB!.id] });
  expect(copyB!.values).toMatchObject({ [column("related").id]: [copyA!.id], [column("duplicatedBy").id]: [copyA!.id] });
  expect(column("related").id).not.toBe(on("related"));
});
