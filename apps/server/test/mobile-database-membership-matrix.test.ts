import { applyView, mobileDatabaseMembershipSchema, registerFormulaFunction, type DatabaseData, type MobileDatabaseMembership, type ViewConfig } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { users } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * Saved-view membership (archive issue 246) for every kind of account against every kind of target: a device learns
 * exactly what the same account's browser shows, a refusal looks the same whatever its reason, and nothing about a
 * database the account cannot read can be inferred through a filter or sort on it, not even through a 304.
 */
const ROUTE = "/api/mobile/v1/database/membership";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let unregister: () => void;
const P: Record<string, Client> = {};
const I: Record<string, string> = {};
let team: string, hidden: string, tasks: string, secrets: string, other: string, host: string, hiddenHost: string;
const prop: Record<string, string> = {};
const row: Record<string, string> = {};
const view: Record<string, string> = {};

function ok(r: LightMyRequestResponse) { expect(r.statusCode, r.body).toBe(200); return r.json(); }
const device = async (c: Client) => bearer((await signInDevice(anon, c)).access_token);
const read = (h: Record<string, string>, q: Record<string, string>, etag?: string) =>
  anon.request("GET", `${ROUTE}?${new URLSearchParams(q)}`, undefined, { ...h, ...(etag && { "if-none-match": etag }) });
const parse = (r: LightMyRequestResponse): MobileDatabaseMembership => mobileDatabaseMembershipSchema.parse(ok(r));
const listed = (a: MobileDatabaseMembership, id: string) => { const e = a.views.find((v) => v.id === id)!; return e.state === "listed" ? e.rows : e.state; };
async function browserView(c: Client, dbId: string, viewId: string, q = "") {
  const r = await c.get(`/api/databases/${dbId}${q}`);
  if (r.statusCode !== 200) return `HTTP ${r.statusCode}`;
  const data = r.json().database as DatabaseData;
  const saved = data.views.find((v) => v.id === viewId);
  if (!saved) return "no such view in browser";
  return applyView({ ...data, me: await c.id() }, saved.config).map(({ id }) => id);
}
const database = async (ws: string, title: string, parentId?: string) => ok(await admin.post("/api/databases", { workspaceId: ws, title, ...(parentId && { parentId }) })).database.id as string;
const property = async (d: string, name: string, type: string, config: object = {}) => ok(await admin.post(`/api/databases/${d}/properties`, { name, type, config })).property.id as string;
const addRow = async (d: string, title: string, values: Record<string, unknown> = {}) => ok(await admin.post(`/api/databases/${d}/rows`, { title, values })).row.id as string;
async function saveView(d: string, name: string, config: ViewConfig, owner?: { pageId: string; blockId: string }) {
  const created = ok(await admin.post(`/api/databases/${d}/views`, { name, type: "table", ...(owner && { owner }) }));
  const id = (created.view ?? created).id as string;
  ok(await admin.patch(`/api/databases/${d}/views/${id}`, { config }));
  return id;
}

beforeEach(async () => {
  unregister = registerFormulaFunction("matrixTriple", { min: 1, max: 1, help: "", run: ([v]) => (typeof v === "number" ? v * 3 : null) });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  I.admin = await admin.id();
  for (const k of ["owner", "editor", "commenter", "viewer", "guestDb", "guestRow", "outsider"]) {
    P[k] = await inviteUser(app, admin, { name: k, email: `${k}@example.test`, password: "matrix-passphrase-123" });
    I[k] = await P[k].id();
  }
  team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  hidden = ok(await admin.post("/api/workspaces", { name: "Hidden" })).workspace.id;
  for (const k of ["owner", "editor", "commenter", "viewer"]) ok(await admin.put(`/api/workspaces/${team}/members`, { userId: I[k], role: k }));
  for (const k of ["guestDb", "guestRow"]) app.db.update(users).set({ role: "guest" }).where(eq(users.id, I[k])).run();

  secrets = await database(hidden, "Secret projects");
  prop.status = await property(secrets, "Status", "select", { options: [{ id: "x", name: "X", color: "red" }, { id: "y", name: "Y", color: "blue" }] });
  prop.budget = await property(secrets, "Budget", "number");
  tasks = await database(team, "Tasks");
  other = await database(team, "Other");
  prop.amount = await property(tasks, "Amount", "number");
  prop.plugin = await property(tasks, "Tripled", "formula", { expression: 'matrixTriple(prop("Amount"))' });
  prop.secret = await property(tasks, "Secret", "relation", { databaseId: secrets });
  prop.secretStatus = await property(tasks, "Secret status", "rollup", { relationPropertyId: prop.secret, targetPropertyId: prop.status, rollupFunction: "show_original" });
  prop.secretBudget = await property(tasks, "Secret budget", "rollup", { relationPropertyId: prop.secret, targetPropertyId: prop.budget, rollupFunction: "sum" });
  prop.secretFormula = await property(tasks, "Secret via formula", "formula", { expression: 'prop("Secret").map(current.prop("Budget")).sum()' });
  const s1 = await addRow(secrets, "Phoenix", { [prop.status]: "x", [prop.budget]: 100 });
  const s2 = await addRow(secrets, "Hydra", { [prop.status]: "y", [prop.budget]: 5 });
  row.s1 = s1; row.s2 = s2;
  row.a = await addRow(tasks, "Alpha", { [prop.amount]: 1, [prop.secret]: [s1] });
  row.b = await addRow(tasks, "Bravo", { [prop.amount]: 5, [prop.secret]: [s2] });
  row.c = await addRow(tasks, "Charlie", { [prop.amount]: 9 });
  view.plugin = await saveView(tasks, "Plugin", { filters: [{ propertyId: prop.plugin, operator: "gt", value: 0 }], sorts: [{ propertyId: prop.plugin, direction: "desc" }] });
  view.relTitle = await saveView(tasks, "Relation title", { filters: [{ propertyId: prop.secret, operator: "contains", value: "Phoenix" }] });
  view.relEmpty = await saveView(tasks, "Relation empty", { filters: [{ propertyId: prop.secret, operator: "is_empty" }] });
  view.rollStatus = await saveView(tasks, "Rollup status", { filters: [{ propertyId: prop.secretStatus, operator: "contains", value: "X" }] });
  view.rollSort = await saveView(tasks, "Rollup sort", { sorts: [{ propertyId: prop.secretBudget, direction: "desc" }] });
  view.formulaSort = await saveView(tasks, "Formula sort", { filters: [{ propertyId: prop.plugin, operator: "gt", value: 0 }], sorts: [{ propertyId: prop.secretFormula, direction: "desc" }] });
  view.other = await saveView(other, "Other's view", { filters: [] });
  host = await admin.createPage(team, "Host");
  hiddenHost = await admin.createPage(hidden, "Hidden host");
  view.placed = await saveView(tasks, "Placed", { sorts: [{ propertyId: prop.plugin, direction: "asc" }] }, { pageId: host, blockId: "b1" });
  view.placedHidden = await saveView(tasks, "Placed hidden", { sorts: [{ propertyId: prop.plugin, direction: "asc" }] }, { pageId: hiddenHost, blockId: "b1" });
  ok(await admin.put(`/api/pages/${tasks}/shares`, { userId: I.guestDb, role: "viewer" }));
  ok(await admin.put(`/api/pages/${row.a}/shares`, { userId: I.guestRow, role: "viewer" }));
});
afterEach(async () => { unregister(); await app.close(); app.db.$client.close(); removeTestTempDirSync(app.config.dataDir); });

const INFERENCE = ["relTitle", "relEmpty", "rollStatus", "rollSort", "formulaSort"];
const ACCOUNTS = ["admin", "owner", "editor", "commenter", "viewer", "guestDb", "guestRow", "outsider"];
const client = (k: string) => (k === "admin" ? admin : P[k]!);

it("gives each account its browser's rows for views filtered or sorted through a database only some can read", async () => {
  const before: Record<string, MobileDatabaseMembership> = {};
  const query = () => ({ databaseId: tasks, views: INFERENCE.map((v) => view[v]).join(",") });
  for (const k of ["admin", "owner", "editor", "commenter", "viewer", "guestDb"]) {
    const answer = parse(await read(await device(client(k)), query()));
    before[k] = answer;
    for (const v of INFERENCE) expect(listed(answer, view[v]!), `${k} ${v}`).toEqual(await browserView(client(k), tasks, view[v]!));
    expect(JSON.stringify(answer)).not.toContain(row.s1);
  }
  // The secret values swap: statuses and budgets.
  ok(await admin.patch(`/api/databases/${secrets}/rows/${row.s1}`, { values: { [prop.status]: "y", [prop.budget]: 1 } }));
  ok(await admin.patch(`/api/databases/${secrets}/rows/${row.s2}`, { values: { [prop.status]: "x", [prop.budget]: 500 } }));
  for (const k of ["viewer", "guestDb"]) {
    const answer = parse(await read(await device(client(k)), query()));
    for (const v of INFERENCE) expect(listed(answer, view[v]!), `${k} ${v}`).toEqual(listed(before[k]!, view[v]!));
  }
  // The account that can read them sees its views move, as in its browser.
  const moved = parse(await read(await device(admin), query()));
  expect(listed(moved, view.rollStatus!)).not.toEqual(listed(before.admin!, view.rollStatus!));
  for (const v of INFERENCE) expect(listed(moved, view[v]!)).toEqual(await browserView(admin, tasks, view[v]!));
});

it("keeps a reader's revision when only values it cannot read change, so a 304 reveals nothing", async () => {
  const headers = await device(P.viewer!);
  const query = { databaseId: tasks, views: INFERENCE.map((v) => view[v]).join(",") };
  const first = await read(headers, query);
  ok(first);
  ok(await admin.patch(`/api/databases/${secrets}/rows/${row.s1}`, { values: { [prop.status]: "y", [prop.budget]: 1 } }));
  expect((await read(headers, query, first.headers.etag as string)).statusCode).toBe(304);
});

it("answers every account and target as its browser does, with one 404 for every refusal", async () => {
  const targets: [string, Record<string, string>, string, string][] = [
    ["readable database", { databaseId: tasks, views: view.plugin! }, tasks, ""],
    ["unreadable database", { databaseId: secrets, views: view.plugin! }, secrets, ""],
    ["placement on a readable host", { databaseId: tasks, pageId: host, blockId: "b1", views: view.placed! }, tasks, `?page=${host}&block=b1`],
    ["placement on a hidden host", { databaseId: tasks, pageId: hiddenHost, blockId: "b1", views: view.placedHidden! }, tasks, `?page=${hiddenHost}&block=b1`],
    ["hidden database on a readable host", { databaseId: secrets, pageId: host, blockId: "b9", views: view.plugin! }, secrets, `?page=${host}&block=b9`],
    ["row id as a database", { databaseId: row.a!, views: view.plugin! }, row.a!, ""],
    ["another database's view", { databaseId: tasks, views: view.other! }, tasks, ""],
    ["a hidden placement's view through the database", { databaseId: tasks, views: view.placedHidden! }, tasks, ""],
    ["no such view", { databaseId: tasks, views: "nope" }, tasks, ""],
    ["no such database", { databaseId: "nope", views: view.plugin! }, "nope", ""],
  ];
  const refusals = new Set<string>();
  for (const k of ACCOUNTS) {
    const headers = await device(client(k));
    for (const [name, query, databaseId, browserQuery] of targets) {
      const response = await read(headers, query);
      const browser = await browserView(client(k), databaseId, query.views!, browserQuery);
      if (response.statusCode === 404) {
        refusals.add(response.body);
        expect(browser, `${k}: ${name}`).toBe("HTTP 404");
        continue;
      }
      const entry = listed(parse(response), query.views!);
      if (entry === "unknown") expect(browser, `${k}: ${name}`).toBe("no such view in browser");
      else expect(entry, `${k}: ${name}`).toEqual(browser);
    }
  }
  expect(refusals.size).toBe(1);
});

it("never answers one account's ETag with a 304 for another", async () => {
  const query = { databaseId: tasks, views: view.plugin! };
  const tag = (await read(await device(admin), query)).headers.etag as string;
  const viewer = await device(P.viewer!);
  expect((await read(viewer, query, tag)).statusCode).toBe(200);
  expect((await read(viewer, query, "*")).statusCode).toBe(200);
});
