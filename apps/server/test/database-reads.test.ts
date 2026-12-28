import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { registerFormulaFunction, type CellValue, type DatabaseData, type DatabaseRow, type FormulaResult } from "@nibloft/shared";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachments, databaseProperties, pages, publicLinks, users } from "../src/db/schema.js";
import { evaluateExpressions, loadDatabase, wholeOrNothing } from "../src/databases.js";
import { uploadsDir } from "../src/files.js";
import { getPageMeta } from "../src/pages.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { TURN_LIMITS, Turns } from "../src/formula-turns.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** Reads of databases that compute formulas, through the routes. The queue itself: formula-turns.test.ts. */

let app: FastifyInstance;
let owner: Client;
let space: string;
const limits = { ...TURN_LIMITS };

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  space = await owner.personalWorkspace();
});
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(TURN_LIMITS, limits);
  await app.close();
});

/** Every read gives way after each cell, as if all took long. */
const giveWayOften = () => Object.assign(TURN_LIMITS, { firstRun: 0, freshRun: 0, run: 0, longestRun: 0, pause: 1, lookAfter: 0 });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function made(client: Client, url: string, body: unknown) {
  const res = await client.post(url, body);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
}

class Table {
  constructor(
    readonly id: string,
    public data: DatabaseData,
  ) {}
  static async make(title = "Table") {
    const { database } = await made(owner, "/api/databases", { workspaceId: space, title });
    return new Table(database.id, database);
  }
  async column(name: string, type: string, config: object = {}) {
    await made(owner, `/api/databases/${this.id}/properties`, { name, type, config });
    this.data = (await owner.get(`/api/databases/${this.id}`)).json().database;
    return this.col(name);
  }
  col(name: string) {
    return this.data.properties.find((p) => p.name === name)!.id;
  }
  rows(prefix: string, length: number, props: (i: number) => Record<string, unknown> = () => ({})) {
    const now = new Date();
    const ids = Array.from({ length }, (_, i) => `${prefix}-${i}`);
    app.db.transaction((tx) =>
      ids.forEach((id, i) =>
        tx.insert(pages).values({ id, workspaceId: space, parentId: this.id, kind: "row", title: id, props: props(i), position: i, createdAt: now, updatedAt: now }).run(),
      ),
    );
    return ids;
  }
  async view(config: object, name = "Filtered") {
    const { view } = await made(owner, `/api/databases/${this.id}/views`, { name, type: "table" });
    const res = await owner.patch(`/api/databases/${this.id}/views/${view.id}`, { config });
    expect(res.statusCode, res.body).toBe(200);
    return view.id as string;
  }
  async publish(views: string[]) {
    const res = await owner.put(`/api/pages/${this.id}/public-link`, { includeSubpages: true, views: { [this.id]: views } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().link.token as string;
  }
}
const published = async (token: string, id: string) => {
  const res = await new Client(app).get(`/api/public/${token}/databases/${id}`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return (res.json().database as DatabaseData).rows.map((row) => row.id);
};
const setExpression = (id: string, expression: string) =>
  app.db.update(databaseProperties).set({ config: { expression } }).where(eq(databaseProperties.id, id)).run();
/** More than a cell may compute. */
const ENDLESS = 'split(repeat("x,", 9000)).map(repeat("x", 90000)).join("")';
/** Two million characters. */
const LONG = 'let("long", repeat("y", 100000), split(repeat("x,", 19)).map(long).join(""))';

describe("rows that a filter lets through", () => {
  /** Twenty rows, ten of them internal, and the views of a link that leaves these out. */
  async function internal(kind = 'if(prop("Internal"), "internal", "public")') {
    const table = await Table.make();
    await table.column("Internal", "checkbox");
    await table.column("Kind", "formula", { expression: kind });
    const ids = table.rows("row", 20, (i) => ({ [table.col("Internal")]: i % 2 === 1 }));
    const filters = [{ propertyId: table.col("Kind"), operator: "not_contains", value: "internal" }];
    return { table, ids, filters, open: ids.filter((_, i) => i % 2 === 0), view: await table.view({ filters }) };
  }

  it("are published by the values of the formulas the filter reads, whatever other formulas give", async () => {
    const { table, open, view, filters } = await internal();
    const token = await table.publish([view]);
    expect(await published(token, table.id)).toEqual(open);
    // Another column with far too much text: the table is shown without its formulas, and still only these rows.
    await table.column("Long", "formula", { expression: LONG });
    for (let i = 0; i < 2; i++) expect(await published(token, table.id)).toEqual(open);

    const all = await owner.get(`/api/databases/${table.id}`);
    expect((all.json().database as DatabaseData).rows).toHaveLength(20);
    // What answers with the rows of a filter says that it can't. Other queries and exports have a message in the cells.
    for (const res of [
      await owner.post(`/api/databases/${table.id}/query`, { filters }),
      await owner.post(`/api/databases/${table.id}/query`, { viewId: view }),
      await owner.post(`/api/databases/${table.id}/query`, { sorts: [{ propertyId: "Kind", direction: "asc" }] }),
      await owner.get(`/api/databases/${table.id}/export?viewId=${view}`),
      await owner.get(`/api/databases/${table.id}/export?format=json&viewId=${view}`),
    ]) {
      expect(res.statusCode, res.body.slice(0, 200)).toBe(422);
      expect(res.json()).toMatchObject({ error: "formulas_too_long" });
    }
    const other = await owner.post(`/api/databases/${table.id}/query`, { filters: [{ propertyId: "Internal", operator: "checked" }] });
    expect(other.statusCode).toBe(200);
    expect(other.json().total).toBe(10);
    expect((await owner.get(`/api/databases/${table.id}/export`)).statusCode).toBe(200);

    // On a device, as for a view that is too large to say.
    const device = bearer((await signInDevice(new Client(app), owner)).access_token);
    const membership = await new Client(app).request("GET", `/api/mobile/v1/database/membership?databaseId=${table.id}&views=${view}`, undefined, device);
    expect(membership.json().views).toMatchObject([{ id: view, state: "too_large" }]);
  }, 60_000);

  /** The rows of a filter as the author gets them from a query, an export and on a device, and as a visitor does. */
  async function shown(table: Table, view: string, config: object) {
    const res = await owner.patch(`/api/databases/${table.id}/views/${view}`, { config: { filters: [], simpleFilters: [], sorts: [], ...config } });
    expect(res.statusCode, res.body).toBe(200);
    const query = await owner.post(`/api/databases/${table.id}/query`, { viewId: view });
    const file = await owner.get(`/api/databases/${table.id}/export?format=json&viewId=${view}`);
    device ??= bearer((await signInDevice(new Client(app), owner)).access_token);
    const membership = await new Client(app).request("GET", `/api/mobile/v1/database/membership?databaseId=${table.id}&views=${view}`, undefined, device);
    token ??= await table.publish([view]);
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    const visitor = (await new Client(app).get(`/api/public/${token}/databases/${table.id}`)).json().database as DatabaseData;
    return { visitor: visitor.views.find(({ id }) => id === view)!.rowIds!, query: ids(query.json().rows), file: ids(file.json().rows), device: membership.json().views[0].rows as string[] };
  }
  let device: Record<string, string> | undefined;
  let token: string | undefined;
  beforeEach(() => {
    device = token = undefined;
  });

  it("are the same for the author and for visitors when formulas are in error for want of a date or a total", async () => {
    const table = await Table.make();
    const due = await table.column("Due", "date");
    const done = await table.column("Done", "number");
    const total = await table.column("Total", "number");
    const open = await table.column("Public", "checkbox");
    const state = await table.column("State", "formula", { expression: 'if(prop("Due") < now(), "Overdue", "On time")' });
    const left = await table.column("Days left", "formula", { expression: 'dateBetween(prop("Due"), now(), "days")' });
    const share = await table.column("Share", "formula", { expression: 'round(prop("Done") / prop("Total") * 100)' });
    // Three rows without a date and a total, four overdue, three on time.
    table.rows("row", 10, (i) => ({
      ...(i >= 3 && { [due]: { start: i < 7 ? "2020-01-15" : "2099-01-15" }, [total]: 4 }),
      [done]: 1,
      [open]: true,
    }));
    const view = await table.view({});
    // How many rows 0.4.0 showed to both.
    const cases: [object, number][] = [
      [{ filters: [{ propertyId: state, operator: "is_not", value: "Overdue" }] }, 6],
      [{ simpleFilters: [{ propertyId: state, operator: "is_not", value: "Overdue" }] }, 6],
      [{ filters: [{ propertyId: left, operator: "is_empty" }] }, 3],
      [{ filterMode: "or", filters: [{ propertyId: open, operator: "checked" }, { propertyId: state, operator: "is", value: "Overdue" }] }, 10],
      [{ filters: [{ propertyId: share, operator: "neq", value: 25 }] }, 3],
      [{ filters: [{ propertyId: share, operator: "is_empty" }] }, 3],
      [{ sorts: [{ propertyId: share, direction: "asc" }] }, 10],
    ];
    const { rows } = (await owner.get(`/api/databases/${table.id}`)).json().database as DatabaseData;
    expect(rows.slice(0, 3).map((row) => (row.values[state] as FormulaResult).kind)).toEqual(["error", "error", "error"]);
    for (const [config, length] of cases) {
      const lists = await shown(table, view, config);
      expect(lists.visitor, JSON.stringify(config)).toHaveLength(length);
      expect(lists).toEqual({ visitor: lists.visitor, query: lists.visitor, file: lists.visitor, device: lists.visitor });
    }
    setExpression(state, "nothing(");
    // What a formula that can't be read would leave out can't be told: a public link shows no row.
    const unread = await shown(table, view, cases[0]![0]);
    expect(unread.visitor).toEqual([]);
    expect([unread.query, unread.file, unread.device].map((ids) => ids.length)).toEqual([10, 10, 10]);
  }, 60_000);

  it("don't include those a limit kept from being decided, unless another condition lets them through", async () => {
    const { table, ids, open, view } = await internal();
    const kind = table.col("Kind");
    const isOpen = { propertyId: table.col("Internal"), operator: "unchecked" };
    const isInternal = { propertyId: table.col("Internal"), operator: "checked" };
    const other = { propertyId: kind, operator: "is_not", value: "other" };
    const cases: [object, string[]][] = [
      [{ filters: [other] }, open],
      [{ simpleFilters: [other] }, open],
      [{ filters: [{ propertyId: kind, operator: "is_empty" }] }, []],
      [{ filterMode: "or", filters: [other, isOpen] }, open],
      [{ filterMode: "or", filters: [other, isInternal] }, ids],
      // A filter without a value isn't one, and an order leaves nothing out.
      [{ filters: [{ ...other, value: null }] }, ids],
    ];
    // Too much to compute, a text that is too long, and a pattern that is too long.
    for (const beyond of [ENDLESS, 'repeat("x", 90000) + repeat("x", 90000)', 'if(test("a", repeat("a", 201)), "a", "b")']) {
      setExpression(kind, `if(prop("Internal"), ${beyond}, "public")`);
      for (const [config, expected] of cases) {
        const lists = await shown(table, view, config);
        expect(lists, JSON.stringify([beyond, config])).toEqual({ visitor: expected, query: expected, file: expected, device: expected });
      }
    }
    expect((await shown(table, view, { sorts: [{ propertyId: kind, direction: "asc" }] })).visitor).toHaveLength(20);
  }, 60_000);

  it("are not decided by what other formulas, rollups and linked pages make of a limit", async () => {
    const tasks = await Table.make("Tasks");
    await tasks.column("Big", "checkbox");
    await tasks.column("Risk", "formula", { expression: `if(prop("Big"), ${ENDLESS}.length(), 1)` });
    tasks.rows("task", 4, (i) => ({ [tasks.col("Big")]: i === 3 }));
    const table = await Table.make("Projects");
    const link = await table.column("Tasks", "relation", { databaseId: tasks.id });
    await table.column("Total", "rollup", { relationPropertyId: link, targetPropertyId: tasks.col("Risk"), rollupFunction: "sum" });
    await table.column("Risks", "rollup", { relationPropertyId: link, targetPropertyId: tasks.col("Risk"), rollupFunction: "show_original" });
    const formulas = {
      "a rollup": 'if(prop("Total") > 5, "high", "low")',
      "a rollup as a text": 'if(empty(prop("Total")), "none", "some")',
      "a list of a rollup": 'if(prop("Risks").length() > 5, "high", "low")',
      "linked pages": 'if(prop("Tasks").map(current.prop("Risk")).sum() > 5, "high", "low")',
      "another formula": 'if(prop("a rollup") == "high", "high", "low")',
      "a comparison": 'if(prop("linked pages") != "high" || true, "low", "high")',
    };
    for (const [name, expression] of Object.entries(formulas)) await table.column(name, "formula", { expression });
    table.rows("project", 3, (i) => ({ [link]: i === 2 ? ["task-2", "task-3"] : [`task-${i}`] }));
    const view = await table.view({});
    const expected = ["project-0", "project-1"];
    for (const filter of [
      { propertyId: table.col("Total"), operator: "lt", value: 5 },
      { propertyId: table.col("Risks"), operator: "not_contains", value: "7" },
      ...Object.keys(formulas).map((name) => ({ propertyId: table.col(name), operator: "is_not", value: "high" })),
    ])
      expect(await shown(table, view, { filters: [filter] }), JSON.stringify(filter)).toEqual({ visitor: expected, query: expected, file: expected, device: expected });
    // An ordinary error is passed over as ever.
    setExpression(tasks.col("Risk"), 'if(prop("Big"), 1 / 0, 1)');
    const lists = await shown(table, view, { filters: [{ propertyId: table.col("Total"), operator: "lt", value: 5 }] });
    expect(lists.visitor).toEqual(["project-0", "project-1", "project-2"]);
    expect(lists.query).toEqual(lists.visitor);
  }, 60_000);
});

/** Runs `change` once, after the next read was let in and before it is run: as when it waits for its turn. */
function whileWaiting(change: () => Promise<unknown>) {
  const ask = Turns.prototype.ask;
  let next: typeof change | undefined = change;
  vi.spyOn(Turns.prototype, "ask").mockImplementation(async function (this: Turns, asked) {
    if (next) {
      const change = next;
      next = undefined;
      asked.access();
      await change();
    }
    return ask.call(this, asked) as never;
  });
  return () => expect(next, "the read went through the queue").toBeUndefined();
}

describe("access that ends while a read waits", () => {
  let table: Table;
  let alice: Client;
  let aliceId: string;
  beforeEach(async () => {
    table = await Table.make();
    await table.column("Double", "formula", { expression: "1 + 1" });
    table.rows("row", 3);
    alice = await inviteUser(app, owner, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    aliceId = await alice.id();
    expect((await owner.put(`/api/pages/${table.id}/shares`, { userId: aliceId, role: "editor" })).statusCode).toBe(200);
  });

  const ends: Record<string, [status: number, change: () => Promise<unknown>]> = {
    "the session ended": [401, () => new Clone(alice).post("/api/auth/logout")],
    "the account was disabled": [401, async () => app.db.update(users).set({ disabled: true }).where(eq(users.id, aliceId)).run()],
    "the page is no longer shared": [404, () => owner.delete(`/api/pages/${table.id}/shares/${aliceId}`)],
    "the database is in the trash": [404, () => owner.delete(`/api/pages/${table.id}`)],
  };
  /** Signs out without this test's client forgetting its cookie. */
  class Clone extends Client {
    constructor(of: Client) {
      super(app);
      this.cookie = of.cookie;
    }
  }
  const reads: Record<string, (client: Client, headers?: Record<string, string>) => ReturnType<Client["request"]>> = {
    "the table": (c, h) => c.request("GET", `/api/databases/${table.id}`, undefined, h),
    "a query": (c, h) => c.request("POST", `/api/databases/${table.id}/query`, {}, h),
    "a row": (c, h) => c.request("GET", `/api/databases/${table.id}/rows/row-1`, undefined, h),
    "an export": (c, h) => c.request("GET", `/api/databases/${table.id}/export`, undefined, h),
    "an export with pages": (c, h) => c.request("GET", `/api/pages/${table.id}/export`, undefined, h),
    "a changed row": (c, h) => c.request("PATCH", `/api/databases/${table.id}/rows/row-1`, { title: "Changed" }, h),
    "a new row": (c, h) => c.request("POST", `/api/databases/${table.id}/rows`, { title: "New" }, h),
    "a copied row": (c, h) => c.request("POST", `/api/databases/${table.id}/rows/row-1/duplicate`, {}, h),
  };
  for (const [what, read] of Object.entries(reads)) {
    it(`is noticed by ${what}`, async () => {
      for (const [why, [status, change]] of Object.entries(ends)) {
        const waited = whileWaiting(change);
        const res = await read(alice);
        waited();
        vi.restoreAllMocks();
        expect(res.statusCode, `${what}, ${why}: ${res.body.slice(0, 200)}`).toBe(status);
        // As it was.
        app.db.update(users).set({ disabled: false }).where(eq(users.id, aliceId)).run();
        app.db.update(pages).set({ deletedAt: null }).where(eq(pages.id, table.id)).run();
        await owner.put(`/api/pages/${table.id}/shares`, { userId: aliceId, role: "editor" });
        await alice.post("/api/auth/login", { email: "alice@example.com", password: "alice-password" });
        expect((await read(alice)).statusCode).toBeLessThan(300);
      }
    }, 30_000);
  }

  it("is noticed for a linked view whose page is no longer shared", async () => {
    const page = await owner.createPage(space, "Host");
    await owner.put(`/api/pages/${page}/shares`, { userId: aliceId, role: "viewer" });
    const url = `/api/databases/${table.id}?page=${page}&block=block-1`;
    expect((await alice.get(url)).statusCode).toBe(200);
    whileWaiting(() => owner.delete(`/api/pages/${page}/shares/${aliceId}`));
    expect((await alice.get(url)).statusCode).toBe(404);
  });

  it("is noticed for a token and a device", async () => {
    const { token } = await made(alice, "/api/tokens", { name: "Script", workspaceIds: [space, await alice.personalWorkspace()], readOnly: false, expiresInDays: null }).catch(async () =>
      made(alice, "/api/tokens", { name: "Script", workspaceIds: [await alice.personalWorkspace()], readOnly: false, expiresInDays: null }),
    );
    const { database } = await made(alice, "/api/databases", { workspaceId: await alice.personalWorkspace(), title: "Hers" });
    const anon = new Client(app);
    const headers = { authorization: `Bearer ${token}` };
    const url = `/api/databases/${database.id}`;
    expect((await anon.request("GET", url, undefined, headers)).statusCode).toBe(200);
    const id = (await alice.get("/api/tokens")).json().tokens[0].id as string;
    whileWaiting(() => alice.delete(`/api/tokens/${id}`));
    expect((await anon.request("GET", url, undefined, headers)).statusCode).toBe(401);
    vi.restoreAllMocks();

    for (const path of [`/api/mobile/v1/database/projection?databaseId=${database.id}`, `/api/mobile/v1/database/membership?databaseId=${database.id}&views=any`]) {
      const device = bearer((await signInDevice(anon, alice)).access_token);
      expect((await anon.request("GET", path, undefined, device)).statusCode, path).toBe(200);
      const waited = whileWaiting(async () => app.db.update(deviceSessions).set({ revokedAt: Date.now() }).run());
      const res = await anon.request("GET", path, undefined, device);
      waited();
      vi.restoreAllMocks();
      expect(res.statusCode, `${path}: ${res.body}`).toBe(401);
      expect(res.json().error).toBe("session_revoked");
    }
  });

  it("is noticed on a public link, for everything it shows", async () => {
    const token = await table.publish([table.data.views[0]!.id]);
    const anon = new Client(app);
    const prefix = `/api/public/${token}`;
    const saved = app.db.select().from(publicLinks).get()!;
    for (const path of ["", `/pages/${table.id}`, "/pages/row-1", `/databases/${table.id}`]) {
      const changes: [number, Partial<typeof publicLinks.$inferInsert>][] = [
        [410, { expiresAt: new Date(Date.now() - 1_000) }],
        [401, { passwordHash: "another" }],
      ];
      for (const [status, change] of changes) {
        const waited = whileWaiting(async () => app.db.update(publicLinks).set(change).run());
        expect((await anon.get(prefix + path)).statusCode, path).toBe(status);
        waited();
        vi.restoreAllMocks();
        app.db.update(publicLinks).set({ expiresAt: null, passwordHash: null }).run();
      }
      whileWaiting(async () => app.db.delete(publicLinks).run());
      expect((await anon.get(prefix + path)).statusCode, path).toBe(404);
      vi.restoreAllMocks();
      app.db.insert(publicLinks).values(saved).run();
      expect((await anon.get(prefix + path)).statusCode, path).toBe(200);
    }
  });
});

describe("a read that is started over", () => {
  const values = (rows: DatabaseRow[], id: string) => rows.map((row) => (row.values[id] as FormulaResult | null)?.value as CellValue);

  it("takes no result of a plugin's function from before it changed", async () => {
    const version = (n: number) => registerFormulaFunction("versioned", { min: 0, max: 0, help: "", run: () => n });
    let remove = version(1);
    try {
      const table = await Table.make();
      const id = await table.column("Version", "formula", { expression: "versioned()" });
      table.rows("row", 60);
      giveWayOften();
      const reading = owner.get(`/api/databases/${table.id}`);
      await wait(40);
      remove();
      remove = version(2);
      expect(values((await reading).json().database.rows, id)).toEqual(Array(60).fill(2));

      // Nor one that the space doesn't allow any more.
      const again = owner.get(`/api/databases/${table.id}`);
      await wait(40);
      expect((await owner.put("/api/admin/policy", { features: { plugins: false } })).statusCode).toBeLessThan(500);
      const after = values((await again).json().database.rows, id);
      expect(new Set(after).size).toBe(1);
    } finally {
      remove();
    }
  });

  it("gets further while titles of linked pages change, and shows the new ones", async () => {
    const people = await Table.make("People");
    people.rows("person", 40);
    const tasks = await Table.make("Tasks");
    const who = await tasks.column("Who", "relation", { databaseId: people.id });
    tasks.rows("task", 40, (i) => ({ [who]: [`person-${i}`] }));
    const table = await Table.make("Projects");
    const link = await table.column("Tasks", "relation", { databaseId: tasks.id });
    const direct = await table.column("People", "relation", { databaseId: people.id });
    const names = await table.column("Names", "formula", { expression: 'prop("Tasks").map(current.prop("Who").join(", ")).join(", ")' });
    table.rows("project", 40, (i) => ({ [link]: [`task-${i}`], [direct]: [`person-${i}`] }));
    giveWayOften();
    TURN_LIMITS.runs = 400;
    let done = false;
    const reading = owner.get(`/api/databases/${table.id}`).finally(() => (done = true));
    let changes = 0;
    while (!done) {
      app.db.update(pages).set({ title: `Renamed ${++changes}` }).where(eq(pages.id, `person-${changes % 40}`)).run();
      await wait(20);
    }
    expect(changes).toBeGreaterThan(2);
    const { rows, related } = (await reading).json().database as DatabaseData;
    expect(values(rows, names)).toEqual(Array.from({ length: 40 }, (_, i) => related[`person-${i}`]!.title));
  }, 30_000);

  it("finishes on a public link, where the maker of the link and the visitor see other linked pages", async () => {
    const tasks = await Table.make("Tasks");
    tasks.rows("task", 30);
    const table = await Table.make();
    const link = await table.column("Tasks", "relation", { databaseId: tasks.id });
    const count = await table.column("Count", "formula", { expression: 'prop("Tasks").length() + 0 * now().year()' });
    table.rows("row", 30, (i) => ({ [link]: [`task-${i}`] }));
    const view = await table.view({ filters: [{ propertyId: count, operator: "gt", value: 0 }] });
    const token = await table.publish([view]);
    giveWayOften();
    TURN_LIMITS.runs = 200;
    // The minute of now() changes from one run to the next.
    const real = Date.now;
    let runs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + ++runs * 60_000);
    expect(await published(token, table.id)).toHaveLength(30);
  }, 30_000);

  it("ends when columns change all the time: the table without its formulas, and a refusal of what needs them", async () => {
    const table = await Table.make();
    const id = await table.column("Sum", "formula", { expression: "1 + 1" });
    table.rows("row", 60);
    giveWayOften();
    TURN_LIMITS.lost = 3;
    const changing = setInterval(() => setExpression(id, `1 + ${Math.random()}`), 2);
    try {
      const res = await owner.get(`/api/databases/${table.id}`);
      expect(res.statusCode).toBe(200);
      const cells = (res.json().database as DatabaseData).rows.map((row) => row.values[id] as FormulaResult);
      expect(cells).toHaveLength(60);
      for (const cell of cells) expect(cell).toMatchObject({ kind: "error", value: expect.stringMatching(/trop de temps/) });
      // Not an answer to keep: the next one may have them.
      expect(res.headers.etag).toBeUndefined();
      const query = await owner.post(`/api/databases/${table.id}/query`, {});
      expect(query.statusCode).toBe(503);
      expect(query.json().error).toBe("try_again");
      expect(query.headers["retry-after"]).toBe("60");
    } finally {
      clearInterval(changing);
    }
    Object.assign(TURN_LIMITS, limits);
    expect((await owner.get(`/api/databases/${table.id}`)).headers.etag).toBeTruthy();
  }, 30_000);
});

it("a formula computed outside a read of the queue is an error in tests", async () => {
  const table = await Table.make();
  await table.column("Sum", "formula", { expression: "1 + 1" });
  table.rows("row", 1);
  const load = () => loadDatabase(app.db, getPageMeta(app.db, table.id)!, "full", wholeOrNothing(() => true));
  expect(load).toThrow("app.reads");
  expect(evaluateExpressions(app.db, ['prop("Sum") + 1'], { databaseId: table.id, id: "row-0" }, wholeOrNothing(() => true))).toEqual(new Map([['prop("Sum") + 1', { kind: "number", value: 3 }]]));
  expect(load).toThrow("app.reads");
});

describe("many visitors of a public link", () => {
  it("get all pictures of a gallery, however many, for the work of one read", async () => {
    TURN_LIMITS.waiting = 3;
    TURN_LIMITS.sharing = 3;
    const table = await Table.make("Pictures");
    const secret = await table.column("Secret", "checkbox");
    const shown = await table.column("Shown", "formula", { expression: 'if(prop("Secret"), "no", "yes")' });
    const ids = table.rows("picture", 40, (i) => ({ [secret]: i === 0 }));
    const files = new Map(ids.map((id) => [id, randomUUID()]));
    fs.mkdirSync(uploadsDir(app.config.dataDir), { recursive: true });
    for (const [pageId, id] of files) {
      app.db.insert(attachments).values({ id, pageId, filename: "a.png", mimeType: "image/png", size: 3 }).run();
      fs.writeFileSync(path.join(uploadsDir(app.config.dataDir), id), "abc");
    }
    const token = await table.publish([await table.view({ filters: [{ propertyId: shown, operator: "is", value: "yes" }] })]);
    const asked = vi.spyOn(Turns.prototype, "ask");
    const all = (from = ids) => Promise.all(from.flatMap((id) => Array.from({ length: 5 }, () => new Client(app).get(`/api/public/${token}/attachments/${files.get(id)}`))));
    const statuses = async () => {
      const answers = await all();
      return [answers.slice(0, 5), answers.slice(5)].map((part) => [...new Set(part.map((res) => res.statusCode))]);
    };
    // The picture of a row the view leaves out isn't given out.
    expect(await statuses()).toEqual([[404], [200]]);
    // Computed together, and not again while nothing changes.
    asked.mockClear();
    expect(await statuses()).toEqual([[404], [200]]);
    expect(asked).not.toHaveBeenCalled();

    // Somebody else's long reads, and changes of the table between: still all of them, by what is shown now.
    giveWayOften();
    app.db.update(pages).set({ props: { [secret]: true } }).where(eq(pages.id, "picture-1")).run();
    expect((await all(["picture-1", "picture-2"])).map((res) => res.statusCode)).toEqual([...Array(5).fill(404), ...Array(5).fill(200)]);
    expect(asked.mock.calls.every(([{ always }]) => always)).toBe(true);

    // The link ends while they wait for what is shown.
    asked.mockRestore();
    app.db.update(pages).set({ title: "Changed" }).where(eq(pages.id, "picture-3")).run();
    const waited = whileWaiting(async () => app.db.delete(publicLinks).run());
    expect((await new Client(app).get(`/api/public/${token}/attachments/${files.get("picture-2")}`)).statusCode).toBe(404);
    waited();
  }, 30_000);

  it("get one computation, and the server stops at once", async () => {
    const table = await Table.make();
    await table.column("Sum", "formula", { expression: "1 + 1" });
    table.rows("row", 200);
    const token = await table.publish([table.data.views[0]!.id]);
    giveWayOften();
    let runs = 0;
    const listed = vi.spyOn(app.db.$client, "prepare");
    const read = () => new Client(app).get(`/api/public/${token}/databases/${table.id}`);
    const alone = await read();
    runs = listed.mock.calls.length;
    listed.mockClear();
    const answers = await Promise.all(Array.from({ length: 50 }, read));
    for (const res of answers) expect(res.body).toBe(alone.body);
    // Not fifty times the work: what is added is whether each of them may see it.
    expect(listed.mock.calls.length).toBeLessThan(runs * 5);

    table.rows("more", 2_000);
    const waiting = [read(), owner.get(`/api/databases/${table.id}`)];
    await wait(30);
    const before = performance.now();
    await app.close();
    for (const res of await Promise.all(waiting)) expect(res.statusCode).toBe(503);
    expect(performance.now() - before).toBeLessThan(2_000);
  }, 30_000);
});
