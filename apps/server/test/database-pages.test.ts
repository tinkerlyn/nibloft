import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let ws: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
});

afterEach(async () => {
  await app.close();
});

const newDatabase = async (workspaceId = ws, title = "Factures") =>
  (await boris.post("/api/databases", { workspaceId, parentId: null, title })).json().database as { id: string; properties: { id: string }[] };
const detail = async (id: string, c = boris) => (await c.get(`/api/pages/${id}`)).json().page;

describe("database pages", () => {
  it("keeps a description under the title of a database, and only of a database", async () => {
    const d = await newDatabase();
    expect((await detail(d.id)).description).toBe("");
    expect((await boris.patch(`/api/pages/${d.id}`, { description: "Une ligne par facture.\nPayées en vert." })).statusCode).toBe(200);
    expect((await detail(d.id)).description).toBe("Une ligne par facture.\nPayées en vert.");

    const page = await boris.createPage(ws, "Notes");
    const res = await boris.patch(`/api/pages/${page}`, { description: "x" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("not_a_database");
    expect((await boris.patch(`/api/pages/${d.id}`, { description: "x".repeat(2001) })).statusCode).toBe(400);
  });

  it("keeps the description of a locked database", async () => {
    const d = await newDatabase();
    await boris.patch(`/api/pages/${d.id}`, { locked: true });
    expect((await boris.patch(`/api/pages/${d.id}`, { description: "Changée" })).statusCode).toBe(423);
    expect((await boris.patch(`/api/pages/${d.id}`, { locked: false, description: "Changée" })).statusCode).toBe(200);
    expect((await detail(d.id)).description).toBe("Changée");
  });

  it("says which ancestors are databases, so that the breadcrumb shows them as such", async () => {
    const d = await newDatabase();
    const row = (await boris.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "EDF" } })).json().row.id;
    expect((await detail(row)).breadcrumb).toEqual([expect.objectContaining({ id: d.id, kind: "database", title: "Factures" })]);
  });

  it("shows the description on a public link", async () => {
    const d = await newDatabase();
    await boris.patch(`/api/pages/${d.id}`, { description: "Publique" });
    const token = (await boris.put(`/api/pages/${d.id}/public-link`, {})).json().link.token;
    expect((await app.inject({ method: "GET", url: `/api/public/${token}/pages/${d.id}` })).json().page.description).toBe("Publique");
  });
});
