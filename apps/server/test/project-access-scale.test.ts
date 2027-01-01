import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { canReadAs, collectPeople, enrichRows, listProperties, listRowPages, toRow } from "../src/databases.js";
import { pagePermissions, users } from "../src/db/schema.js";
import { createCatalogReconciler } from "../src/mobile/changes/reconcile.js";
import { catalogRelevance } from "../src/mobile/changes/relevance.js";
import { narrowedTo } from "../src/narrowing.js";
import { databaseAccess, getPageRole, pageRolesForReaders, requirePageRole } from "../src/permissions.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { makeTracker, type Tracker } from "./tracker.js";

/** Every request asks for the rights of a page, so this must stay fast on a large tracker shared by project. */
const ITEMS = 20_000;
let app: FastifyInstance;
let tracker: Tracker;
let reader: string;
/** Somebody with one project, of about 400 items. */
let few: string;
/** Pages of each kind of answer. */
let cases: Record<"readable" | "hidden" | "missing" | "trashed", string>;

beforeAll(async () => {
  usePartialDatabases();
  app = await makeApp();
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  tracker = await makeTracker(owner, { items: 200, projects: 51 });
  const sql = app.db.$client;
  const { items, projects } = tracker;
  // The items a hundred times over, each with its links.
  const columns = (sql.prepare("SELECT name FROM pragma_table_info('pages') WHERE name <> 'id'").pluck().all() as string[]).join(", ");
  const copy = sql.prepare(`INSERT INTO pages (id, ${columns}) SELECT id || ?, ${columns} FROM pages WHERE id IN (SELECT value FROM json_each(?))`);
  sql.transaction(() => {
    for (let i = 1; i < ITEMS / items.rows.length; i++) copy.run(`-${i}`, JSON.stringify(items.rows));
  })();
  const single = await owner.put(`/api/databases/${items.id}/properties/${items.columns.Project}/meaning`, { single: true });
  expect(single.statusCode, single.body).toBe(200);
  app.db.transaction((tx) => setAccessColumn(tx, ownerId, items.id, items.columns.Project!));
  const pointers = sql.prepare("SELECT row_id, scope_row_id AS project FROM row_scopes").all() as { row_id: string; project: string }[];
  expect(pointers).toHaveLength(ITEMS);
  const [hidden, ...shared] = projects.rows;
  reader = app.db.transaction((tx) => insertUser(tx, { name: "Reader", email: "reader@example.test", role: "member", locale: "en", passwordHash: "x" })).id;
  app.db
    .insert(pagePermissions)
    .values(shared.map((pageId) => ({ pageId, userId: reader, role: "commenter" as const })))
    .run();
  const itemsOf = (id: string) => pointers.filter(({ project }) => project === id).length;
  const [nearest] = shared.map((id) => ({ id, distance: Math.abs(itemsOf(id) - 400) })).sort((a, b) => a.distance - b.distance);
  few = app.db.transaction((tx) => insertUser(tx, { name: "Few", email: "few@example.test", role: "member", locale: "en", passwordHash: "x" })).id;
  app.db.insert(pagePermissions).values({ pageId: nearest!.id, userId: few, role: "editor" }).run();
  const [readable, trashed] = pointers.filter(({ project }) => project !== hidden).map(({ row_id }) => row_id);
  sql.prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(trashed);
  cases = { readable: readable!, hidden: pointers.find(({ project }) => project === hidden)!.row_id, missing: randomUUID(), trashed: trashed! };
}, 180_000);
afterAll(() => app.close());

it("takes under half a millisecond", () => {
  for (const [name, id] of Object.entries(cases)) {
    let fastest = Infinity;
    // The fastest of many short runs: what it takes when nothing else keeps the computer busy. One that is fast enough will do.
    for (let run = 0; run < 200 && fastest >= 0.5; run++) {
      const start = performance.now();
      for (let i = 0; i < 20; i++) getPageRole(app.db, reader, id);
      fastest = Math.min(fastest, (performance.now() - start) / 20);
    }
    expect(fastest, name).toBeLessThan(0.5);
  }
}, 60_000);

it("asks the same of the database for a page that is missing, hidden, in the trash or readable, and never reads all rows", () => {
  const all = vi.spyOn(Object.getPrototypeOf(app.db.$client.prepare("SELECT 1")), "all");
  const asked = (ask: () => unknown) => {
    all.mockClear();
    ask();
    return all.mock.contexts.map((statement) => (statement as { source: string }).source).filter((source) => source.includes("effective_page_"));
  };
  let statement = "";
  try {
    const answers = Object.entries(cases).map(([name, id]) => {
      let role: unknown;
      const first = asked(() => (role = getPageRole(app.db, reader, id)));
      const second = asked(() => {
        try {
          requirePageRole(app.db, reader, id, "viewer");
        } catch (error) {
          expect(error).toMatchObject({ statusCode: 404, message: expect.any(String) });
        }
      });
      expect(second, name).toEqual(first);
      expect(first, name).toHaveLength(1);
      statement ||= first[0]!;
      expect(first[0], name).toBe(statement);
      return role;
    });
    expect(answers).toEqual(["commenter", null, null, null]);
  } finally {
    all.mockRestore();
  }
  const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(reader, JSON.stringify([cases.readable])) as { detail: string }[];
  // What it does go through is what it was given or has just found, not a table.
  expect(plan.map(({ detail }) => detail).filter((step) => /^SCAN (?!json_each|CONSTANT ROW|above$|effective_page_access$)/.test(step))).toEqual([]);
});

/** Every statement that runs meanwhile, once, with values it was given. */
async function statementsOf(work: () => unknown) {
  const statement = Object.getPrototypeOf(app.db.$client.prepare("SELECT 1"));
  const spies = (["all", "get", "iterate", "run"] as const).map((name) => vi.spyOn(statement, name));
  try {
    await work();
    return new Map(spies.flatMap(({ mock }) => mock.contexts.map((context, i) => [(context as { source: string }).source, mock.calls[i]!] as const)));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** What a list of the rows somebody may read is made of (C28.3 gives it a route): the rows, what they link to, and the columns. */
function partOf(userId: string, databaseId = tracker.items.id) {
  const canRead = canReadAs(app.db, userId);
  const access = databaseAccess(app.db, userId, databaseId);
  if (access?.kind !== "part") throw new Error("not a part");
  const all = listProperties(app.db, databaseId);
  const rows = listRowPages(app.db, databaseId, { ids: access.rows.keys() }).map((row) => toRow(row, all));
  const part = rows.map(({ id, values }) => ({ values: { ...values }, role: access.roleOf(id)! }));
  const { properties } = narrowedTo(app.db, userId, databaseId, part, { canRead, properties: all });
  const { related, rollupTargets } = enrichRows(app.db, all, rows, canRead);
  return { properties, rows, related, people: collectPeople(app.db, properties, rows, rollupTargets) };
}

it("gives 400 readable items of 20,000 in under 100 ms, all of them and no other", () => {
  const { rows, related } = partOf(few);
  expect(rows.length).toBeGreaterThan(300);
  const project = tracker.items.columns.Project!;
  expect(new Set(rows.map(({ values }) => JSON.stringify(values[project]))).size).toBe(1);
  const allowed = new Set([...rows.map(({ id }) => id), ...(rows[0]!.values[project] as string[])]);
  expect(Object.keys(related).filter((id) => !allowed.has(id))).toEqual([]);
  let fastest = Infinity;
  for (let run = 0; run < 60 && fastest >= 100; run++) {
    const start = performance.now();
    JSON.stringify(partOf(few));
    fastest = Math.min(fastest, performance.now() - start);
  }
  expect(fastest).toBeLessThan(100);
}, 60_000);

it("asks as much for many rows as for few, and goes through no table for them", async () => {
  const count = async (work: () => unknown) => [...(await statementsOf(work))];
  // One project of the reader's, and all but one.
  const [one, most] = [await count(() => partOf(few)), await count(() => partOf(reader))];
  expect(most.length).toBe(one.length);
  for (const [sql, values] of one) {
    const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[];
    // `pages` by the rows named, never all rows of the tracker.
    const wide = /^SCAN (pages|p|s|pp|pg|gm|row_scopes|page_permissions|page_group_permissions)\b|USING (COVERING )?INDEX \w*parent/;
    expect(
      plan.map(({ detail }) => detail).filter((step) => wide.test(step)),
      sql,
    ).toEqual([]);
  }
});

it("looks up the shares of a page or a person, and never goes through those of everybody", async () => {
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, reader).token}`;
  const got: string[] = [];
  app.liveEvents.connect(reader, { write: (chunk: string) => got.push(chunk) > 0, end() {}, destroy() {} } as unknown as ServerResponse);
  app.liveEvents.flush();
  const places: Record<string, () => unknown> = {
    "live updates": () => {
      // Of the page tree, of a page and of a row.
      app.db.$client.prepare("UPDATE pages SET title = title || '.' WHERE kind <> 'row'").run();
      app.db.$client.prepare("UPDATE pages SET title = title || '.', locked = 1 - locked WHERE id = ?").run(cases.readable);
      app.liveEvents.flush();
    },
    roles: () => [getPageRole(app.db, reader, cases.readable), pageRolesForReaders(app.db, [reader], [cases.readable])(reader, cases.readable)],
    "a page": () => browser.get(`/api/pages/${cases.readable}`),
    search: () => browser.get("/api/search?q=review"),
  };
  for (const [name, work] of Object.entries(places)) {
    const ran = [...(await statementsOf(work))].filter(([sql]) => /page_permissions|page_group_permissions|effective_page_|row_scopes/.test(sql));
    expect(ran.length, name).toBeGreaterThan(0);
    for (const [sql, values] of ran) {
      const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[];
      // The tables by the names the views give them, and a view worked out as a whole to look up one page in it.
      const whole =
        /^SCAN (pp|pg|gm|page_permissions|page_group_permissions|row_scopes|\w+ USING .*row_scopes_\w+)\b|^SEARCH effective_page_\w+ USING AUTOMATIC/;
      expect(
        plan.map(({ detail }) => detail).filter((step) => whole.test(step)),
        `${name}: ${sql}`,
      ).toEqual([]);
    }
  }
  expect(got.some((chunk) => chunk.includes('"page"'))).toBe(true);
});

/** The last one, as it adds pages. What the iPad of somebody with 50 projects asks for: items without a page below them cost nothing. */
it("lists the pages of 50 projects for an iPad in under 150 ms, and looks at few of the 20,000 items", async () => {
  const sql = app.db.$client;
  const user = app.db.select().from(users).where(eq(users.id, reader)).get()! as Parameters<ReturnType<typeof createCatalogReconciler>>[0];
  let looked = 0;
  const register = sql.function.bind(sql) as (name: string, run: (id: string) => unknown) => typeof sql;
  const spy = vi
    .spyOn(sql, "function")
    .mockImplementation(((name: string, run: (id: string) => unknown) =>
      register(name, name === "mobile_changes_candidate_step" ? (id) => (looked++, run(id)) : run)) as never);
  const reconcile = createCatalogReconciler(app.db);
  spy.mockRestore();
  // As today's app asks for it.
  const list = () => {
    looked = 0;
    const answer = reconcile(user, undefined, 2, "{}", true, true);
    if (typeof answer === "string") throw new Error(answer);
    return answer.frames!.length;
  };
  const fastestOf = (work: () => unknown) => {
    let fastest = Infinity;
    for (let run = 0; run < 60 && fastest >= 150; run++) {
      const start = performance.now();
      work();
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  // The sidebar's own entry, their projects and their part of the tracker, and the space each account has.
  const alone = list();
  // The projects, and the one item that was opened above, which is also among their recent pages.
  expect([alone, looked]).toEqual([55, 51]);
  expect(fastestOf(list)).toBeLessThan(150);

  const below = sql.prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, title) SELECT 'below-' || id, workspace_id, id, 'Below' FROM pages WHERE parent_id = ? AND kind = 'row' AND rowid % 10 = 0",
  );
  below.run(tracker.items.id);
  const readable = sql
    .prepare(
      "SELECT count(*) FROM row_scopes s JOIN page_permissions g ON g.page_id = s.scope_row_id AND g.user_id = ? WHERE EXISTS (SELECT 1 FROM pages WHERE parent_id = s.row_id AND deleted_at IS NULL)",
    )
    .pluck()
    .get(reader) as number;
  expect(readable).toBeGreaterThan(1500);
  expect(list()).toBe(alone + readable - (sql.prepare("SELECT count(*) FROM pages WHERE id = ?").pluck().get(`below-${cases.trashed}`) as number));
  // The item and the page below it: far from the 160,000 at which a device is refused.
  expect(looked - 2 * readable).toBeOneOf([50, 51]);
  expect(fastestOf(list)).toBeLessThan(150);

  // What an iPad costs that asks after a change which is none of its business.
  const relevant = catalogRelevance(app.db);
  const clock = () => String(sql.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get());
  const since = clock();
  sql.prepare("UPDATE pages SET title = 'Cycles' WHERE id = ?").run(tracker.sprints.id);
  const asked = () => relevant({ kind: "mobile", user, sessionId: "", clientId: "" } as Parameters<typeof relevant>[0], since, clock(), 2);
  expect(asked()).toBe(false);
  expect(fastestOf(asked)).toBeLessThan(150);

  for (const work of [list, asked]) {
    for (const [source, values] of await statementsOf(work)) {
      if (!/effective_page_|row_scopes/.test(source)) continue;
      const plan = sql.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...values) as { detail: string }[];
      // Never the rights of everybody, nor all rows that are in a project.
      const whole = /^SCAN (pp|pg|gm|s|page_permissions|page_group_permissions|row_scopes)\b/;
      expect(
        plan.map(({ detail }) => detail).filter((step) => whole.test(step)),
        source,
      ).toEqual([]);
    }
  }
}, 120_000);
