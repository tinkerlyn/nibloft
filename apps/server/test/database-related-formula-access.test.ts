import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { CellValue, DatabaseData, DatabaseProperty, MobileDatabaseFrame } from "@nibloft/shared";
import { projectDatabase, selectionAccess } from "../src/mobile/database/projection.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let aliceId: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  aliceId = await alice.id();
});

async function createDb(title: string, parentId: string | null = null): Promise<DatabaseData> {
  const res = await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId, title });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().database;
}
async function addProp(dbId: string, name: string, type: string, config: Record<string, unknown> = {}): Promise<DatabaseProperty> {
  const res = await boris.post(`/api/databases/${dbId}/properties`, { name, type, config });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().property;
}
async function addRow(d: DatabaseData, title: string, values: Record<string, CellValue> = {}): Promise<string> {
  const res = await boris.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0]!.id]: title, ...values } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().row.id;
}
const share = (pageId: string, role: "viewer" | "editor") => boris.put(`/api/pages/${pageId}/shares`, { userId: aliceId, role });
const read = async (c: Client, id: string): Promise<DatabaseData> => {
  const res = await c.get(`/api/databases/${id}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().database;
};

/**
 * Projects relate to Tasks, Tasks relate to Secrets. Each task counts its secrets with a formula; projects look that
 * formula up, add it up, and count the secrets through the tasks themselves. The project relates to two tasks, with
 * two and one live secrets (and one secret in the trash).
 */
async function chain(parentId: string | null = null) {
  const projects = await createDb("Projects", parentId);
  const tasks = await createDb("Tasks", parentId);
  const secrets = await createDb("Secrets");
  const taskSecrets = await addProp(tasks.id, "Secrets", "relation", { databaseId: secrets.id });
  const count = await addProp(tasks.id, "Secret count", "formula", { expression: 'length(prop("Secrets"))' });
  const projectTasks = await addProp(projects.id, "Tasks", "relation", { databaseId: tasks.id });
  const lookup = await addProp(projects.id, "Counts", "rollup", {
    relationPropertyId: projectTasks.id,
    targetPropertyId: count.id,
    rollupFunction: "show_original",
  });
  const total = await addProp(projects.id, "Total", "rollup", { relationPropertyId: projectTasks.id, targetPropertyId: count.id, rollupFunction: "sum" });
  const viaFormula = await addProp(projects.id, "Via formula", "formula", { expression: 'prop("Tasks").map(current.prop("Secret count")).sum()' });
  const viaRelation = await addProp(projects.id, "Via relation", "formula", { expression: 'prop("Tasks").map(current.prop("Secrets").length()).sum()' });

  const s1 = await addRow(secrets, "S1");
  const s2 = await addRow(secrets, "S2");
  const s3 = await addRow(secrets, "S3");
  const trashed = await addRow(secrets, "S4");
  const t1 = await addRow(tasks, "T1", { [taskSecrets.id]: [s1, s2, trashed] });
  const t2 = await addRow(tasks, "T2", { [taskSecrets.id]: [s3] });
  expect((await boris.delete(`/api/pages/${trashed}`)).statusCode).toBe(200);
  const project = await addRow(projects, "P1", { [projectTasks.id]: [t1, t2] });
  return { projects, tasks, secrets, count, lookup, total, viaFormula, viaRelation, project, t1, t2, secretRows: [s1, s2, s3, trashed] };
}
type Chain = Awaited<ReturnType<typeof chain>>;

const number = (value: number) => ({ kind: "number", value });
/** What someone who can read the secrets sees on the project row, and what someone who cannot sees. */
const allowed = (s: Chain) => ({
  [s.lookup.id]: { kind: "list", values: [number(2), number(1)] },
  [s.total.id]: number(3),
  [s.viaFormula.id]: number(3),
  [s.viaRelation.id]: number(3),
});
const restricted = (s: Chain) => ({
  [s.lookup.id]: { kind: "list", values: [number(0), number(0)] },
  [s.total.id]: number(0),
  [s.viaFormula.id]: number(0),
  [s.viaRelation.id]: number(0),
});

describe("formulas over relations follow the reader's access", () => {
  it("count only the related rows the reader can read, in the database, its lookups and rollups", async () => {
    const s = await chain();
    await share(s.projects.id, "viewer");
    await share(s.tasks.id, "viewer");

    // The owner, who reads everything, sees every live secret (the one in the trash is not counted).
    expect((await read(boris, s.projects.id)).rows[0]!.values).toMatchObject(allowed(s));
    expect((await read(boris, s.tasks.id)).rows.map((r) => r.values[s.count.id])).toEqual([number(2), number(1)]);

    // Alice reads projects and tasks, not secrets: none of them is counted, wherever the formula is read from.
    const tasks = await read(alice, s.tasks.id);
    expect(tasks.rows.map((r) => r.values[s.count.id])).toEqual([number(0), number(0)]);
    const projects = await read(alice, s.projects.id);
    expect(projects.rows[0]!.values).toMatchObject(restricted(s));
    const row = (await alice.get(`/api/databases/${s.projects.id}/rows/${s.project}`)).json().row;
    expect(row.values).toMatchObject(restricted(s));

    // Once she can read the secrets, she sees them: the answer she had is not reused.
    const etag = (await alice.get(`/api/databases/${s.projects.id}`)).headers.etag as string;
    await share(s.secrets.id, "viewer");
    const after = await alice.request("GET", `/api/databases/${s.projects.id}`, undefined, { "if-none-match": etag });
    expect(after.statusCode).toBe(200);
    expect(after.json().database.rows[0].values).toMatchObject(allowed(s));
  });

  it("filters, sorts, the API and exports use the reader's result", async () => {
    const s = await chain();
    await share(s.projects.id, "viewer");
    await share(s.tasks.id, "viewer");
    const query = (c: Client) => c.post(`/api/databases/${s.projects.id}/query`, { filters: [{ propertyId: "Total", operator: "gt", value: 0 }] });
    expect((await query(boris)).json().total).toBe(1);
    const theirs = await query(alice);
    expect(theirs.statusCode, theirs.body).toBe(200);
    expect(theirs.json().total).toBe(0);
    const all = (await alice.post(`/api/databases/${s.projects.id}/query`, { sorts: [{ propertyId: "Total", direction: "desc" }] })).json();
    expect(all.rows[0].values).toMatchObject(restricted(s));

    const csv = await alice.get(`/api/databases/${s.projects.id}/export`);
    expect(csv.statusCode).toBe(200);
    expect(csv.body.trim().split(/\r?\n/)[1]).toBe('P1,,"T1, T2","0, 0",0,0,0');
    const json = (await alice.get(`/api/databases/${s.projects.id}/export?format=json`)).json();
    expect(json.rows[0].values).toMatchObject({ Counts: [0, 0], Total: 0, "Via formula": 0, "Via relation": 0 });
  });

  it("holds when only the reader's database has formulas", async () => {
    const projects = await createDb("Projects");
    const tasks = await createDb("Tasks");
    const secrets = await createDb("Secrets");
    const taskSecrets = await addProp(tasks.id, "Secrets", "relation", { databaseId: secrets.id });
    const projectTasks = await addProp(projects.id, "Tasks", "relation", { databaseId: tasks.id });
    const count = await addProp(projects.id, "Via relation", "formula", { expression: 'prop("Tasks").map(current.prop("Secrets").length()).sum()' });
    const task = await addRow(tasks, "T1", { [taskSecrets.id]: [await addRow(secrets, "S1"), await addRow(secrets, "S2")] });
    await addRow(projects, "P1", { [projectTasks.id]: [task] });
    await share(projects.id, "viewer");
    await share(tasks.id, "viewer");
    expect((await read(boris, projects.id)).rows[0]!.values[count.id]).toEqual(number(2));
    expect((await read(alice, projects.id)).rows[0]!.values[count.id]).toEqual(number(0));
  });

  it("a published database counts only rows published with it", async () => {
    const ws = await boris.personalWorkspace();
    const published = await boris.createPage(ws, "Published");
    const s = await chain(published);
    const link = (await boris.put(`/api/pages/${published}/public-link`, { includeSubpages: true })).json().link;
    const res = await app.inject({ method: "GET", url: `/api/public/${link.token}/databases/${s.projects.id}` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().database.rows[0].values).toMatchObject(restricted(s));
  });

  it("the device projection shows the same restricted result", async () => {
    const s = await chain();
    await share(s.projects.id, "viewer");
    await share(s.tasks.id, "viewer");
    const project = (userId: string) => {
      const selection = { databaseId: s.projects.id };
      return projectDatabase(app.db, userId, selection, selectionAccess(app.db, userId, selection), Date.now());
    };
    const computed = (projection: ReturnType<typeof project>) => {
      const row = projection.frames.find((f): f is Extract<MobileDatabaseFrame, { type: "row" }> => f.type === "row")!;
      return Object.fromEntries(Object.entries(row.computed).map(([id, { value }]) => [id, value]));
    };
    const borisId = await boris.id();
    expect(computed(project(borisId))).toMatchObject(allowed(s));

    const projection = project(aliceId);
    expect(computed(projection)).toMatchObject(restricted(s));
    // The tasks sent with it hold no secret either.
    const related = projection.frames.filter((f): f is Extract<MobileDatabaseFrame, { type: "relatedRow" }> => f.type === "relatedRow");
    expect(related.map((f) => f.raw.id).sort()).toEqual([s.t1, s.t2].sort());
    for (const id of s.secretRows) expect(JSON.stringify(projection.frames)).not.toContain(id);
    // A change of access to the secrets makes the device read the database again.
    expect(projection.permissions.get(s.secrets.id)).toBe(false);
  });
});
