import { randomUUID } from "node:crypto";
import {
  applyView,
  MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS,
  MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS,
  mobileDatabaseMembershipSchema,
  mobileViewMembershipBasis,
  registerFormulaFunction,
  type DatabaseData,
  type MobileDatabaseMembership,
  type ViewConfig,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { pages } from "../src/db/schema.js";
import { MAX_DATABASES, MAX_PROPERTIES, MAX_RELATION_VALUES, MAX_ROWS as MAX_RELATED_ROWS } from "../src/mobile/database/limits.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { refreshCellsText } from "../src/search-index.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Saved-view membership (archive issue 246): the rows and order a saved view shows an account, for the views a device
 * cannot evaluate itself. The answer is the browser's view of the same account, never a row it cannot open.
 */

const ROUTE = "/api/mobile/v1/database/membership";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let unregister: () => void;
let team: string;
let tasks: string;
let projects: string;
let clients: string;
let secrets: string;
const prop: Record<string, string> = {};
const row: Record<string, string> = {};
const view: Record<string, string> = {};
const people: Record<"member" | "guest" | "outsider", Client> = {} as never;
const ids: Record<"admin" | "member" | "guest" | "outsider", string> = {} as never;

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
const device = async (client: Client) => bearer((await signInDevice(anon, client)).access_token);
const read = (headers: Record<string, string>, query: Record<string, string>, etag?: string) =>
  anon.request("GET", `${ROUTE}?${new URLSearchParams(query)}`, undefined, { ...headers, ...(etag && { "if-none-match": etag }) });
const membership = (response: LightMyRequestResponse): MobileDatabaseMembership => mobileDatabaseMembershipSchema.parse(ok(response));
const listed = (answer: MobileDatabaseMembership, id: string) => {
  const entry = answer.views.find((item) => item.id === id)!;
  return entry.state === "listed" ? entry.rows : entry.state;
};

/** The browser's rows of a view, as the web app computes them from its database read. */
async function browserView(client: Client, databaseId: string, viewId: string, query = "") {
  const data = ok(await client.get(`/api/databases/${databaseId}${query}`)).database as DatabaseData;
  const saved = data.views.find((item) => item.id === viewId)!;
  return applyView({ ...data, me: await client.id() }, saved.config).map(({ id }) => id);
}

/** Inserts rows straight into a database, as a bulk import would; returns their ids. */
function bulk(databaseId: string, count: number, values: (i: number) => Record<string, unknown>) {
  const date = Date.now();
  const insert = app.db.$client.prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, kind, title, props, position, created_at, updated_at) VALUES (?, ?, ?, 'row', ?, ?, ?, ?, ?)",
  );
  const made: string[] = [];
  app.db.$client.transaction(() => {
    for (let i = 0; i < count; i++) {
      const id = randomUUID();
      made.push(id);
      insert.run(id, team, databaseId, `Bulk ${i}`, JSON.stringify(values(i)), 1_000 + i, date, date);
    }
  })();
  return made;
}
function setCell(rowId: string, propertyId: string, value: unknown) {
  app.db.$client.prepare("UPDATE pages SET props = json_set(coalesce(props, '{}'), '$.' || ?, json(?)) WHERE id = ?").run(propertyId, JSON.stringify(value), rowId);
}
/** The number of rows SQLite handed back while `run` ran: the work a request did, independent of the machine's speed. */
async function rowsRead<T>(run: () => Promise<T>) {
  const statement = Object.getPrototypeOf(app.db.$client.prepare("SELECT 1")) as { all: (...args: unknown[]) => unknown[] };
  const all = statement.all;
  let rows = 0;
  statement.all = function (this: unknown, ...args: unknown[]) {
    const result = all.apply(this, args);
    rows += result.length;
    return result;
  };
  try {
    return { result: await run(), rows };
  } finally {
    statement.all = all;
  }
}

async function database(workspaceId: string, title: string) {
  return ok(await admin.post("/api/databases", { workspaceId, title })).database.id as string;
}
async function property(databaseId: string, name: string, type: string, config: object = {}) {
  return ok(await admin.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
}
async function addRow(databaseId: string, title: string, values: Record<string, unknown> = {}) {
  return ok(await admin.post(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
}
async function saveView(databaseId: string, name: string, config: ViewConfig, type = "table", owner?: { pageId: string; blockId: string }) {
  const created = ok(await admin.post(`/api/databases/${databaseId}/views`, { name, type, ...(owner && { owner }) }));
  const id = (created.view ?? created).id as string;
  ok(await admin.patch(`/api/databases/${databaseId}/views/${id}`, { config }));
  return id;
}

beforeEach(async () => {
  unregister = registerFormulaFunction("membershipTriple", {
    min: 1,
    max: 1,
    help: "",
    run: ([value]) => (typeof value === "number" ? value * 3 : null),
  });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  ids.admin = await admin.id();
  for (const [key, name] of [
    ["member", "Mia Member"],
    ["guest", "Gil Guest"],
    ["outsider", "Ola Outsider"],
  ] as const) {
    people[key] = await inviteUser(app, admin, { name, email: `${key}@example.test`, password: "membership-passphrase" });
    ids[key] = await people[key].id();
  }
  team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const hidden = ok(await admin.post("/api/workspaces", { name: "Hidden" })).workspace.id;
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: ids.member, role: "viewer" }));

  clients = await database(team, "Clients");
  secrets = await database(hidden, "Secrets");
  projects = await database(team, "Projects");
  tasks = await database(team, "Tasks");
  prop.secretPrice = await property(secrets, "Price", "number");
  prop.deep = await property(projects, "Client", "relation", { databaseId: clients });
  prop.amount = await property(tasks, "Amount", "number");
  prop.owner = await property(tasks, "Owner", "person");
  prop.plugin = await property(tasks, "Tripled", "formula", { expression: 'membershipTriple(prop("Amount"))' });
  prop.project = await property(tasks, "Project", "relation", { databaseId: projects });
  prop.nested = await property(tasks, "Clients reached", "formula", { expression: 'length(prop("Project").prop("Client").flat())' });
  prop.secret = await property(tasks, "Secret", "relation", { databaseId: secrets });
  prop.secretSum = await property(tasks, "Secret total", "rollup", { relationPropertyId: prop.secret, targetPropertyId: prop.secretPrice, rollupFunction: "sum" });

  const acme = await addRow(clients, "Acme");
  const globex = await addRow(clients, "Globex");
  const big = await addRow(projects, "Big project", { [prop.deep]: [acme, globex] });
  const small = await addRow(projects, "Small project", { [prop.deep]: [acme] });
  const vault = await addRow(secrets, "Vault", { [prop.secretPrice]: 7 });
  row.a = await addRow(tasks, "Alpha", { [prop.amount]: 1, [prop.owner]: [ids.member], [prop.project]: [small] });
  row.b = await addRow(tasks, "Bravo", { [prop.amount]: 5, [prop.owner]: [ids.admin], [prop.project]: [big], [prop.secret]: [vault] });
  row.c = await addRow(tasks, "Charlie", { [prop.amount]: 9, [prop.project]: [big] });
  row.trashed = await addRow(tasks, "Trashed", { [prop.amount]: 50 });
  ok(await admin.delete(`/api/pages/${row.trashed}`));
  const template = ok(await admin.post(`/api/databases/${tasks}/templates`, { title: "Template" }));
  row.template = (template.template ?? template).id;
  ok(await admin.patch(`/api/databases/${tasks}/rows/${row.template}`, { values: { [prop.amount]: 40 } }));

  view.plugin = await saveView(tasks, "Tripled over 6", {
    filters: [{ propertyId: prop.plugin, operator: "gt", value: 6 }],
    sorts: [{ propertyId: prop.plugin, direction: "desc" }],
  });
  view.nested = await saveView(tasks, "Reaching two clients", {
    filters: [{ propertyId: prop.nested, operator: "gte", value: 2 }],
  });
  view.nestedSort = await saveView(tasks, "By clients reached", { sorts: [{ propertyId: prop.nested, direction: "asc" }, { propertyId: prop.amount, direction: "desc" }] }, "list");
  view.mine = await saveView(tasks, "Mine", { filters: [{ propertyId: prop.owner, operator: "contains", value: "me" }] }, "board");
  view.secret = await saveView(tasks, "With a secret", { filters: [{ propertyId: prop.secretSum, operator: "gt", value: 0 }] });
  view.plain = await saveView(tasks, "Over two", { filters: [{ propertyId: prop.amount, operator: "gt", value: 2 }] });
});

afterEach(async () => {
  unregister();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

describe("saved-view membership is the browser's view for the same account", () => {
  it("lists a view filtered and sorted on a plugin formula, without row templates or trashed rows", async () => {
    const answer = membership(await read(await device(admin), { databaseId: tasks, views: view.plugin }));
    expect(listed(answer, view.plugin)).toEqual([row.c, row.b]);
    expect(listed(answer, view.plugin)).toEqual(await browserView(admin, tasks, view.plugin));
    expect(JSON.stringify(answer)).not.toContain(row.trashed);
    expect(JSON.stringify(answer)).not.toContain(row.template);
    const saved = ok(await admin.get(`/api/databases/${tasks}`)).database.views.find((item: { id: string }) => item.id === view.plugin);
    expect(answer.views[0]).toMatchObject({ state: "listed", basis: mobileViewMembershipBasis(saved.config) });
  });

  it("lists views whose filter or sort reads a related row's relation, which a device does not carry", async () => {
    const answer = membership(await read(await device(admin), { databaseId: tasks, views: `${view.nested},${view.nestedSort}` }));
    expect(listed(answer, view.nested)).toEqual([row.b, row.c]);
    expect(listed(answer, view.nestedSort)).toEqual([row.a, row.c, row.b]);
    expect(listed(answer, view.nested)).toEqual(await browserView(admin, tasks, view.nested));
    expect(listed(answer, view.nestedSort)).toEqual(await browserView(admin, tasks, view.nestedSort));
  });

  it("evaluates for the asking account: 'me', and a related database only some accounts can read", async () => {
    const owner = membership(await read(await device(admin), { databaseId: tasks, views: `${view.mine},${view.secret}` }));
    const member = membership(await read(await device(people.member), { databaseId: tasks, views: `${view.mine},${view.secret}` }));
    expect(listed(owner, view.mine)).toEqual([row.b]);
    expect(listed(member, view.mine)).toEqual([row.a]);
    // The member cannot read Secrets: the rollup is empty for them, as in their browser, and no secret row is named.
    // The member cannot read Secrets: the rollup is empty for them, as in their browser (where the filter then has no
    // number to compare and keeps every row), and no secret row is named.
    expect(listed(owner, view.secret)).toEqual([row.b]);
    expect(listed(member, view.secret)).toEqual(await browserView(people.member, tasks, view.secret));
    expect(listed(member, view.secret)).not.toEqual(listed(owner, view.secret));
    expect(JSON.stringify(member)).not.toContain(prop.secretPrice);
    expect(listed(member, view.mine)).toEqual(await browserView(people.member, tasks, view.mine));
    expect(owner.views.find((item) => item.id === view.secret)!.revision).not.toBe(member.views.find((item) => item.id === view.secret)!.revision);
  });

  it("answers for a guest with a share on the database, and refuses a guest with only one shared row", async () => {
    const { users } = await import("../src/db/schema.js");
    app.db.update(users).set({ role: "guest" }).where(eq(users.id, ids.guest)).run();
    ok(await admin.put(`/api/pages/${row.a}/shares`, { userId: ids.guest, role: "viewer" }));
    const headers = await device(people.guest);
    expect((await read(headers, { databaseId: tasks, views: view.plugin })).statusCode).toBe(404);
    ok(await admin.put(`/api/pages/${tasks}/shares`, { userId: ids.guest, role: "viewer" }));
    expect(listed(membership(await read(headers, { databaseId: tasks, views: view.plugin })), view.plugin)).toEqual(
      await browserView(people.guest, tasks, view.plugin),
    );
  });

  it("names unknown views, answers a placement's own views and the source view a placement inherits", async () => {
    const host = await admin.createPage(team, "Host");
    const placed = await saveView(tasks, "Placed", { filters: [{ propertyId: prop.plugin, operator: "lt", value: 20 }] }, "table", { pageId: host, blockId: "block-1" });
    const headers = await device(admin);
    const source = membership(await read(headers, { databaseId: tasks, views: `${view.plugin},${placed},missing-view` }));
    expect(source.views.map(({ id, state }) => [id, state])).toEqual([
      [view.plugin, "listed"],
      [placed, "unknown"],
      ["missing-view", "unknown"],
    ]);
    const placement = membership(await read(headers, { databaseId: tasks, pageId: host, blockId: "block-1", views: `${placed},${view.plugin}` }));
    expect(placement.views.map(({ id, state }) => [id, state])).toEqual([
      [placed, "listed"],
      [view.plugin, "unknown"],
    ]);
    expect(listed(placement, placed)).toEqual([row.a, row.b]);
    expect(listed(placement, placed)).toEqual(await browserView(admin, tasks, placed, `?page=${host}&block=block-1`));
    // A placement that never saved views shows the first source view.
    const first = ok(await admin.get(`/api/databases/${tasks}`)).database.views[0].id as string;
    const inherited = membership(await read(headers, { databaseId: tasks, pageId: host, blockId: "block-2", views: first }));
    expect(inherited.views[0]).toMatchObject({ id: first, state: "listed" });
    // Reading a placement needs the host page too.
    const elsewhere = await people.outsider.createPage(await people.outsider.personalWorkspace(), "Theirs");
    expect((await read(headers, { databaseId: tasks, pageId: elsewhere, blockId: "block-1", views: first })).statusCode).toBe(404);
  });
});

describe("bounds and revisions", () => {
  it("refuses more views than the bound and malformed requests", async () => {
    const headers = await device(admin);
    const many = Array.from({ length: MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS + 1 }, (_, i) => `view-${i}`).join(",");
    expect((await read(headers, { databaseId: tasks, views: many })).statusCode).toBe(400);
    const most = Array.from({ length: MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS }, (_, i) => `view-${i}`).join(",");
    expect(membership(await read(headers, { databaseId: tasks, views: most })).views).toHaveLength(MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS);
    expect((await read(headers, { databaseId: tasks, views: `${view.plugin},${view.plugin}` })).statusCode).toBe(400);
    expect((await read(headers, { databaseId: tasks, views: "" })).statusCode).toBe(400);
    expect((await read(headers, { databaseId: tasks, pageId: "host", views: view.plugin })).statusCode).toBe(400);
    expect((await read(headers, { databaseId: tasks, rowId: row.a, views: view.plugin })).statusCode).toBe(400);
  });

  it("answers too_large, without ids or a count, for a view over the row bound", async () => {
    const date = new Date();
    const insert = app.db.$client.prepare(
      "INSERT INTO pages (id, workspace_id, parent_id, kind, title, props, position, created_at, updated_at) VALUES (?, ?, ?, 'row', ?, ?, ?, ?, ?)",
    );
    app.db.$client.transaction(() => {
      for (let i = 0; i < MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS; i++) {
        insert.run(randomUUID(), team, tasks, `Bulk ${i}`, JSON.stringify({ [prop.amount]: i }), 100 + i, +date, +date);
      }
    })();
    const answer = membership(await read(await device(admin), { databaseId: tasks, views: `${view.plugin},missing` }));
    expect(answer.views[0]).toEqual({ id: view.plugin, revision: expect.any(String), state: "too_large", basis: expect.any(String) });
    expect(answer.views[1]).toMatchObject({ state: "unknown" });
  });

  it("lists a database the device can hold in full, and answers too_large for one it cannot, however few rows pass", async () => {
    // 5,000 live rows in all, every one passing the filter: the device holds the database, the list is complete.
    bulk(tasks, MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS - 3, (i) => ({ [prop.amount]: 10 + i }));
    const headers = await device(admin);
    const full = membership(await read(headers, { databaseId: tasks, views: view.plugin }));
    expect(listed(full, view.plugin)).toHaveLength(MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS - 1);
    expect(listed(full, view.plugin)).toEqual(await browserView(admin, tasks, view.plugin));
    // 6,000 live rows of which only 10 pass: the projection refuses the database, so the device has none of its rows,
    // and the list is too_large too, never a partial list presented as complete.
    app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.' || ?, 0) WHERE parent_id = ? AND title LIKE 'Bulk %'").run(prop.amount, tasks);
    bulk(tasks, 1_000, (i) => ({ [prop.amount]: i < 10 ? 100 : 0 }));
    expect((await anon.request("GET", `/api/mobile/v1/database/projection?databaseId=${tasks}`, undefined, headers)).statusCode).not.toBe(200);
    const over = membership(await read(headers, { databaseId: tasks, views: view.plugin }));
    expect(over.views[0]).toEqual({ id: view.plugin, revision: expect.any(String), state: "too_large", basis: expect.any(String) });
  });

  it("reads only the related rows the relations name, so a large related database costs nothing", async () => {
    const big = await database(team, "Big");
    const n = await property(big, "N", "number");
    await property(big, "Double", "formula", { expression: 'prop("N") * 2' });
    bulk(big, 20_000, (i) => ({ [n]: i }));
    const linked = await addRow(big, "Linked", { [n]: 3 });
    const link = await property(tasks, "Big link", "relation", { databaseId: big });
    ok(await admin.patch(`/api/databases/${tasks}/rows/${row.a}`, { values: { [link]: [linked] } }));
    const headers = await device(admin);
    const query = { databaseId: tasks, views: `${view.plugin},${view.secret}` };
    // The search index reads new rows in the background, which would be counted too.
    refreshCellsText(app.db, 30_000);
    const first = await rowsRead(() => read(headers, query));
    expect(listed(membership(first.result), view.plugin)).toEqual(await browserView(admin, tasks, view.plugin));
    expect(first.rows).toBeLessThan(500);
    const again = await rowsRead(() => read(headers, query, first.result.headers.etag as string));
    expect(again.result.statusCode).toBe(304);
    expect(again.rows).toBeLessThan(500);
  }, 60_000);

  it("answers too_large past the bounds on related rows and relation values", async () => {
    const headers = await device(admin);
    const state = async () => membership(await read(headers, { databaseId: tasks, views: view.plugin })).views[0]!.state;
    expect(await state()).toBe("listed");

    // More related rows than MAX_ROWS named by the relations.
    const wide = await database(team, "Wide");
    const ids = bulk(wide, MAX_RELATED_ROWS + 1, () => ({}));
    const wideLink = await property(tasks, "Wide link", "relation", { databaseId: wide });
    setCell(row.a, wideLink, ids);
    expect(await state()).toBe("too_large");
    setCell(row.a, wideLink, ids.slice(0, MAX_RELATED_ROWS - 10));
    expect(await state()).toBe("listed");

    // More relation values than MAX_RELATION_VALUES, even naming rows that do not exist.
    setCell(row.b, wideLink, Array.from({ length: MAX_RELATION_VALUES + 1 }, () => randomUUID()));
    expect(await state()).toBe("too_large");
    setCell(row.b, wideLink, []);
    expect(await state()).toBe("listed");
  }, 60_000);

  it("answers too_large past the bound on related databases", async () => {
    const headers = await device(admin);
    const state = async () => membership(await read(headers, { databaseId: tasks, views: view.plugin })).views[0]!.state;
    const targets: string[] = [];
    // Tasks relates to Projects and Secrets already: up to MAX_DATABASES related databases are fine.
    for (let i = 0; i < MAX_DATABASES - 1; i++) targets.push(await database(team, `Target ${i}`));
    for (const target of targets.slice(0, -1)) await property(tasks, `To ${target}`, "relation", { databaseId: target });
    expect(await state()).toBe("listed");
    await property(tasks, "One more", "relation", { databaseId: targets.at(-1)! });
    expect(await state()).toBe("too_large");
  }, 60_000);

  it("answers too_large past the column bound", async () => {
    const headers = await device(admin);
    const state = async () => membership(await read(headers, { databaseId: tasks, views: view.plugin })).views[0]!.state;
    const existing = (ok(await admin.get(`/api/databases/${tasks}`)).database as DatabaseData).properties.length;
    for (let i = existing; i < MAX_PROPERTIES; i++) await property(tasks, `Column ${i}`, "text");
    expect(await state()).toBe("listed");
    await property(tasks, "One column too many", "text");
    expect(await state()).toBe("too_large");
  }, 60_000);

  it("answers too_large for a related database past the column bound", async () => {
    const headers = await device(admin);
    const state = async () => membership(await read(headers, { databaseId: tasks, views: view.plugin })).views[0]!.state;
    const wide = await database(team, "Wide columns");
    const linked = await addRow(wide, "Linked");
    const link = await property(tasks, "Wide columns link", "relation", { databaseId: wide });
    ok(await admin.patch(`/api/databases/${tasks}/rows/${row.a}`, { values: { [link]: [linked] } }));
    const existing = (ok(await admin.get(`/api/databases/${wide}`)).database as DatabaseData).properties.length;
    for (let i = existing; i < MAX_PROPERTIES; i++) await property(wide, `Column ${i}`, "text");
    expect(await state()).toBe("listed");
    await property(wide, "One column too many", "text");
    expect(await state()).toBe("too_large");
  }, 60_000);

  it("revalidates with the joined revisions: unchanged is a 304, a change in a member, an order or a filter is a new revision", async () => {
    const headers = await device(admin);
    const query = { databaseId: tasks, views: `${view.plugin},${view.mine}` };
    const first = await read(headers, query);
    const answer = membership(first);
    const tag = `"${answer.views.map(({ revision }) => revision).join(".")}"`;
    expect(first.headers.etag).toBe(tag);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    const again = await read(headers, query, tag);
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe("");
    // Another order of the same views is another reply.
    expect((await read(headers, { databaseId: tasks, views: `${view.mine},${view.plugin}` }, tag)).statusCode).toBe(200);
    // A cell edit that reorders the plugin view (Charlie 9 → 3, tripled 9 < Bravo's 15).
    ok(await admin.patch(`/api/databases/${tasks}/rows/${row.c}`, { values: { [prop.amount]: 3 } }));
    const swapped = membership(await read(headers, query, tag));
    expect(listed(swapped, view.plugin)).toEqual([row.b, row.c]);
    expect(swapped.views[0]!.revision).not.toBe(answer.views[0]!.revision);
    expect(swapped.views[1]!.revision).toBe(answer.views[1]!.revision);
    // A changed filter, even one that keeps the same rows, is a new basis and revision.
    const before = swapped.views[0]!;
    ok(await admin.patch(`/api/databases/${tasks}/views/${view.plugin}`, { config: { filters: [{ propertyId: prop.plugin, operator: "gt", value: 8 }], sorts: [{ propertyId: prop.plugin, direction: "desc" }] } }));
    const refiltered = membership(await read(headers, query));
    expect(listed(refiltered, view.plugin)).toEqual([row.b, row.c]);
    // A member leaving the view.
    ok(await admin.patch(`/api/databases/${tasks}/rows/${row.c}`, { values: { [prop.amount]: 2 } }));
    expect(listed(membership(await read(headers, query)), view.plugin)).toEqual([row.b]);
    expect(refiltered.views[0]!.revision).not.toBe(before.revision);
    // Revisions are bound to the device session: the same answer to another session has other revisions.
    const mine = membership(await read(headers, query));
    const other = membership(await read(await device(admin), query));
    expect(other.views.map(({ state }) => state)).toEqual(mine.views.map(({ state }) => state));
    expect(listed(other, view.plugin)).toEqual(listed(mine, view.plugin));
    expect(other.views[0]!.revision).not.toBe(mine.views[0]!.revision);
    expect(other.views[1]!.revision).not.toBe(mine.views[1]!.revision);
  });
});

describe("access", () => {
  it("takes device credentials only", async () => {
    const query = new URLSearchParams({ databaseId: tasks, views: view.plugin });
    expect((await admin.get(`${ROUTE}?${query}`)).statusCode).toBe(401);
    const token = ok(await admin.post("/api/tokens", { name: "Script", workspaceIds: [team], readOnly: true, expiresInDays: null })).token as string;
    const personal = await anon.request("GET", `${ROUTE}?${query}`, undefined, { authorization: `Bearer ${token}` });
    expect(personal.statusCode).toBe(401);
    const headers = await device(admin);
    app.db.update(deviceSessions).set({ revokedAt: Date.now() }).where(eq(deviceSessions.userId, ids.admin)).run();
    expect((await read(headers, { databaseId: tasks, views: view.plugin })).statusCode).toBe(401);
  });

  it("refuses a database the account cannot read, with the same 404 as an unknown one", async () => {
    const headers = await device(people.outsider);
    const hidden = await read(headers, { databaseId: tasks, views: view.plugin });
    const unknown = await read(headers, { databaseId: "no-such-database", views: view.plugin });
    expect(hidden.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(hidden.json().error).toBe(unknown.json().error);
    expect((await read(await device(admin), { databaseId: row.a, views: view.plugin })).statusCode).toBe(404);
  });

  it("follows access that ends between two syncs and between the projection and the membership read", async () => {
    ok(await admin.put(`/api/pages/${tasks}/shares`, { userId: ids.outsider, role: "viewer" }));
    const headers = await device(people.outsider);
    const projection = await anon.request("GET", `/api/mobile/v1/database/projection?databaseId=${tasks}`, undefined, headers);
    expect(projection.statusCode, projection.body).toBe(200);
    const first = membership(await read(headers, { databaseId: tasks, views: view.plugin }));
    expect(listed(first, view.plugin)).toEqual([row.c, row.b]);
    // A row trashed between two syncs is in no later list.
    ok(await admin.delete(`/api/pages/${row.c}`));
    expect(listed(membership(await read(headers, { databaseId: tasks, views: view.plugin })), view.plugin)).toEqual([row.b]);
    // Access to the whole database ends after the projection read of a sync and before its membership read.
    const during = await anon.request("GET", `/api/mobile/v1/database/projection?databaseId=${tasks}`, undefined, headers);
    expect(during.statusCode).toBe(200);
    ok(await admin.delete(`/api/pages/${tasks}/shares/${ids.outsider}`));
    const refused = await read(headers, { databaseId: tasks, views: view.plugin });
    expect(refused.statusCode).toBe(404);
    expect(refused.body).not.toContain(row.b);
    // A conditional read cannot learn anything either.
    expect((await read(headers, { databaseId: tasks, views: view.plugin }, `"${first.views[0]!.revision}"`)).statusCode).toBe(404);
  });

  it("refuses a database moved to the Trash", async () => {
    ok(await admin.put(`/api/pages/${tasks}/shares`, { userId: ids.outsider, role: "viewer" }));
    const headers = await device(people.outsider);
    app.db.update(pages).set({ deletedAt: new Date() }).where(eq(pages.id, tasks)).run();
    expect((await read(headers, { databaseId: tasks, views: view.plugin })).statusCode).toBe(404);
  });

  it("rechecks the device session in the same transaction as the answer", async () => {
    const headers = await device(admin);
    const sessionId = ok(await anon.request("GET", "/api/mobile/v1/sessions/current", undefined, headers)).session.id as string;
    // The session is revoked after the request was authenticated, just before the read transaction opens.
    const transaction = app.db.transaction.bind(app.db);
    const revoke = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
      app.db.update(deviceSessions).set({ revokedAt: Date.now() }).where(eq(deviceSessions.id, sessionId)).run();
      return transaction(operation, config);
    });
    try {
      const response = await read(headers, { databaseId: tasks, views: view.plugin });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: "session_revoked" });
      expect(response.body).not.toContain(row.b);
      expect(revoke).toHaveBeenCalled();
    } finally {
      revoke.mockRestore();
    }
  });
});
