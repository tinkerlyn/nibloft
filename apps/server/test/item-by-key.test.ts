import { randomUUID } from "node:crypto";
import type { DatabaseRow, SearchResult } from "@nibloft/shared";
import { parseItemKey, type KeyMatch } from "@nibloft/shared/row-keys";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findByKey } from "../src/key-lookup.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** Items found by their keys: the route, search, the row routes and assistants. */

let app: FastifyInstance;
let boris: Client;
let space: string;
let items: string;
let projects: string;
let ref: string;
let project: string;
let key: string;
let web: string;
let mobile: string;

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (title: string, workspaceId = space, client = boris) =>
  ok(await client.post("/api/databases", { workspaceId, parentId: null, title })).database.id as string;
const column = async (type: string, config = {}, id = items, name = `${type} ${randomUUID().slice(0, 4)}`, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property as { id: string; config: Record<string, any> };
const add = async (values: Record<string, unknown> = {}, title = "", id = items) =>
  ok(await boris.post(url("/rows", id), { title, values })).row as DatabaseRow;
const move = async (row: string, to: string) => ok(await boris.patch(url(`/rows/${row}`), { values: { [project]: [to] } }));
const trash = async (id: string) => ok(await boris.delete(`/api/pages/${id}`));
const numbering = (input: Record<string, unknown>) => boris.put(url(`/properties/${ref}/meaning`), input);
const switchOn = async () => ok(await numbering({ numberBy: { relationPropertyId: project, keyPropertyId: key } }));
const byKey = (text: string, who = boris) => who.get(`/api/items/by-key/${encodeURIComponent(text)}`);
const matches = async (text: string, who = boris) => {
  const answer = await byKey(text, who);
  if (answer.statusCode === 404) return [];
  return ok<{ matches: KeyMatch[] }>(answer).matches;
};
/** The items found, each as "id:shown", with "old" for a key it no longer has. */
const found = async (text: string, who = boris) => (await matches(text, who)).map((m) => `${m.id}:${m.shown}${m.current ? "" : ":old"}`);
const search = async (q: string, who = boris, extra = "") =>
  ok<{ results: SearchResult[] }>(await who.get(`/api/search?q=${encodeURIComponent(q)}${extra}`)).results;
/** The results found by their key, in order. */
const keyed = async (q: string, who = boris) => (await search(q, who)).flatMap((r) => (r.key ? [`${r.id}:${r.key}`] : []));

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  items = await newDatabase("Items");
  projects = await newDatabase("Projects");
  key = (await column("text", {}, projects, "Key")).id;
  ref = (await column("unique_id", { prefix: "TASK" }, items, "Ref")).id;
  project = (await column("relation", { databaseId: projects }, items, "Project", true)).id;
  web = (await add({ [key]: "WEB" }, "Website", projects)).id;
  mobile = (await add({ [key]: "APP" }, "App", projects)).id;
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("a typed key", () => {
  it("is a prefix, a hyphen and a number", () => {
    expect(parseItemKey(" web-12 ")).toEqual({ key: "WEB-12", prefix: "WEB", number: "12" });
    expect(parseItemKey("é_2-1")).toEqual({ key: "É_2-1", prefix: "É_2", number: "1" });
    for (const text of ["WEB", "12", "WEB-", "WEB-0", "WEB-012", "-12", "WEB 12", "WEB-12-3", "a page about WEB-12", `${"W".repeat(21)}-1`])
      expect(parseItemKey(text), text).toBeNull();
  });
});

describe("GET /api/items/by-key/:key", () => {
  it("finds an item of a column that counts by project, whatever the case, and says where it is", async () => {
    await switchOn();
    const row = await add({ [project]: [web] }, "Fix the header");
    await add({ [project]: [mobile] });
    const [match, ...others] = await matches("web-1");
    expect(others).toEqual([]);
    expect(match).toEqual({
      id: row.id,
      databaseId: items,
      databaseTitle: "Items",
      workspaceId: space,
      title: "Fix the header",
      icon: null,
      path: ["Items"],
      key: "WEB-1",
      shown: "WEB-1",
      current: true,
    });
    expect(await matches("WEB-1")).toEqual([match]);
    expect(await found("WEB-2")).toEqual([]);
    // What the column showed before it counted by project still finds it.
    expect(await found("TASK-1")).toEqual([]);
  });

  it("finds an item of a column with one prefix for all its rows", async () => {
    const [first, second] = [await add(), await add()];
    expect(await found("TASK-1")).toEqual([`${first.id}:TASK-1`]);
    expect(await found("task-2")).toEqual([`${second.id}:TASK-2`]);
    for (const text of ["TASK-3", "OTHER-1", "1", "TASK", "TASK-01"]) expect(await found(text), text).toEqual([]);
    expect(await found("1-1")).toEqual([]);
  });

  it("gives every item with the key, when two databases use it", async () => {
    await switchOn();
    const row = await add({ [project]: [web] }, "One");
    const bugs = await newDatabase("Bugs");
    await column("unique_id", { prefix: "Web" }, bugs, "No");
    const bug = await add({}, "Two", bugs);
    expect((await matches("web-1")).map((m) => [m.id, m.databaseTitle, m.key, m.shown])).toEqual([
      [bug.id, "Bugs", "WEB-1", "Web-1"],
      [row.id, "Items", "WEB-1", "WEB-1"],
    ]);
  });

  it("finds an item under both keys after a move, and has its old key again when moved back", async () => {
    await switchOn();
    const row = await add({ [project]: [web] });
    await move(row.id, mobile);
    expect(await found("WEB-1")).toEqual([`${row.id}:APP-1:old`]);
    expect(await found("APP-1")).toEqual([`${row.id}:APP-1`]);
    await move(row.id, web);
    expect(await found("WEB-1")).toEqual([`${row.id}:WEB-1`]);
    expect(await found("APP-1")).toEqual([`${row.id}:WEB-1:old`]);
  });

  it("keeps up with numbering switched on and off", async () => {
    const row = await add({ [project]: [web] });
    expect(await found("TASK-1")).toEqual([`${row.id}:TASK-1`]);
    await switchOn();
    expect(await found("WEB-1")).toEqual([`${row.id}:WEB-1`]);
    // What the column showed before stays as a former key.
    expect(await found("TASK-1")).toEqual([`${row.id}:WEB-1:old`]);
    ok(await numbering({ numberBy: null }));
    expect(await found("TASK-1")).toEqual([`${row.id}:TASK-1`]);
    // The key it had while numbering was on.
    expect(await found("WEB-1")).toEqual([`${row.id}:TASK-1:old`]);
  });

  it("finds nothing of an item in the trash, again once restored, and never once deleted for good", async () => {
    await switchOn();
    const row = await add({ [project]: [web] });
    await move(row.id, mobile);
    const never = (await byKey("WEB-9")).body;
    const gone = async () => {
      for (const text of ["WEB-1", "APP-1"]) expect([(await byKey(text)).statusCode, (await byKey(text)).body], text).toEqual([404, never]);
    };
    await trash(row.id);
    await gone();
    ok(await boris.post(`/api/pages/${row.id}/restore`));
    expect(await found("APP-1")).toEqual([`${row.id}:APP-1`]);
    await trash(row.id);
    ok(await boris.delete(`/api/pages/${row.id}/permanent`));
    await gone();
    // Its numbers stay taken.
    const next = await add({ [project]: [web] });
    expect(next.keys?.[ref]).toBe("WEB-2");
  });

  it("finds nothing of an item whose database is in the trash", async () => {
    await add();
    await trash(items);
    expect(await found("TASK-1")).toEqual([]);
  });

  it("refuses the signed out, and answers an iPad like the browser of the same person", async () => {
    await add();
    ok(await byKey("TASK-1", new Client(app)), 401);
    const headers = bearer((await signInDevice(new Client(app), boris)).access_token);
    const answer = await new Client(app).request("GET", "/api/items/by-key/TASK-1", undefined, headers);
    expect([answer.statusCode, answer.body]).toEqual([200, (await byKey("TASK-1")).body]);
  });

  it("keeps a token to its spaces", async () => {
    const row = await add();
    const other = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    const bearerOf = async (workspaceId: string) => {
      const { token } = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [workspaceId], readOnly: true, expiresInDays: null }));
      return (text: string) => new Client(app).request("GET", `/api/items/by-key/${text}`, undefined, { authorization: `Bearer ${token}` });
    };
    const here = await bearerOf(space);
    expect(ok(await here("TASK-1")).matches.map((m: KeyMatch) => m.id)).toEqual([row.id]);
    const elsewhere = await bearerOf(other);
    const [hidden, unknown] = [await elsewhere("TASK-1"), await elsewhere("TASK-9")];
    expect([hidden.statusCode, hidden.body]).toEqual([404, unknown.body]);

    // The row routes too, which turn a key into an id before the route runs.
    const rowOf = async (workspaceId: string, text: string) => {
      const { token } = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [workspaceId], readOnly: false, expiresInDays: null }));
      return new Client(app).request("PATCH", url(`/rows/${text}`), { title: "By a token" }, { authorization: `Bearer ${token}` });
    };
    const [outside, never] = [await rowOf(other, "TASK-1"), await rowOf(other, "TASK-9")];
    expect([outside.statusCode, outside.body]).toEqual([404, never.body]);
    expect(ok(await rowOf(space, "TASK-1")).row.id).toBe(row.id);
  });
});

describe.each([
  ["off", false],
  ["on", true],
] as const)("somebody with one item of the database (access to a part switched %s)", (_, on) => {
  let emma: Client;
  let shared: string;
  let other: string;
  const share = async (pageId: string) => ok(await boris.put(`/api/pages/${pageId}/shares`, { userId: await emma.id(), role: "viewer" }));

  beforeEach(async () => {
    await switchOn();
    shared = (await add({ [project]: [web] }, "Shared")).id;
    other = (await add({ [project]: [web] }, "Hidden")).id;
    await move(shared, mobile);
    emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
    await share(shared);
    usePartialDatabases(on);
  });

  it("finds it by the key it has, and gets for any other the answer of a key that never existed", async () => {
    expect(await matches("APP-1", emma)).toMatchObject([{ id: shared, shown: "APP-1", databaseTitle: null, path: [] }]);
    const never = await byKey("WEB-9", emma);
    expect(never.statusCode).toBe(404);
    // The key of an item they can't read, the old key of theirs, and what isn't a key.
    for (const text of ["WEB-2", "WEB-1", "nothing"]) {
      const answer = await byKey(text, emma);
      expect([answer.statusCode, answer.body], text).toEqual([404, never.body]);
    }
  });

  it("is told an old key only with the project it names", async () => {
    expect(await keyed("WEB-1", emma)).toEqual([]);
    expect(JSON.stringify(await search("WEB-1", emma))).not.toContain(shared);
    await share(web);
    expect(await found("WEB-1", emma)).toContain(`${shared}:APP-1:old`);
    expect(await keyed("WEB-1", emma)).toContain(`${shared}:APP-1`);
    // A project that is gone can't be read by anybody.
    app.db.$client.prepare("UPDATE item_keys SET project_id = NULL WHERE key = 'WEB-1'").run();
    expect(await found("WEB-1", emma)).not.toContain(`${shared}:APP-1:old`);
  });

  it("is told it with the whole database", async () => {
    await share(items);
    expect(await found("WEB-1", emma)).toEqual([`${shared}:APP-1:old`]);
    expect(await found("WEB-2", emma)).toEqual([`${other}:WEB-2`]);
  });

  it("does not get the key of a column that isn't sent to them", async () => {
    // The layout has the column for the other project only.
    const document = { format: 1, layouts: [], properties: { [ref]: { propertyId: project, isAnyOf: [web] } } };
    ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
    expect(await found("APP-1", emma)).toEqual([]);
    expect(await keyed("APP-1", emma)).toEqual([]);
    expect(await found("APP-1")).toEqual([`${shared}:APP-1`]);
  });

  it("searches and takes rows by key under the same rules", async () => {
    expect(await keyed("APP-1", emma)).toEqual([`${shared}:APP-1`]);
    expect(await keyed("WEB-2", emma)).toEqual([]);
    expect(await keyed("APP-", emma)).toEqual([]);
    const row = (text: string) => emma.get(url(`/rows/${text}`));
    expect(ok(await row("app-1")).row.id).toBe(shared);
    const never = await row("WEB-9");
    // With a part of the database, rows are offered to choose from only where access to a part is on.
    const chosen = async (q: string) => {
      const answer = await emma.get(url(`/rows/search?q=${q}`));
      return on ? ok(answer).rows.map((r: { id: string }) => r.id) : answer.statusCode;
    };
    expect(await chosen("APP-1")).toEqual(on ? [shared] : 404);
    for (const text of ["WEB-1", "WEB-2"]) expect(await chosen(text), text).toEqual(on ? [] : 404);
    await share(web);
    if (on) expect(await chosen("WEB-1")).toContain(shared);

    for (const text of ["WEB-2", "WEB-9"]) {
      const answer = await row(text);
      expect([answer.statusCode, answer.body], text).toEqual([never.statusCode, never.body]);
    }
  });
});

describe("among many others", () => {
  let emma: Client;
  beforeEach(async () => {
    emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
  });

  const raw = () => app.db.$client;
  const share = async (pageId: string) => ok(await boris.put(`/api/pages/${pageId}/shares`, { userId: await emma.id(), role: "viewer" }));

  /**
   * Copies of a tracker that exists, rows and keys too, written straight into the tables: hundreds of them take long through
   * the API.
   */
  function copies(databaseId: string, count: number) {
    type Stored = Record<string, unknown>;
    const all = (query: string, ...params: unknown[]) => raw().prepare(query).all(...params) as Stored[];
    const insert = (table: string, row: Stored) => {
      const columns = Object.keys(row);
      raw().prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...Object.values(row));
    };
    const [database] = all("SELECT * FROM pages WHERE id = ?", databaseId);
    const properties = all("SELECT * FROM database_properties WHERE database_id = ? AND type IN ('title', 'unique_id')", databaseId);
    const rows = all("SELECT * FROM pages WHERE parent_id = ? AND kind = 'row'", databaseId);
    const keys = all("SELECT k.* FROM item_keys k JOIN pages p ON p.id = k.page_id WHERE p.parent_id = ?", databaseId);
    raw().transaction(() => {
      for (let i = 0; i < count; i++) {
        const ids = new Map([databaseId, ...rows.map((r) => r.id as string), ...properties.map((p) => p.id as string)].map((id) => [id, randomUUID()]));
        insert("pages", { ...database, id: ids.get(databaseId) });
        for (const property of properties) insert("database_properties", { ...property, id: ids.get(property.id as string), database_id: ids.get(databaseId) });
        for (const row of rows) insert("pages", { ...row, id: ids.get(row.id as string), parent_id: ids.get(databaseId) });
        for (const k of keys) insert("item_keys", { ...k, property_id: ids.get(k.property_id as string), page_id: ids.get(k.page_id as string) });
      }
    })();
  }
  /** A tracker of somebody else's, in a space of its own, with WEB-1 to WEB-`rows`; `count` of it in all. */
  async function others(count: number, rows: number, prefix = "WEB") {
    const theirs = ok(await boris.post("/api/workspaces", { name: `Elsewhere ${prefix}` })).workspace.id as string;
    const tracker = await newDatabase("Theirs", theirs);
    await column("unique_id", { prefix }, tracker, "No");
    for (let i = 0; i < rows; i++) await add({}, "Theirs", tracker);
    copies(tracker, count - 1);
  }

  it("finds the one row somebody has, however many rows with such keys come before it", async () => {
    await switchOn();
    let last = "";
    for (let i = 0; i < 171; i++) last = (await add({ [project]: [web] })).id;
    await share(last);
    // Far more than 60 keys begin like it and come before it: WEB-10 to WEB-19, and WEB-100 to WEB-170.
    expect(await keyed("web-1", emma)).toEqual([`${last}:WEB-171`]);
    expect(await found("WEB-171", emma)).toEqual([`${last}:WEB-171`]);
  }, 60_000);

  it("gives the same answer and the same ten longer keys, whatever others have on the server", async () => {
    await switchOn();
    const mine: string[] = [];
    for (let i = 0; i < 19; i++) mine.push((await add({ [project]: [web] })).id);
    const answers = async () => [(await byKey("WEB-1")).body, (await boris.get("/api/search?q=WEB-1&kind=row")).body];
    const before = await answers();
    const wanted = [0, ...Array.from({ length: 10 }, (_, i) => i + 9)].map((i) => mine[i]);
    expect((await keyed("WEB-1")).map((r) => r.split(":")[0])).toEqual(wanted);
    // Another account's: Boris is taken out of the space they are in.
    await others(300, 19);
    raw().prepare("DELETE FROM workspace_members WHERE workspace_id IN (SELECT id FROM workspaces WHERE name = 'Elsewhere WEB')").run();
    expect(await answers()).toEqual(before);
  }, 60_000);

  /** Every statement a lookup runs, with how many rows it gave. */
  function statements<T>(work: () => T): { log: string[]; result: T } {
    const prototype = Object.getPrototypeOf(raw().prepare("SELECT 1")) as Record<string, (...args: unknown[]) => unknown>;
    const real = { all: prototype.all!, get: prototype.get!, run: prototype.run!, iterate: prototype.iterate! };
    const log: string[] = [];
    for (const [name, call] of Object.entries(real))
      prototype[name] = function (this: { source: string }, ...args: unknown[]) {
        const result = call.apply(this, args);
        const rows = Array.isArray(result) ? result.length : name === "get" && result !== undefined ? 1 : 0;
        log.push(`${rows} ${this.source.replace(/\s+/g, " ")}`);
        return result;
      };
    try {
      const result = work();
      return { log, result };
    } finally {
      Object.assign(prototype, real);
    }
  }

  it("does no work for a key of others that it wouldn't do for a key nobody has", async () => {
    await switchOn();
    const left = await add({ [project]: [web] });
    await move(left.id, mobile);
    const userId = await emma.id();
    const asked = (text: string) => statements(() => findByKey(app.db, userId, text, { longer: 10 }));

    // Somebody who can reach nothing: as many statements and rows, with hundreds of trackers that have the key or not.
    const nothing = asked("TASK-9");
    await others(300, 1, "TASK");
    for (const text of ["TASK-1", "WEB-1", "APP-1"]) expect(asked(text), text).toEqual(nothing);

    // Somebody with one row, in a space with many trackers that have the key: none of their keys or rows is read.
    const own = await add({ [project]: [mobile] });
    await share(own.id);
    await column("unique_id", { prefix: "BUG" }, items, "Bug");
    const shared = await newDatabase("Shared space tracker");
    await column("unique_id", { prefix: "HID" }, shared, "No");
    await add({}, "Hidden", shared);
    copies(shared, 100);
    const never = asked("HID-9");
    expect(asked("HID-1")).toEqual(never);

    // A former key of the row she has, of a project she can't read: as many statements as for a key nobody has.
    await move(own.id, web);
    const [former, unknown] = [asked("APP-2"), asked("APP-9")];
    expect([former.result, unknown.result]).toEqual([[], []]);
    expect(former.log.length).toBe(unknown.log.length);
  }, 60_000);

  it("stops looking for longer keys after 20 rows whose ID column somebody isn't sent", async () => {
    await switchOn();
    const other = (await column("relation", { databaseId: projects }, items, "Other")).id;
    // The layout has the ID column for rows of a project she can't read, and for a row she may change that is in it.
    const document = { format: 1, layouts: [], properties: { [ref]: { propertyId: other, isAnyOf: [mobile] } } };
    ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
    const userId = await emma.id();
    /** A row of hers with this key. Its ID column is sent to her only when she may change it. */
    const mine = async (number: number, sent = false) => {
      const values = { [project]: [web], [other]: sent ? [mobile] : [] };
      const { id } = ok(await boris.post(url("/rows"), { values, keys: { [ref]: `WEB-${number}` } })).row as DatabaseRow;
      ok(await boris.put(`/api/pages/${id}/shares`, { userId, role: sent ? "editor" : "viewer" }));
      return id;
    };
    for (let number = 100; number < 119; number++) await mine(number);
    const behind = await mine(190, true);
    expect(await keyed("WEB-1", emma)).toEqual([`${behind}:WEB-190`]);

    await mine(119);
    expect(await keyed("WEB-1", emma)).toEqual([]);
    expect(await keyed("WEB-190", emma)).toEqual([`${behind}:WEB-190`]);

    // However many more of them there are, no more is done.
    const lookup = () => statements(() => findByKey(app.db, userId, "WEB-1", { longer: 10 }));
    const before = lookup();
    for (let number = 120; number < 150; number++) await mine(number);
    expect(lookup().log.length).toBe(before.log.length);
  }, 60_000);

  it("finds a row by the key it was created with", async () => {
    await switchOn();
    const row = ok(await boris.post(url("/rows"), { values: { [project]: [web] }, keys: { [ref]: "WEB-7" } })).row as DatabaseRow;
    expect(await found("web-7")).toEqual([`${row.id}:WEB-7`]);
  });
});

describe("search", () => {
  it("shows somebody with one row no text of a column they aren't sent", async () => {
    await switchOn();
    const emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
    const note = (await column("text", {}, items, "Note")).id;
    const item = await add({ [project]: [web], [note]: "Lighthouse" }, "Header");
    ok(await boris.put(`/api/pages/${item.id}/shares`, { userId: await emma.id(), role: "viewer" }));
    // The layout has the ID column for the other project only.
    const document = { format: 1, layouts: [], properties: { [ref]: { propertyId: project, isAnyOf: [mobile] } } };
    ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
    for (const on of [false, true]) {
      usePartialDatabases(on);
      expect(ok<{ row: DatabaseRow }>(await emma.get(url(`/rows/${item.id}`))).row.keys).toBeUndefined();
      // Found by a word of the title or of a cell she is sent, or listed without words.
      for (const [q, extra] of [["Header", ""], ["Lighthouse", ""], ["", `&databaseId=${items}`]] as const) {
        const [result, ...rest] = await search(q, emma, extra);
        expect([result?.id, rest], q).toEqual([item.id, []]);
        expect(JSON.stringify(result), q).not.toMatch(/WEB-1|Ref/);
        if (q !== "Header") expect(result!.snippet, q).toContain("Lighthouse");
      }
      // Nor found by it.
      for (const q of ["Ref", "WEB-1"]) expect(await search(q, emma), q).toEqual([]);
      // Somebody with the whole database still finds it by the key, which is in the text of the search for nobody.
      expect((await search("WEB-1"))[0]).toMatchObject({ id: item.id, key: "WEB-1" });
      expect((await search("Lighthouse"))[0]!.snippet).toBe("Note: \u0001Lighthouse\u0002");
    }
  });

  it("puts the item with the key first, also before a page that has the words", async () => {
    await switchOn();
    const row = await add({ [project]: [web] }, "Header");
    await boris.createPage(space, "Notes about WEB-1");
    const results = await search("web-1");
    expect([results[0]!.id, results[0]!.key, results[0]!.title]).toEqual([row.id, "WEB-1", "Header"]);
    expect(results.filter((r) => r.id === row.id)).toHaveLength(1);
    expect(results.map((r) => r.title)).toContain("Notes about WEB-1");
    expect((await search("Header")).map((r) => r.key)).toEqual([undefined]);
  });

  it("finds the beginning of a key, at most ten more, by number", async () => {
    await switchOn();
    const rows: string[] = [];
    for (let i = 0; i < 22; i++) rows.push((await add({ [project]: [web] })).id);
    const numbers = async (q: string) => (await search(q)).flatMap((r) => (r.key ? [Number(r.key.split("-")[1])] : []));
    expect(await numbers("WEB-1")).toEqual([1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(await numbers("WEB-2")).toEqual([2, 20, 21, 22]);
    expect(await numbers("WEB-22")).toEqual([22]);
  });

  it("finds keys as they are given, moved, renamed by the numbering, trashed, restored and deleted", async () => {
    const row = await add({ [project]: [web] });
    expect(await keyed("TASK-1")).toEqual([`${row.id}:TASK-1`]);
    await switchOn();
    expect(await keyed("WEB-1")).toEqual([`${row.id}:WEB-1`]);
    expect(await keyed("TASK-1")).toEqual([`${row.id}:WEB-1`]);
    await move(row.id, mobile);
    // The old key still finds it, under the key it has now.
    expect(await keyed("WEB-1")).toEqual([`${row.id}:APP-1`]);
    expect(await keyed("APP-1")).toEqual([`${row.id}:APP-1`]);
    ok(await numbering({ numberBy: null }));
    expect(await keyed("APP-1")).toEqual([`${row.id}:TASK-1`]);
    expect(await keyed("TASK-1")).toEqual([`${row.id}:TASK-1`]);
    await switchOn();
    await trash(row.id);
    expect(await keyed("APP-1")).toEqual([]);
    ok(await boris.post(`/api/pages/${row.id}/restore`));
    expect(await keyed("APP-1")).toEqual([`${row.id}:APP-1`]);
    await trash(row.id);
    ok(await boris.delete(`/api/pages/${row.id}/permanent`));
    for (const text of ["TASK-1", "WEB-1", "APP-1"]) expect(await keyed(text), text).toEqual([]);
  });

  it("keeps to its filters, and to the items where only items are asked for", async () => {
    const row = await add({}, "Row");
    expect(await keyed("TASK-1")).toEqual([`${row.id}:TASK-1`]);
    for (const extra of ["&titleOnly=true", "&kind=row", `&databaseId=${items}`, "&rowTitles=true"])
      expect((await search("TASK-1", boris, extra)).map((r) => r.id), extra).toEqual([row.id]);
    for (const extra of ["&kind=page", "&kind=file", `&databaseId=${projects}`])
      expect((await search("TASK-1", boris, extra)).map((r) => r.id), extra).toEqual([]);
  });

  it("shows nothing to somebody outside the space", async () => {
    await add({}, "Row");
    const emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
    expect(await search("TASK-1", emma)).toEqual([]);
  });
});

describe("the rows to choose from", () => {
  it("are found by a former key too, typed in full", async () => {
    await switchOn();
    const rows = [await add({ [project]: [web] }, "First"), await add({ [project]: [web] }, "Second")];
    await move(rows[1]!.id, mobile);
    const chosen = async (q: string, database = items) =>
      ok<{ rows: { id: string; key?: string }[] }>(await boris.get(url(`/rows/search?q=${q}`, database))).rows.map((r) => `${r.id}:${r.key}`);
    expect(await chosen("web-2")).toEqual([`${rows[1]!.id}:APP-1`]);
    expect(await chosen("WEB-9")).toEqual([]);
    expect(await chosen("web-2", projects)).toEqual([]);
  });
});

describe("a row route", () => {
  it("takes a key for the row, also an old one", async () => {
    await switchOn();
    const row = await add({ [project]: [web] }, "Header");
    await move(row.id, mobile);
    expect(ok(await boris.get(url("/rows/app-1"))).row.id).toBe(row.id);
    expect(ok(await boris.get(url("/rows/WEB-1"))).row.id).toBe(row.id);
    expect(ok(await boris.patch(url("/rows/APP-1"), { title: "Renamed" })).row).toMatchObject({ id: row.id, title: "Renamed" });
    const copy = ok(await boris.post(url("/rows/APP-1/duplicate"), {})).row as DatabaseRow;
    expect(copy.id).not.toBe(row.id);
    const unknown = await boris.get(url(`/rows/${randomUUID()}`));
    for (const [text, database] of [
      ["APP-9", items],
      ["APP-1", projects],
    ] as const) {
      const answer = await boris.get(url(`/rows/${text}`, database));
      expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);
    }
  });
});

describe("an assistant", () => {
  const assistant = async (workspaceIds = [space]) => {
    const { token } = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds, readOnly: false, expiresInDays: null }));
    return async (name: string, input: object) => {
      const answer = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
      });
      const body = answer.body.startsWith("{") ? answer.body : /^data: (.*)$/m.exec(answer.body)![1]!;
      const { result } = JSON.parse(body) as { result: { content: { text: string }[]; isError?: boolean } };
      return { error: !!result.isError, text: result.content.map((c) => c.text).join("\n") };
    };
  };

  it("reads and writes an item by its key", async () => {
    await switchOn();
    const row = await add({ [project]: [web] }, "Header");
    const ask = await assistant();
    const titled = ok(await boris.get(url())).database.properties.find((p: { type: string }) => p.type === "title").name as string;
    const read = await ask("read_page", { pageId: "web-1" });
    expect(read).toMatchObject({ error: false });
    expect(read.text).toContain("Header");
    expect(await ask("update_database_row", { databaseId: items, rowId: "WEB-1", values: { [titled]: "Footer" } })).toEqual({ error: false, text: expect.any(String) });
    expect(ok(await boris.get(url(`/rows/${row.id}`))).row.title).toBe("Footer");
    const unknown = await ask("read_page", { pageId: "WEB-9" });
    expect(unknown.error).toBe(true);
    // Of a token for another space, like one that doesn't exist.
    const other = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    const outside = await assistant([other]);
    expect(await outside("read_page", { pageId: "WEB-1" })).toEqual(await outside("read_page", { pageId: "WEB-9" }));
  });

  it("is asked which database, without a word on the items, when a key names two", async () => {
    await add({}, "Secret one");
    const bugs = await newDatabase("Bugs");
    await column("unique_id", { prefix: "TASK" }, bugs, "No");
    const bug = await add({}, "Secret two", bugs);
    const ask = await assistant();
    const refused = await ask("read_page", { pageId: "TASK-1" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("databaseId");
    expect(refused.text).not.toMatch(/Secret|Bugs|Items/);
    expect(refused.text).not.toContain(bug.id);
    expect((await ask("read_page", { pageId: "TASK-1", databaseId: bugs })).text).toContain("Secret two");
    // A token that reads one of the two only: that one, and nothing of the other.
    const hidden = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    ok(await boris.post(`/api/pages/${items}/move`, { workspaceId: hidden, parentId: null, position: 0 }));
    expect((await ask("read_page", { pageId: "TASK-1" })).text).toContain("Secret two");
  });
});
