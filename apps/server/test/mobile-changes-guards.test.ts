import type { FastifyInstance } from "fastify";
import { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileCatalogSnapshotOnlySchema } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { catalogFixture, ok } from "./fixtures/mobile-catalog.js";
import { applyChanges, baselineOf, changesPath, ordered, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);

async function sync(auth: Record<string, string>, replica: Awaited<ReturnType<typeof snapshot>>) {
  const res = await anon.post(
    changesPath,
    { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: replica.watermark, baseline: baselineOf(replica.entries) },
    auth,
  );
  return applyChanges(replica.entries, ok(res).changes);
}

it("V1: trashing an invisible ancestor of a guest's shared root removes the root (descendant branch)", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((e) => e.type === "page" && e.id === f.shared)).toBe(true);
  app.db.$client.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), f.hidden);
  const entries = await sync(auth, base);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("V2: moving a page out of the caller's space into a space it cannot see removes it (previous scope)", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.editor);
  const page = await admin.createPage(f.team, "Leaving");
  const base = await snapshot(anon, auth);
  expect(base.entries.some((e) => e.type === "page" && e.id === page)).toBe(true);
  app.db.$client.prepare("UPDATE pages SET workspace_id = ?, parent_id = ? WHERE id = ?").run(f.outside, f.hidden, page);
  const entries = await sync(auth, base);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("removes all pages below rows trashed and permanently deleted between syncs", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const database = ok(await admin.post("/api/databases", { workspaceId: f.outside, parentId: f.shared, title: "Guest-visible data" })).database.id;
  const rows: string[] = [];
  const subpages: string[] = [];
  for (let i = 0; i < 20; i++) {
    const row = ok(await admin.post(`/api/databases/${database}/rows`, { values: {} })).row.id as string;
    rows.push(row);
    subpages.push(await admin.createPage(f.outside, `Inside row ${i}`, row));
  }
  const base = await snapshot(anon, auth);
  const visible = subpages.filter((id) => base.entries.some((e) => e.type === "page" && e.id === id));
  expect(visible).toHaveLength(subpages.length);
  for (const row of rows) {
    ok(await admin.delete(`/api/pages/${row}`));
    ok(await admin.delete(`/api/pages/${row}/permanent`));
  }
  const entries = await sync(auth, base);
  const stale = subpages.filter((id) => entries.some((e) => e.type === "page" && e.id === id));
  expect(stale).toEqual([]);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("V4: one row whose subpage id sorts first, trashed and permanently deleted through the API between syncs", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const database = ok(await admin.post("/api/databases", { workspaceId: f.outside, parentId: f.shared, title: "Guest-visible data" })).database.id;
  const row = "sort-later-row";
  const subpage = "a-sort-first-page";
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, kind) VALUES (?, ?, ?, ?, ?)").run(row, f.outside, database, "Row", "row");
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, kind) VALUES (?, ?, ?, ?, ?)").run(subpage, f.outside, row, "Child", "page");
  const base = await snapshot(anon, auth);
  expect(base.entries.some((e) => e.type === "page" && e.id === subpage)).toBe(true);
  ok(await admin.delete(`/api/pages/${row}`));
  ok(await admin.delete(`/api/pages/${row}/permanent`));
  const entries = await sync(auth, base);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("V5: API only — delete a row's subpage, then the now childless row, between two syncs of a guest", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const database = ok(await admin.post("/api/databases", { workspaceId: f.outside, parentId: f.shared, title: "Guest-visible data" })).database.id;
  const row = ok(await admin.post(`/api/databases/${database}/rows`, { values: {} })).row.id as string;
  const subpage = await admin.createPage(f.outside, "Inside row", row);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((e) => e.type === "page" && e.id === subpage)).toBe(true);
  ok(await admin.delete(`/api/pages/${subpage}`));
  ok(await admin.delete(`/api/pages/${subpage}/permanent`));
  ok(await admin.delete(`/api/pages/${row}`));
  ok(await admin.delete(`/api/pages/${row}/permanent`));
  const entries = await sync(auth, base);
  const fresh = await snapshot(anon, auth);
  expect(ordered(entries)).toEqual(ordered(fresh.entries));
});

it("V6: API only — move a row's subpage to a place the guest cannot read, then delete the row, between syncs", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const database = ok(await admin.post("/api/databases", { workspaceId: f.outside, parentId: f.shared, title: "Guest-visible data" })).database.id;
  const row = ok(await admin.post(`/api/databases/${database}/rows`, { values: {} })).row.id as string;
  const subpage = await admin.createPage(f.outside, "Inside row", row);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((e) => e.type === "page" && e.id === subpage)).toBe(true);
  const moved = await admin.post(`/api/pages/${subpage}/move`, { parentId: f.hidden });
  ok(moved);
  ok(await admin.patch(`/api/pages/${subpage}`, { title: "Renamed after leaving the guest's reach" }));
  ok(await admin.delete(`/api/pages/${row}`));
  ok(await admin.delete(`/api/pages/${row}/permanent`));
  const entries = await sync(auth, base);
  expect((await f.guest.get(`/api/pages/${subpage}`)).statusCode).toBe(404);
  expect(entries.some((entry) => entry.type === "page" && entry.id === subpage)).toBe(false);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it.each(["delete subpage", "move subpage"])("retracts a row subpage after desktop sync deletes one page at a time: %s", async (mode) => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const { database } = ok(await admin.post("/api/databases", { workspaceId: f.outside, parentId: f.shared, title: "Guest data" }));
  const row: string = ok(await admin.post(`/api/databases/${database.id}/rows`, { values: {} })).row.id;
  const subpage = await admin.createPage(f.outside, "Row note", row);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((entry) => entry.type === "page" && entry.id === subpage)).toBe(true);
  const removeOnDesktop = async (id: string) => {
    ok(await admin.delete(`/api/pages/${id}`));
    const reply = ok(await admin.post(`/api/sync/${f.outside}/push`, { peer: "test-desktop", changes: [{ entity: "page", id, deleted: true }] }));
    expect(reply.applied).toBe(1);
    expect(app.db.$client.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeUndefined();
  };
  if (mode === "move subpage") {
    ok(await admin.post(`/api/pages/${subpage}/move`, { parentId: f.hidden }));
    ok(await admin.patch(`/api/pages/${subpage}`, { title: "Hidden rename" }));
  } else {
    await removeOnDesktop(subpage);
  }
  await removeOnDesktop(row);
  const journal = app.db.$client.prepare("SELECT parent_id FROM mobile_catalog_changes WHERE entity = 'page_delete' AND entity_id = ?");
  expect(journal.get(row)).toEqual({ parent_id: database.id });
  expect(ordered(await sync(auth, base))).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("updates a readable child after desktop sync deleted its parent before the watermark", async () => {
  const f = await catalogFixture(app, admin);
  const parent = await admin.createPage(f.outside, "Parent deleted on desktop", f.hidden);
  const child = await admin.createPage(f.outside, "Shared child of deleted parent", parent);
  ok(await admin.put(`/api/pages/${child}/shares`, { userId: await f.guest.id(), role: "viewer" }));
  ok(await admin.delete(`/api/pages/${parent}`));
  const reply = ok(await admin.post(`/api/sync/${f.outside}/push`, { peer: "test-desktop", changes: [{ entity: "page", id: parent, deleted: true }] }));
  expect(reply.applied).toBe(1);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  expect(base.entries.find((entry) => entry.type === "page" && entry.id === child)).toMatchObject({ parentId: null });
  ok(await admin.patch(`/api/pages/${child}`, { title: "Renamed shared root" }));
  const entries = await sync(auth, base);
  expect(entries.find((entry) => entry.type === "page" && entry.id === child)).toMatchObject({ title: "Renamed shared root" });
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("retracts a directly granted page even after permanent delete removed the grant row", async () => {
  const f = await catalogFixture(app, admin);
  const page = await admin.createPage(f.outside, "Direct share in a private branch", f.hidden);
  ok(await admin.put(`/api/pages/${page}/shares`, { userId: await f.guest.id(), role: "viewer" }));
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((entry) => entry.type === "page" && entry.id === page)).toBe(true);
  ok(await admin.delete(`/api/pages/${page}`));
  ok(await admin.delete(`/api/pages/${page}/permanent`));
  expect(ordered(await sync(auth, base))).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("retracts a group-only shared page after permanent delete removes its group grant", async () => {
  const f = await catalogFixture(app, admin);
  const page = await admin.createPage(f.outside, "Only shared with a group", f.hidden);
  const groupId = app.db.$client.prepare<[], string>("SELECT id FROM groups WHERE name = 'Readers'").pluck().get()!;
  ok(await admin.put(`/api/pages/${page}/group-shares`, { groupId, role: "viewer" }));
  const auth = await device(f.grouped);
  const base = await snapshot(anon, auth);
  expect(base.entries.some((entry) => entry.type === "page" && entry.id === page)).toBe(true);
  ok(await admin.delete(`/api/pages/${page}`));
  ok(await admin.delete(`/api/pages/${page}/permanent`));
  const entries = await sync(auth, base);
  expect(entries.some((entry) => entry.type === "page" && entry.id === page)).toBe(false);
  expect(ordered(entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("treats a guest policy change as relevant across a policy toggle", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  // A low-level restore/import can change settings while the session remains established.
  app.db.$client.exec(`
    INSERT INTO instance_settings (id, config, updated_at) VALUES ('default', '{"allowGuests":false}', 0)
    ON CONFLICT(id) DO UPDATE SET config = json_set(config, '$.allowGuests', json('false'));
    UPDATE instance_settings SET config = json_set(config, '$.allowGuests', json('true')) WHERE id = 'default';
  `);
  const response = await anon.post(changesPath, { fingerprintVersion: 1, watermark: base.watermark }, auth);
  expect(response.json().reason).toBe("baseline_required");
});

it("follows a shared parent's grant to a sibling reorder with no direct child grant", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const leaf = await admin.createPage(f.outside, "Inherited shared leaf", f.shared);
  const base = await snapshot(anon, auth);
  catalogReorder(app.db, () => app.db.$client.prepare("UPDATE pages SET position = 101 WHERE id = ?").run(leaf));
  const entries = await sync(auth, base);
  expect(entries.find((entry) => entry.type === "page" && entry.id === leaf)).toMatchObject({ position: 101 });
});

it("updates the position of a space page whose recorded parent has been deleted", async () => {
  const space = await admin.personalWorkspace();
  const parent = await admin.createPage(space, "Deleted parent");
  const leaf = await admin.createPage(space, "Surviving page", parent);
  const sqlite = app.db.$client;
  sqlite.prepare("DELETE FROM pages WHERE id = ?").run(parent);
  expect(sqlite.prepare("SELECT parent_id FROM pages WHERE id = ?").pluck().get(leaf)).toBe(parent);
  const auth = await device();
  const base = await snapshot(anon, auth);
  catalogReorder(app.db, () => sqlite.prepare("UPDATE pages SET position = 101 WHERE id = ?").run(leaf));
  const entries = await sync(auth, base);
  expect(entries.find((entry) => entry.type === "page" && entry.id === leaf)).toMatchObject({ position: 101, parentId: null });
});

it("returns the typed projection budget status for an account whose candidate walk exceeds its bound", async () => {
  const space = await admin.personalWorkspace();
  const auth = await device();
  const base = await snapshot(anon, auth);
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 160001)
    INSERT INTO pages (id, workspace_id, title) SELECT 'candidate-' || i, ?, 'Candidate' FROM n
  `,
    )
    .run(space);
  const response = await anon.post(changesPath, { fingerprintVersion: 1, watermark: base.watermark, baseline: baselineOf(base.entries) }, auth);
  expect(response.statusCode).toBe(409);
  expect(response.headers["retry-after"]).toBe("300");
  expect(mobileCatalogSnapshotOnlySchema.parse(response.json()).reason).toBe("projection_budget");
}, 120_000);

it("paces snapshots when a caller's private ancestor walk exceeds one million visits", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  const sqlite = app.db.$client;
  sqlite
    .prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000002)
      INSERT INTO pages (id, workspace_id, title, kind, parent_id)
      SELECT 'chain-' || i, ?, '', 'row', CASE WHEN i > 1 THEN 'chain-' || (i - 1) END FROM n
    `,
    )
    .run(f.outside);
  const leaf = await admin.createPage(f.outside, "Granted at the bottom of the private chain");
  sqlite.prepare("UPDATE pages SET parent_id = 'chain-1000002' WHERE id = ?").run(leaf);
  sqlite.prepare("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'viewer')").run(leaf, await f.guest.id());
  const response = await anon.post(
    changesPath,
    { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark: base.watermark, baseline: baselineOf(base.entries) },
    auth,
  );
  expect(response.statusCode).toBe(409);
  expect(response.headers["retry-after"]).toBe("300");
  expect(mobileCatalogSnapshotOnlySchema.parse(response.json()).reason).toBe("projection_budget");
}, 120_000);
