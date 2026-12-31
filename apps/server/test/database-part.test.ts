import { randomUUID } from "node:crypto";
import { applyView, roleOfRow, THIS_PAGE, type DatabaseData, type DatabaseRow, type PageRole, type ViewConfig } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { pagePermissions } from "../src/db/schema.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, withoutTrace, type LeakTracker } from "./project-leaks-data.js";

/**
 * The part of a database that somebody gets, for each kind of share there is: what they read, what they may change, and what
 * stays the same for whoever reads all of it. The tracker of the leak matrix, with a third project and more people.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
/** A third project with items, that G, E, V, S and H know nothing of. */
let c: string;
let inC: string;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};

/** What each may read and change, by their shares: on pages of the tracker. */
const kinds = {
  "nothing at all": [],
  "one project, as viewer": [["a", "viewer"]],
  "one project, as commenter": [["a", "commenter"]],
  "one project, as editor": [["a", "editor"]],
  "two projects, one as editor": [["a", "viewer"], ["c", "editor"]],
  "one item alone": [["inA", "editor"]],
  "one project, and one item of another": [["a", "viewer"], ["inC", "editor"]],
  "the whole tracker, and one project as editor": [["items", "viewer"], ["a", "editor"]],
  "a share that ended a moment ago": [["a", "editor"]],
} satisfies Record<string, [string, PageRole][]>;
type Kind = keyof typeof kinds;
const people = {} as Record<Kind, { id: string; client: Client }>;

const pageOf = (name: string) => ({ ...tracker.page, c, inC })[name as "a"];
const items = () => `/api/databases/${tracker.page.items}`;
const linked = (page: string, block = "block") => `${items()}?${new URLSearchParams({ page, block })}`;
const read = async (kind: Kind, url = items()) => {
  const answer = await people[kind].client.get(url);
  if (!kind.startsWith("the whole")) withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${kind}: ${url}`);
  return answer;
};
const database = async (kind: Kind, url = items()) => ok(await read(kind, url)).database as DatabaseData;

beforeAll(async () => {
  app = await makeApp();
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, column, page } = tracker;
  // The item that came from B still had an option of it, which its readers would then know.
  ok(await client.O.patch(`${items()}/rows/${page.moved}`, { values: { [column.area]: null } }));
  c = ok(await client.O.post(`/api/databases/${page.projects}/rows`, { title: "Project C" })).row.id;
  inC = ok(await client.O.post(`${items()}/rows`, { title: "Item of C", values: { [column.project]: [c], [column.blockedBy]: [page.plain, page.inB] } })).row.id;
  for (const [i, kind] of (Object.keys(kinds) as Kind[]).entries()) {
    const { id } = app.db.transaction((tx) => insertUser(tx, { name: `Person ${i}`, email: `person-${i}@example.test`, role: "member", locale: "en", passwordHash: "fixture" }));
    const client = new Client(app);
    client.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
    people[kind] = { id, client };
    for (const [name, role] of kinds[kind]) app.db.insert(pagePermissions).values({ pageId: pageOf(name), userId: id, role: role as PageRole }).run();
  }
});
afterAll(() => app.close());
beforeEach(() => usePartialDatabases());

const refused = async (kind: Kind, method: string, path: string, body?: unknown) => {
  const { client } = people[kind];
  const [answer, invented] = [await client.request(method, items() + path, body), await client.request(method, `/api/databases/${randomUUID()}${path}`, body)];
  expect([answer.statusCode, answer.body], `${kind}: ${method} ${path}`).toEqual([404, invented.body]);
};

describe("what somebody reads of the items", () => {
  const ofA = () => [tracker.page.inA, tracker.page.alone, tracker.page.plain, tracker.page.moved];
  const expected: [Kind, () => string[], () => string[]][] = [
    ["one project, as viewer", ofA, () => []],
    ["one project, as commenter", ofA, () => []],
    ["one project, as editor", ofA, ofA],
    ["two projects, one as editor", () => [...ofA(), inC], () => [inC]],
    ["one project, and one item of another", () => [...ofA(), inC], () => [inC]],
  ];
  it.each(expected)("%s: these rows, and what they may change", async (kind, rows, changes) => {
    const { page, column } = tracker;
    const data = await database(kind);
    expect(data.rows.map(({ id }) => id).sort()).toEqual(rows().sort());
    expect(data.rows.filter((row) => roleOfRow(data, row) === "editor").map(({ id }) => id).sort()).toEqual(changes().sort());
    const query = ok(await people[kind].client.post(`${items()}/query`, { limit: 2 }));
    expect([query.total, query.nextCursor]).toEqual([rows().length, "2"]);
    const csv = (await read(kind, `${items()}/export`)).body.trim().split("\n");
    expect(csv).toHaveLength(rows().length + 1);
    // Every row they read is a page they can open, and every other row isn't.
    for (const id of [...ofA(), inC, page.inB, page.none, page.two])
      expect((await people[kind].client.get(`/api/pages/${id}`)).statusCode, id).toBe(rows().includes(id) ? 200 : 404);
    // On the page of a project there are its items alone, also with a second project.
    const shown = await database(kind, linked(page.a, "anywhere"));
    const view = shown.views[0]!;
    expect(view.config.simpleFilters).toEqual([{ propertyId: column.project, operator: "contains", rowIds: [THIS_PAGE] }]);
    expect(applyView({ ...shown, me: people[kind].id, page: page.a }, view.config, new Date()).map(({ id }) => id).sort()).toEqual(ofA().sort());
  });

  it.each(["nothing at all", "one item alone"] as const)("%s: the database is unknown, whatever is asked", async (kind) => {
    for (const path of ["", `?${new URLSearchParams({ page: tracker.page.a, block: "b" })}`, "/export", "/properties", "/presentation"]) await refused(kind, "GET", path);
    await refused(kind, "POST", "/query", {});
    await refused(kind, "POST", "/views", { name: "New", type: "table", owner: { pageId: tracker.page.a, blockId: "b" } });
    // Neither its name nor the names of its views, wherever the one item is read.
    if (kind === "one item alone") {
      const row = ok(await read(kind, `${items()}/rows/${tracker.page.inA}`));
      expect(Object.keys(row)).not.toContain("title");
      const { page } = ok(await read(kind, `/api/pages/${tracker.page.inA}`));
      expect(JSON.stringify(page)).not.toContain('"Items"');
    }
  });

  it("the whole tracker, and one project as editor: all rows, and exactly those of the project to change", async () => {
    const kind = "the whole tracker, and one project as editor";
    const { column, page } = tracker;
    const data = await database(kind);
    const all = ok(await tracker.client.O.get(items())).database as DatabaseData;
    expect(data.rows.map(({ id }) => id)).toEqual(all.rows.map(({ id }) => id));
    const mine = data.rows.filter((row) => roleOfRow(data, row) === "editor").map(({ id }) => id);
    expect(mine.sort()).toEqual(ofA().sort());
    // As the server has it.
    for (const { id } of data.rows) {
      const answer = await people[kind].client.patch(`${items()}/rows/${id}`, { values: { [column.estimate]: data.rows.find((row) => row.id === id)!.values[column.estimate] ?? null } });
      expect(answer.statusCode === 200, id).toBe(mine.includes(id));
    }
    expect((await people[kind].client.patch(`${items()}/views/${all.views[0]!.id}`, { name: "Mine" })).statusCode).toBe(404);
    expect(ok(await people[kind].client.get(`${items()}?${new URLSearchParams({ page: page.a, block: "whole" })}`)).database.linked.canEditViews).toBe(true);
  });

  it("a share that ended a moment ago: everything is unknown at once, with the tag of the answer they still have", async () => {
    const kind = "a share that ended a moment ago";
    const { client, id } = people[kind];
    const { column, page } = tracker;
    const url = linked(page.a, "ending");
    const { headers } = await read(kind, url);
    const view = ok(await client.post(`${items()}/views`, { name: "Mine", type: "table", owner: { pageId: page.a, blockId: "ending" } })).view.id;
    app.db.$client.prepare("DELETE FROM page_permissions WHERE user_id = ?").run(id);
    const again = await client.request("GET", url, undefined, { "if-none-match": headers.etag as string });
    expect([again.statusCode, again.headers.etag]).toEqual([404, undefined]);
    for (const path of ["", "/export", `/export?viewId=${view}`, `/groups?property=${column.project}`]) await refused(kind, "GET", path);
    await refused(kind, "POST", "/query", { viewId: view });
    await refused(kind, "PATCH", `/views/${view}`, { name: "Still mine" });
    await refused(kind, "DELETE", `/views/${view}`);
  });
});

describe("the page of a project", () => {
  it("stores no view when a reader opens it, and one when an editor changes something first", async () => {
    const { column, page } = tracker;
    const stored = () => app.db.$client.prepare("SELECT count(*) FROM database_views").pluck().get();
    const before = stored();
    const data = await database("one project, as editor", linked(page.a, "first"));
    await database("one project, as viewer", linked(page.a, "first"));
    expect(stored()).toBe(before);
    const [view] = data.views;
    const input = { name: "Table", type: view!.type, owner: { pageId: page.a, blockId: "first" }, config: { ...view!.config, sorts: [{ propertyId: column.estimate, direction: "asc" }] } };
    const viewer = people["one project, as viewer"].client;
    // As for a page they can read and not change, elsewhere.
    expect((await viewer.post(`${items()}/views`, input)).statusCode).toBe((await viewer.patch(`/api/pages/${page.a}`, { title: "Mine" })).statusCode);
    const made = ok(await people["one project, as editor"].client.post(`${items()}/views`, input)).view;
    expect(stored()).toBe((before as number) + 1);
    expect(made.config).toMatchObject({ simpleFilters: [{ propertyId: column.project, operator: "contains", rowIds: [THIS_PAGE] }], sorts: input.config.sorts });
    // The page of the other project has none yet.
    const other = await database("two projects, one as editor", linked(c, "first"));
    expect([other.views[0]!.id, other.linked!.canEditViews]).toEqual(["", true]);
    expect(applyView({ ...other, me: null, page: c }, other.views[0]!.config, new Date()).map(({ id }) => id)).toEqual([inC]);
  });

  it("shows a view that names a project to those who read it, and to nobody else", async () => {
    const { client, column, page } = tracker;
    const config: ViewConfig = { filters: [{ propertyId: column.project, operator: "contains", rowIds: [c] }] };
    const { view } = ok(await client.O.post(`${items()}/views`, { name: "Of C", type: "table", owner: { pageId: page.a, blockId: "names" }, config }));
    expect((await database("two projects, one as editor", linked(page.a, "names"))).views.map(({ name }) => name)).toEqual(["Of C"]);
    const one = await read("one project, as viewer", linked(page.a, "names"));
    expect((one.json().database as DatabaseData).views.map(({ id }) => id)).toEqual([""]);
    for (const text of [c, "Project C", "Of C", view.id]) expect(one.body).not.toContain(text);
  });

  it("doesn't let settings and a copy of another view be sent together", async () => {
    const input = { name: "New", type: "table", owner: { pageId: tracker.page.a, blockId: "both" }, config: {}, duplicateOf: randomUUID() };
    expect((await tracker.client.O.post(`${items()}/views`, input)).statusCode).toBe(400);
  });
});

describe("switched off", () => {
  beforeEach(() => usePartialDatabases(false));

  it("nobody gets a part of a database", async () => {
    for (const kind of Object.keys(kinds) as Kind[]) if (!kind.startsWith("the whole")) await refused(kind, "GET", "");
  });

  it("whoever reads all of it gets the same, to the byte, as with it switched on", async () => {
    const { client, page } = tracker;
    const urls = [
      items(),
      linked(page.a, "whole"),
      `${items()}/properties`,
      `${items()}/presentation`,
      `${items()}/export`,
      `${items()}/export?format=json`,
      `${items()}/rows/${page.inA}`,
      `/api/databases/${page.reports}`,
      `/api/databases/${page.projects}`,
      `/api/pages/${page.a}`,
    ];
    const answers = async () => {
      const got: unknown[] = [];
      for (const url of urls) {
        const { statusCode, body, headers } = await client.O.get(url);
        got.push([url, statusCode, headers.etag, body]);
      }
      const { body } = await client.O.post(`${items()}/query`, { sorts: [{ propertyId: tracker.column.estimate, direction: "asc" }] });
      return [...got, body];
    };
    await answers();
    const off = await answers();
    usePartialDatabases();
    expect(await answers()).toEqual(off);
    // Nothing new is in them: neither that it is a part, nor a role of a row, which the role on the database says for all.
    const data = ok(await client.O.get(items())).database as DatabaseData;
    expect([data.partial, data.createIn, data.rows.some((row: DatabaseRow) => row.role)]).toEqual([undefined, undefined, false]);
  });
});
