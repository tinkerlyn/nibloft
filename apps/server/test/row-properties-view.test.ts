import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { cellHasValue } from "@nibloft/shared";
import { workspaceMembers, workspaces } from "../src/db/schema.js";
import { applyChanges, changesSince, type SyncChange } from "../src/sync.js";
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

const newRow = async (workspaceId = ws) => {
  const d = (await boris.post("/api/databases", { workspaceId, parentId: null, title: "Cours" })).json().database as { id: string; properties: { id: string }[] };
  return (await boris.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Statistiques" } })).json().row.id as string;
};
const detail = async (id: string, c = boris) => (await c.get(`/api/pages/${id}`)).json().page;

describe("showing a row's properties", () => {
  it("shows them all by default, and keeps the choice of each row", async () => {
    const row = await newRow();
    const other = await newRow();
    expect((await detail(row)).propertiesView).toBe("all");

    expect((await boris.patch(`/api/pages/${row}`, { propertiesView: "filled" })).statusCode).toBe(200);
    expect((await detail(row)).propertiesView).toBe("filled");
    expect((await detail(other)).propertiesView).toBe("all");

    expect((await boris.patch(`/api/pages/${row}`, { propertiesView: "hidden" })).statusCode).toBe(200);
    expect((await detail(row)).propertiesView).toBe("hidden");
    expect((await boris.patch(`/api/pages/${row}`, { propertiesView: "some" })).statusCode).toBe(400);
  });

  it("can be changed on a locked row, like the full width", async () => {
    const row = await newRow();
    await boris.patch(`/api/pages/${row}`, { locked: true });
    expect((await boris.patch(`/api/pages/${row}`, { propertiesView: "hidden" })).statusCode).toBe(200);
    expect((await detail(row)).propertiesView).toBe("hidden");
  });

  it("follows the row on a public link", async () => {
    const row = await newRow();
    await boris.patch(`/api/pages/${row}`, { propertiesView: "filled" });
    const token = (await boris.put(`/api/pages/${row}/public-link`, {})).json().link.token;
    expect((await app.inject({ method: "GET", url: `/api/public/${token}/pages/${row}` })).json().page.propertiesView).toBe("filled");
  });

  it("goes through the desktop sync, both ways", async () => {
    const local = await makeApp();
    const onLocal = await setupAdmin(local);
    const shared = (await boris.post("/api/workspaces", { name: "Université" })).json().workspace.id;
    const me = await onLocal.id();
    local.db.insert(workspaces).values({ id: shared, name: "Université", kind: "shared", createdBy: me }).run();
    local.db.insert(workspaceMembers).values({ workspaceId: shared, userId: me, role: "owner" }).run();
    const row = await newRow(shared);
    await boris.patch(`/api/pages/${row}`, { propertiesView: "filled" });

    const res = await boris.get(`/api/sync/${shared}/changes?since=0&peer=local-peer-0001`);
    await applyChanges(local.db, local.collab, shared, "server", (res.json() as { changes: SyncChange[] }).changes);
    expect((await detail(row, onLocal)).propertiesView).toBe("filled");

    await onLocal.patch(`/api/pages/${row}`, { propertiesView: "hidden" });
    const mine = changesSince(local.db, shared, 0, "server", 10_000);
    expect((await boris.post(`/api/sync/${shared}/push`, { peer: "local-peer-0001", changes: mine.changes })).statusCode).toBe(200);
    expect((await detail(row)).propertiesView).toBe("hidden");
    await local.close();
  });
});

describe("cellHasValue", () => {
  it("counts blanks, unchecked boxes, empty lists and empty results as empty", () => {
    const text = { type: "text" as const };
    expect(cellHasValue(text, null)).toBe(false);
    expect(cellHasValue(text, undefined)).toBe(false);
    expect(cellHasValue(text, "")).toBe(false);
    expect(cellHasValue(text, "PL1010-01")).toBe(true);
    expect(cellHasValue({ type: "number" }, 0)).toBe(true);
    expect(cellHasValue({ type: "checkbox" }, false)).toBe(false);
    expect(cellHasValue({ type: "checkbox" }, true)).toBe(true);
    expect(cellHasValue({ type: "relation" }, [])).toBe(false);
    expect(cellHasValue({ type: "relation" }, ["r1"])).toBe(true);
    expect(cellHasValue({ type: "date" }, { start: "2026-12-05" })).toBe(true);
    expect(cellHasValue({ type: "formula" }, { kind: "text", value: "" })).toBe(false);
    expect(cellHasValue({ type: "formula" }, { kind: "boolean", value: false })).toBe(false);
    expect(cellHasValue({ type: "formula" }, { kind: "number", value: 0 })).toBe(true);
    expect(cellHasValue({ type: "formula" }, { kind: "error", value: "Division par zéro" })).toBe(true);
    expect(cellHasValue({ type: "rollup" }, { kind: "list", values: [null, ""] })).toBe(false);
    expect(cellHasValue({ type: "rollup" }, { kind: "list", values: [null, "A"] })).toBe(true);
    expect(cellHasValue({ type: "rollup" }, { kind: "count", value: 0 })).toBe(true);
  });

  it("always shows a button, which has no value but is an action", () => {
    expect(cellHasValue({ type: "button" }, null)).toBe(true);
  });
});
