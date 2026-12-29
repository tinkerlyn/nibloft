import type { DatabaseData, DatabaseProperty, RelatedRow } from "@nibloft/shared";
import { linkGroups, newLinkedValues, type LinkedRow, type LinkKind, type RowLinks } from "@nibloft/shared/link-kinds";
import type { LinkRole } from "@nibloft/shared/property-meanings";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pagePermissions } from "../src/db/schema.js";
import { changesOfDatabase } from "../src/row-change-log.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** What the section "Links" of an item's page asks for: the links beside the row, the search for one more, and a new item. */
let app: FastifyInstance;
let owner: Client;
let db: string;
let projects: string;
let project: string;
let properties: DatabaseProperty[];
const status = { open: "o", done: "d" };

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = db) => `/api/databases/${id}${rest}`;
const make = async (name: string, type: string, config = {}, id = db) =>
  ok(await owner.post(url("/properties", id), { name, type, config })).property as DatabaseProperty;
const add = async (title: string, values: Record<string, unknown> = {}, id = db) => ok(await owner.post(url("/rows", id), { title, values })).row.id as string;
const role = (name: LinkRole) => properties.find((p) => p.config.role === name)!.id;
const named = (name: string) => properties.find((p) => p.name === name)!.id;
const link = (row: string, name: LinkRole, ...targets: string[]) => owner.patch(url(`/rows/${row}`), { values: { [role(name)]: targets } });
interface Row {
  row: DatabaseData["rows"][number];
  properties: DatabaseProperty[];
  related: Record<string, RelatedRow>;
  links?: RowLinks;
}
const read = async (row: string, by = owner): Promise<Row> => ok(await by.get(url(`/rows/${row}`)));
/** The section: each kind with what is linked. */
const section = async (row: string, by = owner) => {
  const { row: own, properties, links } = await read(row, by);
  const groups = linkGroups(properties, own.values, links!.rows).filter(({ rows }) => rows.length);
  return Object.fromEntries(groups.map(({ role, rows }) => [role, rows.map(({ title }) => title)]));
};
const search = async (q: string, cell?: [row: string, column: string], by = owner, id = db) => {
  const query = new URLSearchParams({ q, ...(cell && { row: cell[0], column: cell[1] }) });
  return ok<{ rows: LinkedRow[]; more: boolean }>(await by.get(url(`/rows/search?${query}`, id)));
};
const titles = ({ rows }: { rows: { title: string }[] }) => rows.map(({ title }) => title);

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  const workspaceId = await owner.personalWorkspace();
  const database = async (title: string) => ok(await owner.post("/api/databases", { workspaceId, title })).database.id as string;
  projects = await database("Projects");
  db = await database("Items");
  const key = await make("Key", "text", {}, projects);
  project = await add("Website", { [key.id]: "WEB" }, projects);
  const inProject = await make("Project", "relation", { databaseId: projects });
  const id = await make("ID", "unique_id");
  await make("Status", "status", {
    options: [
      { id: status.open, name: "Open", color: "gray", group: "todo" },
      { id: status.done, name: "Done", color: "green", group: "done" },
    ],
  });
  ok(await owner.put(url(`/properties/${id.id}/meaning`), { numberBy: { relationPropertyId: inProject.id, keyPropertyId: key.id, prefix: "X" } }));
  const kinds: Record<LinkKind, true> = { subItems: true, dependencies: true, duplicates: true, related: true };
  properties = ok(await owner.put(url("/structure"), kinds)).properties;
});
afterEach(() => app.close());

describe("the links beside a row", () => {
  it("have the key, title, status and state of each, from both rows, also after a change of a cell", async () => {
    const of = { [named("Project")]: [project] };
    const a = await add("A", { ...of, [named("Status")]: status.open });
    const b = await add("B", { ...of, [named("Status")]: status.done });
    const c = await add("C");
    const written = ok<Row>(await link(a, "blocks", b, c));
    const { links, row } = await read(a);
    expect(links).toEqual({
      editable: true,
      rows: [
        {
          id: b,
          title: "B",
          icon: null,
          pageType: "document",
          key: "WEB-2",
          status: { id: status.done, name: "Done", color: "green", group: "done" },
          done: true,
        },
        { id: c, title: "C", icon: null, pageType: "document", key: "X-1", done: false, holdsUp: true },
      ],
    });
    expect(written.links).toEqual(links);
    expect(row.values[role("blocks")]).toEqual([b, c]);
    expect((await read(b)).links!.rows).toMatchObject([{ id: a, key: "WEB-1", done: false, holdsUp: true }]);
    ok(await link(a, "blocks", c));
    expect([(await read(a)).links!.rows.length, (await read(b)).links]).toEqual([1, { rows: [], editable: true }]);
  });

  it("are there for every kind, on both rows", async () => {
    const a = await add("A");
    const targets: [LinkRole, LinkRole][] = [
      ["blockedBy", "blocks"],
      ["blocks", "blockedBy"],
      ["duplicates", "duplicatedBy"],
      ["duplicatedBy", "duplicates"],
      ["related", "related"],
      ["children", "parent"],
      ["parent", "children"],
    ];
    const made: Record<string, string> = {};
    for (const [name] of targets) ok(await link(a, name, (made[name] = await add(name))));
    expect(await section(a)).toEqual(Object.fromEntries(targets.map(([name]) => [name, [name]])));
    for (const [name, twin] of targets) expect(await section(made[name]!)).toEqual({ [twin]: ["A"] });
  });

  it("are left out without a kind of link", async () => {
    const a = await add("A");
    expect(await read(a)).toHaveProperty("links");
    ok(await owner.put(url("/structure"), { subItems: false, dependencies: false, duplicates: false, related: false }));
    expect(await read(a)).not.toHaveProperty("links");
    expect(ok(await owner.patch(url(`/rows/${a}`), { values: { [named("Status")]: status.done } }))).not.toHaveProperty("links");
  });

  it("have no row in the trash, and are read-only for those who can't write the database", async () => {
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    ok(await link(a, "related", b, c));
    ok(await owner.delete(`/api/pages/${b}`));
    expect(await section(a)).toEqual({ related: ["C"] });
    const viewer = await inviteUser(app, owner, { name: "Vera", email: "vera@example.test", password: "db-password" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: db, userId: await viewer.id(), role: "viewer" })
      .run();
    const { links } = await read(a, viewer);
    expect([links!.editable, titles(links!)]).toEqual([false, ["C"]]);
    // An editor of the one row reads it, but a link would be written on the other row too.
    const alone = await inviteUser(app, owner, { name: "Alan", email: "alan@example.test", password: "db-password" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: a, userId: await alone.id(), role: "editor" })
      .run();
    const one = await alone.get(url(`/rows/${a}`));
    expect(ok<Row>(one).links).toEqual({ rows: [], editable: false });
    for (const hidden of [b, c, '"C"']) expect(one.body).not.toContain(hidden);
    expect((await alone.patch(url(`/rows/${a}`), { values: { [role("related")]: [c] } })).statusCode).not.toBe(200);
  });

  it("are nowhere on a public page", async () => {
    const [a, b] = [await add("A"), await add("B", { [named("Status")]: status.done })];
    ok(await link(a, "blockedBy", b));
    const token = ok(await owner.put(`/api/pages/${db}/public-link`, {})).link.token as string;
    for (const path of [`/api/public/${token}`, `/api/public/${token}/databases/${db}`, `/api/public/${token}/pages/${a}`]) {
      const answer = await new Client(app).get(path);
      expect(answer.body, path).not.toMatch(/"links"|"holdsUp"|"editable"/);
    }
    for (const path of [url(`/rows/${a}`), url("/rows/search")]) expect((await new Client(app).get(path)).statusCode).toBe(401);
  });
});

describe("the search for a row to link", () => {
  it("finds by key and by title, with the status, and neither the row itself nor those it is linked with", async () => {
    const of = { [named("Project")]: [project] };
    const a = await add("Login fails", of);
    const b = await add("Login is slow", { ...of, [named("Status")]: status.done });
    const c = await add("Logout", of);
    const cell: [string, string] = [a, role("blockedBy")];
    expect(titles(await search("", cell))).toEqual(["Login is slow", "Logout"]);
    expect(await search("web-2", cell)).toEqual({
      rows: [expect.objectContaining({ id: b, key: "WEB-2", done: true, status: expect.objectContaining({ name: "Done" }) })],
      more: false,
    });
    ok(await link(a, "blockedBy", b));
    expect(titles(await search("log", cell))).toEqual(["Logout"]);
    // In that kind only.
    expect(titles(await search("log", [a, role("related")]))).toEqual(["Login is slow", "Logout"]);
    expect(titles(await search("log", [c, role("blocks")]))).toEqual(["Login fails", "Login is slow"]);
    // Without a cell it answers a filter as before: all of them, and no more of each.
    const plain = await search("log");
    expect(titles(plain)).toEqual(["Login fails", "Login is slow", "Logout"]);
    expect(Object.keys(plain.rows[1]!).sort()).toEqual(["icon", "id", "key", "pageType", "title"]);
  });

  it("has twenty at a time, also when many of the first ones are linked", async () => {
    const a = await add("Start");
    const others = [];
    for (let i = 0; i < 45; i++) others.push(await add(`Row ${i}`));
    ok(await link(a, "related", ...others.slice(0, 24)));
    const first = await search("", [a, role("related")]);
    expect([titles(first), first.more]).toEqual([Array.from({ length: 20 }, (_, i) => `Row ${i + 24}`), true]);
    ok(await link(a, "related", ...others.slice(0, 25)));
    expect((await search("", [a, role("related")])).more).toBe(false);
  });

  it("offers a relation to another database all rows but those in the cell, also its own row", async () => {
    const plain = await make("See also", "relation", { databaseId: db });
    const [a, b] = [await add("A"), await add("B")];
    expect(titles(await search("", [a, plain.id]))).toEqual(["A", "B"]);
    ok(await owner.patch(url(`/rows/${a}`), { values: { [plain.id]: [b] } }));
    expect(titles(await search("", [a, plain.id]))).toEqual(["A"]);
    ok(await owner.patch(url(`/rows/${a}`), { values: { [named("Project")]: [project] } }));
    expect(await search("", [a, named("Project")], owner, projects)).toEqual({ rows: [], more: false });
  });

  it("answers for a row that can't be read as for one that doesn't exist, and is kept by no cache", async () => {
    const [a, b] = [await add("A"), await add("B")];
    ok(await link(a, "related", b));
    const guest = await inviteUser(app, owner, { name: "Gus", email: "gus@example.test", password: "db-password" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: projects, userId: await guest.id(), role: "viewer" })
      .run();
    const asked = (row: string, id = projects) => guest.get(url(`/rows/search?${new URLSearchParams({ q: "", row, column: role("related") })}`, id));
    expect((await asked(a)).body).toBe((await asked("nowhere")).body);
    expect(ok(await asked(a)).rows).toHaveLength(1);
    expect((await asked(a, db)).statusCode).toBe(404);
    expect((await asked(a)).headers["cache-control"]).toBe("private, no-store");
    expect((await owner.get(url(`/rows/search?row=${"x".repeat(65)}&column=c`))).statusCode).toBe(400);
  });
});

describe("a new item, linked in one step", () => {
  it.each(["blockedBy", "blocks", "duplicates", "duplicatedBy", "related", "parent", "children"] as const)(
    "has the project, its key and the link of the kind “%s” on both rows, as one operation",
    async (kind) => {
      const a = await add("A", { [named("Project")]: [project] });
      const userId = await owner.id();
      const since = Math.max(...changesOfDatabase(app.db, userId, db).map(({ id }) => id));
      const { row } = await read(a);
      const made = ok(await owner.post(url("/rows"), { title: "Made", values: newLinkedValues(properties, row, kind) })).row;
      expect([made.values[named("Project")], Object.values(made.keys)]).toEqual([[project], ["WEB-2"]]);
      expect(await section(a)).toEqual({ [kind]: ["Made"] });
      expect((await read(a)).links!.rows).toMatchObject([{ id: made.id, key: "WEB-2" }]);
      const lines = changesOfDatabase(app.db, userId, db, { since });
      expect(lines.map(({ kind, rowId }) => [kind, rowId]).sort()).toEqual([
        ["row.changed", a],
        ["row.created", made.id],
      ]);
      expect(new Set(lines.map(({ operationId }) => operationId)).size).toBe(1);
    },
  );

  it("leaves no row behind when it is refused, nor for those who can't write the other row", async () => {
    const a = await add("A");
    const count = () => app.db.$client.prepare("SELECT count(*) FROM pages WHERE parent_id = ?").pluck().get(db);
    const before = [count(), (await read(a)).row];
    const refused = await owner.post(url("/rows"), { title: "Made", values: { [role("blocks")]: [a], [role("blockedBy")]: [a] } });
    expect([refused.statusCode, refused.json().error]).toEqual([400, "link_loop"]);
    expect([count(), (await read(a)).row]).toEqual(before);
    const editor = await inviteUser(app, owner, { name: "Edda", email: "edda@example.test", password: "db-password" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: a, userId: await editor.id(), role: "editor" })
      .run();
    expect((await editor.post(url("/rows"), { title: "Made", values: { [role("blocks")]: [a] } })).statusCode).toBe(404);
    expect(count()).toBe(before[0]);
  });
});
