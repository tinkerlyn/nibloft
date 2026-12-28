import { compareMobileCatalogSiblings } from "@nibloft/shared";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  MOBILE_CLIENT_ID,
  mobileCatalogResetSchema,
  mobileCatalogSnapshotSchema,
  type MobileCatalogEntry,
  type MobileCatalogSnapshot,
  type PageSummary,
  type WorkspaceSummary,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { favorites, pages, pageVisits, users } from "../src/db/schema.js";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { accessLost } from "../src/mobile/catalog/projection.js";
import { createCatalogStore, SNAPSHOTS_PER_PROCESS } from "../src/mobile/catalog/store.js";
import { getPageMeta, placeAmongSiblings } from "../src/pages.js";
import { catalogFixture, catalogGuest, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PATH = "/api/mobile/v1/catalog/snapshot";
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

const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
type Headers = Awaited<ReturnType<typeof signIn>>;

async function request(headers: Headers, limit: number, cursor?: string | null) {
  return anon.request("GET", `${PATH}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, headers);
}

async function batch(headers: Headers, limit: number, cursor?: string | null): Promise<MobileCatalogSnapshot> {
  const response = await request(headers, limit, cursor);
  expect(response.headers["cache-control"]).toBe("no-store");
  return mobileCatalogSnapshotSchema.parse(ok(response));
}

async function finish(headers: Headers, first: MobileCatalogSnapshot, limit: number) {
  const records = [...first.entries];
  for (let cursor = first.nextCursor; cursor;) {
    const next = await batch(headers, limit, cursor);
    expect(next.watermark).toEqual(first.watermark);
    expect(next.nextCursor).not.toBe(cursor);
    records.push(...next.entries);
    cursor = next.nextCursor;
  }
  return records;
}

const typed = <T extends MobileCatalogEntry["type"]>(entries: MobileCatalogEntry[], type: T) =>
  entries.filter((entry): entry is Extract<MobileCatalogEntry, { type: T }> => entry.type === type);
const byOrder = <T extends { order: number }>(list: T[]) => list.sort((a, b) => a.order - b.order);

function siblingLists(pages: { id: string; parentId: string | null }[]) {
  const result: Record<string, string[]> = {};
  for (const p of pages) (result[p.parentId ?? "root"] ??= []).push(p.id);
  return result;
}

async function assertBrowserTree(browser: Client, catalog: ReturnType<typeof typed<"page">>, route: string) {
  const browserPages: PageSummary[] = ok(await browser.get(route)).pages;
  const ids = new Set(browserPages.map((p) => p.id));
  const orderFromBrowser = browserPages
    .sort((a, b) => a.position - b.position)
    .map((p) => ({ id: p.id, parentId: p.parentId && ids.has(p.parentId) ? p.parentId : null }));
  const siblingsByParent = new Map<string | null, typeof catalog>();
  for (const page of catalog) {
    const parent = page.tree!.parentId;
    if (!siblingsByParent.has(parent)) siblingsByParent.set(parent, []);
    siblingsByParent.get(parent)!.push(page);
  }
  const orderFromCatalog = [...siblingsByParent.values()].flatMap((siblings) =>
    siblings.sort(compareMobileCatalogSiblings).map((p) => ({ id: p.id, parentId: p.tree!.parentId })),
  );
  expect(siblingLists(orderFromCatalog)).toEqual(siblingLists(orderFromBrowser));
  for (const p of browserPages) {
    expect(catalog.find(({ id }) => id === p.id)).toMatchObject({
      workspaceId: p.workspaceId,
      kind: p.kind,
      pageType: p.pageType,
      icon: p.icon,
      title: p.title,
      position: p.position,
    });
  }
}

it("matches real workspace and shared trees, roles, favorite order and recent order for five caller types", async () => {
  const f = await catalogFixture(app, admin);
  for (const browser of [admin, f.editor, f.commenter, f.grouped, f.guest]) {
    const headers = await signIn(browser);
    const entries = await finish(headers, await batch(headers, 3), 4);
    const catalogPages = typed(entries, "page");
    const catalogSpaces = byOrder(typed(entries, "space")).map(({ id, name, kind, icon, role }) => ({ id, name, kind, icon, role }));
    const browserSpaces: WorkspaceSummary[] = ok(await browser.get("/api/workspaces")).workspaces;
    expect(catalogSpaces).toEqual(browserSpaces);
    for (const space of browserSpaces) {
      await assertBrowserTree(
        browser,
        catalogPages.filter((p) => p.tree?.section === "space" && p.workspaceId === space.id),
        `/api/workspaces/${space.id}/pages`,
      );
    }
    await assertBrowserTree(
      browser,
      catalogPages.filter((p) => p.tree?.section === "shared"),
      "/api/pages/shared",
    );
    const favorites = ok(await browser.get("/api/favorites")).pages as PageSummary[];
    const recent = ok(await browser.get("/api/recent?limit=12")).pages as (PageSummary & { visitedAt: string })[];
    expect(byOrder(typed(entries, "favorite")).map((e) => e.pageId)).toEqual(favorites.map((p) => p.id));
    expect(byOrder(typed(entries, "recent")).map((e) => ({ id: e.pageId, visitedAt: e.visitedAt }))).toEqual(
      recent.map(({ id, visitedAt }) => ({ id, visitedAt })),
    );
    const allowed = new Set(catalogPages.map((p) => p.id));
    for (const p of catalogPages) {
      const browserPage = ok(await browser.get(`/api/pages/${p.id}`)).page;
      expect(p.role).toBe(browserPage.role);
      expect(p.parentId).toBe(allowed.has(browserPage.parentId) ? browserPage.parentId : null);
    }
    const sidebar = typed(entries, "sidebar")[0]!;
    if (browser === admin) {
      const { page: capture } = ok(await browser.get("/api/inbox/target"));
      expect(sidebar).toEqual({
        type: "sidebar",
        hidden: ok(await browser.get("/api/auth/me")).user.sidebarHidden,
        homePageId: f.home,
        inboxPageId: null,
        captureTargetPageId: capture.id,
      });
      expect(catalogPages.find((p) => p.id === f.homeChild)).toMatchObject({ parentId: f.home, tree: null });
      for (const id of [f.row, f.rowChild]) expect(catalogPages.find((p) => p.id === id)).toMatchObject({ tree: null });
    }
    if (browser === f.grouped) {
      expect(catalogPages.find((p) => p.id === f.sharedRow)).toMatchObject({ kind: "row", parentId: null, tree: { section: "shared", parentId: null } });
      expect(JSON.stringify(entries)).not.toContain(f.outsideDatabase);
    }
    if (browser === f.guest) {
      expect([...allowed].sort()).toEqual([f.shared, f.child, f.childTwo].sort());
      expect(catalogPages.find((p) => p.id === f.shared)).toMatchObject({ role: "viewer", parentId: null });
      expect(JSON.stringify(entries)).not.toContain(f.hidden);
      expect(JSON.stringify(entries)).not.toContain("Hidden ancestor");
    }
    for (const forbidden of [f.trashed, f.underTrash, "CELL_BODY_SENTINEL", "internal-block"]) expect(JSON.stringify(entries)).not.toContain(forbidden);
  }
}, 60_000);

it("freezes all metadata and sidebar ordering across creation, moves, renames, trash, restore, deletion and reordering", async () => {
  const a = await admin.personalWorkspace();
  const b = await catalogSpace(admin, "Destination");
  const root = await admin.createPage(a, "Root");
  const moveInside = await admin.createPage(a, "Moving within");
  const moveAcross = await admin.createPage(a, "Moving across");
  const rename = await admin.createPage(a, "Before rename");
  const trash = await admin.createPage(a, "To trash");
  const remove = await admin.createPage(a, "To delete");
  const restore = await admin.createPage(a, "To restore");
  ok(await admin.delete(`/api/pages/${restore}`));
  ok(await admin.put(`/api/favorites/${rename}`, {}));
  const headers = await signIn(admin);
  const before = await batch(headers, 500);
  let page = await batch(headers, 1);
  expect(page.watermark).toEqual(before.watermark);
  const frozen = [...page.entries];
  let added = "";
  const mutations = [
    async () => {
      added = await admin.createPage(a, "New page");
    },
    async () => ok(await admin.post(`/api/pages/${moveInside}/move`, { parentId: root })),
    async () => ok(await admin.post(`/api/pages/${moveAcross}/move`, { parentId: null, workspaceId: b })),
    async () => ok(await admin.patch(`/api/pages/${rename}`, { title: "After rename" })),
    async () => {
      ok(await admin.delete(`/api/pages/${trash}`));
      ok(await admin.delete(`/api/pages/${remove}`));
    },
    async () => ok(await admin.post(`/api/pages/${restore}/restore`)),
    async () => ok(await admin.delete(`/api/pages/${remove}/permanent`)),
    async () => {
      ok(await admin.post(`/api/pages/${root}/move`, { parentId: null, index: 3 }));
      ok(await admin.post("/api/workspaces/order", { workspaceIds: [b, a] }));
      ok(await admin.delete(`/api/favorites/${rename}`));
    },
  ];
  for (const mutate of mutations) {
    expect(page.nextCursor).toBeTruthy();
    await mutate();
    page = await batch(headers, 1, page.nextCursor);
    expect(page.watermark).toEqual(before.watermark);
    frozen.push(...page.entries);
  }
  expect([...frozen.slice(0, -page.entries.length), ...(await finish(headers, page, 1))]).toEqual(before.entries);
  const after = await batch(headers, 500);
  const current = typed(after.entries, "page");
  expect(current.map((p) => p.id)).toEqual(expect.arrayContaining([added, restore]));
  expect(current.map((p) => p.id)).not.toContain(remove);
  expect(current.map((p) => p.id)).not.toContain(trash);
  expect(current.find((p) => p.id === moveAcross)?.workspaceId).toBe(b);
  expect(current.find((p) => p.id === moveInside)?.parentId).toBe(root);
  expect(current.find((p) => p.id === rename)?.title).toBe("After rename");
  expect(BigInt(after.watermark.seq)).toBeGreaterThan(BigInt(before.watermark.seq));
  expect(typed(after.entries, "favorite")).toEqual([]);
});

async function assertReset(headers: Headers, cursor: string | null, reason: "grants_changed" | "snapshot_unavailable" = "grants_changed") {
  expect(cursor).toBeTruthy();
  const response = await request(headers, 1, cursor);
  expect(response.statusCode).toBe(409);
  expect(mobileCatalogResetSchema.parse(response.json()).reason).toBe(reason);
  expect(response.headers["cache-control"]).toBe("no-store");
}

it("resets on a revoked or added share, including a revoke-and-regrant, and filters every stale reference", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const userId = await member.id();
  const space = await admin.personalWorkspace();
  const parent = await admin.createPage(space, "Hidden ancestor secret");
  const first = await admin.createPage(space, "Revoked page secret", parent);
  const second = await admin.createPage(space, "Eventually shared", parent);
  const share = (id: string) => admin.put(`/api/pages/${id}/shares`, { userId, role: "editor" });
  const unshare = (id: string) => admin.delete(`/api/pages/${id}/shares/${userId}`);
  ok(await share(first));
  ok(await member.put(`/api/favorites/${first}`, {}));
  ok(await member.put("/api/inbox/target", { target: { pageId: first } }));
  ok(await member.get(`/api/pages/${first}`));
  // These references are stale once the share is gone, including after a direct SQL import.
  app.db.update(users).set({ homePageId: first }).where(eq(users.id, userId)).run();
  const headers = await signIn(member);
  const firstSnapshot = await batch(headers, 1);
  ok(await unshare(first));
  await assertReset(headers, firstSnapshot.nextCursor);
  const fresh = await batch(headers, 500);
  for (const hidden of [parent, first, "Hidden ancestor secret", "Revoked page secret"]) expect(JSON.stringify(fresh)).not.toContain(hidden);
  expect(typed(fresh.entries, "favorite")).toEqual([]);
  expect(typed(fresh.entries, "recent")).toEqual([]);
  expect(typed(fresh.entries, "sidebar")[0]).toMatchObject({ homePageId: null, inboxPageId: null, captureTargetPageId: null });

  let cursor = (await batch(headers, 1)).nextCursor;
  ok(await share(second));
  await assertReset(headers, cursor);
  const added = await batch(headers, 1);
  cursor = added.nextCursor;
  expect(typed(await finish(headers, added, 500), "page")).toEqual([expect.objectContaining({ id: second, parentId: null })]);
  ok(await unshare(second));
  ok(await share(second));
  await assertReset(headers, cursor);
});

it("resets after direct workspace, group workspace and group membership changes", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const userId = await member.id();
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Readers" }));
  const direct = await catalogSpace(admin, "Direct");
  const grouped = await catalogSpace(admin, "Grouped");
  const directPage = await admin.createPage(direct, "Direct page");
  const groupPage = await admin.createPage(grouped, "Group page");
  ok(await admin.put(`/api/workspaces/${direct}/members`, { userId, role: "viewer" }));
  ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId }));
  ok(await admin.put(`/api/workspaces/${grouped}/groups`, { groupId: group.id, role: "viewer" }));
  const headers = await signIn(member);

  let cursor = (await batch(headers, 1)).nextCursor;
  ok(await admin.delete(`/api/workspaces/${direct}/members/${userId}`));
  await assertReset(headers, cursor);

  cursor = (await batch(headers, 1)).nextCursor;
  ok(await admin.put(`/api/workspaces/${grouped}/groups`, { groupId: group.id, role: "editor" }));
  await assertReset(headers, cursor);
  expect(typed((await batch(headers, 500)).entries, "page")).toEqual([expect.objectContaining({ id: groupPage, role: "full" })]);

  cursor = (await batch(headers, 1)).nextCursor;
  ok(await admin.delete(`/api/admin/groups/${group.id}/members/${userId}`));
  await assertReset(headers, cursor);
  const fresh = await batch(headers, 500);
  for (const hidden of [direct, grouped, directPage, groupPage]) expect(JSON.stringify(fresh)).not.toContain(hidden);
});

it("resets if a move or a deleted ancestor cuts off access to a surviving page", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const userId = await member.id();
  const a = await admin.personalWorkspace();
  const b = await catalogSpace(admin, "Private destination");
  const branch = await admin.createPage(a, "Branch");
  const move = await admin.createPage(a, "Moved page", branch);
  const orphan = await admin.createPage(a, "Orphaned child", branch);
  ok(await admin.put(`/api/pages/${branch}/shares`, { userId, role: "viewer" }));
  const headers = await signIn(member);
  let cursor = (await batch(headers, 1)).nextCursor;
  ok(await admin.post(`/api/pages/${move}/move`, { parentId: null, workspaceId: b }));
  await assertReset(headers, cursor);
  expect(JSON.stringify(await batch(headers, 500))).not.toContain(move);

  cursor = (await batch(headers, 1)).nextCursor;
  // Older databases can hold a page deleted without its descendants (by the retired desktop sync).
  app.db.delete(pages).where(eq(pages.id, branch)).run();
  await assertReset(headers, cursor);
  expect(JSON.stringify(await batch(headers, 500))).not.toContain(orphan);
});

it("expires disabled guests via session revocation and isolates cursors to their originating device", async () => {
  const space = await admin.personalWorkspace();
  const root = await admin.createPage(space, "Shared");
  await admin.createPage(space, "Shared child", root);
  const guest = await catalogGuest(app, admin, root);
  const tokens = await signInDevice(anon, guest);
  const guestHeaders = bearer(tokens.access_token);
  const cursor = (await batch(guestHeaders, 1)).nextCursor;
  await assertReset(await signIn(admin), cursor, "snapshot_unavailable");
  await assertReset(await signIn(guest), cursor, "snapshot_unavailable");
  expect((await request(guestHeaders, 1, cursor)).statusCode).toBe(200);
  const refreshed = ok(
    await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: tokens.refresh_token,
      refresh_request_id: randomBytes(32).toString("base64url"),
    }),
  );
  const refreshedHeaders = bearer(refreshed.access_token);
  expect((await request(refreshedHeaders, 1, cursor)).statusCode).toBe(200);
  ok(await admin.put("/api/admin/settings", { allowGuests: false }));
  const denied = await request(refreshedHeaders, 1, cursor);
  expect(denied.statusCode).toBe(401);
  expect(denied.json()).toMatchObject({ error: "session_revoked" });
  expect(denied.body).not.toContain(root);
});

it("validates the page size, requires a device, expires old snapshots and retains the exclusive journal boundary", async () => {
  const headers = await signIn(admin);
  const space = await admin.personalWorkspace();
  expect((await admin.get(PATH)).statusCode).toBe(401);
  expect((await request(headers, 501)).statusCode).toBe(400);
  expect((await request(headers, 0)).statusCode).toBe(400);
  expect((await request(headers, 1, "bad")).statusCode).toBe(400);
  const first = await batch(headers, 1);
  const through = app.db.$client.prepare("SELECT seq FROM mobile_catalog_clock").pluck().get();
  const id = await admin.createPage(space, "After the watermark");
  expect(app.db.$client.prepare("SELECT entity, entity_id FROM mobile_catalog_changes WHERE seq > ? ORDER BY seq").all(through)).toContainEqual({
    entity: "page",
    entity_id: id,
  });
  app.db.$client.prepare("UPDATE temp.mobile_catalog_snapshots SET expires_at = 0").run();
  await assertReset(headers, first.nextCursor, "snapshot_unavailable");
  expect((await batch(headers, 500)).watermark.incarnation).toBe(first.watermark.incarnation);
});

it("ignores another user's grant edits and uses the browser's newest 100 visit candidates before filtering", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const other = await catalogMember(app, admin, "Other");
  const userId = await member.id();
  const space = await admin.personalWorkspace();
  const visible = await member.createPage(await member.personalWorkspace(), "Previously visited");
  app.db
    .insert(pageVisits)
    .values({ userId, pageId: visible, visitedAt: new Date(1) })
    .run();
  const insert = app.db.$client.prepare("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, 'Hidden')");
  const visit = app.db.$client.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?)");
  const pin = app.db.insert(favorites).values({ userId, pageId: "hidden-0", position: 0 });
  for (let i = 0; i < 100; i++) {
    insert.run(`hidden-${i}`, space);
    visit.run(userId, `hidden-${i}`, 10 + i);
  }
  pin.run();
  const headers = await signIn(member);
  const snapshot = await batch(headers, 1);
  ok(await admin.put("/api/pages/hidden-0/shares", { userId: await other.id(), role: "viewer" }));
  const entries = await finish(headers, snapshot, 2);
  expect(typed(entries, "recent")).toEqual(ok(await member.get("/api/recent")).pages);
  expect(typed(entries, "favorite")).toEqual(ok(await member.get("/api/favorites")).pages);
  expect(JSON.stringify(entries)).not.toContain("hidden-");
});

it("accepts only issued cursor positions and keeps another account's live cursor when starts are refused", async () => {
  const space = await admin.personalWorkspace();
  for (let i = 0; i < 5; i++) await admin.createPage(space, `Page ${i}`);
  const headers = await signIn(admin);
  const first = await batch(headers, 2);
  const [id, ordinal, mac] = first.nextCursor!.split(".");
  for (const altered of [`${id}.1.${mac}`, `${id}.999999.${mac}`, `${"A".repeat(32)}.${ordinal}.${mac}`]) {
    const response = await request(headers, 2, altered);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_input" });
  }
  expect(await batch(headers, 1, first.nextCursor)).toMatchObject({ watermark: first.watermark, entries: [expect.any(Object)] });

  const other = await catalogMember(app, admin, "Other");
  const devices = [await signIn(other), await signIn(other), await signIn(other)];
  const otherFirst = await batch(devices[0]!, 1);
  const otherSpace = await other.personalWorkspace();
  for (let i = 1; i < 8; i++) {
    await other.createPage(otherSpace, `New revision ${i}`);
    await batch(devices[Math.floor(i / 3)]!, 1);
  }
  const refusedAccount = await request(devices[2]!, 1);
  expect(refusedAccount.statusCode).toBe(429);
  expect(refusedAccount.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
  // A fourth distinct snapshot on the first device replaces its oldest.
  await other.createPage(otherSpace, "One more revision");
  await batch(devices[0]!, 1);
  await assertReset(devices[0]!, otherFirst.nextCursor, "snapshot_unavailable");

  const capacityCaller = await signIn(await catalogMember(app, admin, "Capacity"));
  const sqlite = app.db.$client;
  const count = sqlite.prepare<[], number>("SELECT count(*) FROM temp.mobile_catalog_snapshots").pluck().get()!;
  const seed = sqlite.prepare(`
    INSERT INTO temp.mobile_catalog_snapshots(id, user_id, session_id, expires_at, incarnation, seq, checked_through)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (let i = count; i < SNAPSHOTS_PER_PROCESS; i++) {
    seed.run(`fixture-${i}`, `other-${i}`, `device-${i}`, Date.now() + 60_000, first.watermark.incarnation, first.watermark.seq, first.watermark.seq);
  }
  const refusedGlobal = await request(capacityCaller, 1);
  expect(refusedGlobal.statusCode).toBe(429);
  expect(Number(refusedGlobal.headers["retry-after"])).toBeGreaterThan(0);
  expect(Number(refusedGlobal.headers["retry-after"])).toBeLessThanOrEqual(60);
  expect(typed(await finish(headers, first, 2), "page")).toHaveLength(5);
  sqlite.prepare("UPDATE temp.mobile_catalog_snapshots SET expires_at = 0 WHERE id LIKE 'fixture-%'").run();
  expect((await request(capacityCaller, 1)).statusCode).toBe(200);
});

it("reauthorizes only when a live dependency moves, including ancestors acquired after a harmless move", async () => {
  const space = await admin.personalWorkspace();
  const privateSpace = await catalogSpace(admin, "Private");
  const member = await catalogMember(app, admin, "Member");
  const user = app.db
    .select()
    .from(users)
    .where(eq(users.id, await member.id()))
    .get()!;
  const hidden = await admin.createPage(space, "Hidden");
  const grant = await admin.createPage(space, "Grant", hidden);
  const moving = await admin.createPage(space, "Moving", grant);
  const unrelated = await admin.createPage(privateSpace, "Unrelated");
  const extra = await admin.createPage(privateSpace, "Other root");
  ok(await admin.put(`/api/pages/${grant}/shares`, { userId: user.id, role: "editor" }));

  const sqlite = app.db.$client;
  const prepare = sqlite.prepare.bind(sqlite);
  let rechecked = 0;
  const instrument = vi.spyOn(sqlite, "prepare").mockImplementation((source: string) => {
    const statement = prepare(source);
    if (source === accessLost) {
      const get = statement.get.bind(statement);
      vi.spyOn(statement, "get").mockImplementation((...params) => {
        rechecked++;
        return get(...params);
      });
    }
    return statement;
  });
  const reader = createCatalogStore(app.db, app.config.appSecret);
  instrument.mockRestore();
  const principal = () => ({ kind: "mobile" as const, user, sessionId: "test-device", clientId: "test" });
  const first = reader.read(principal, 1);
  if (!("nextCursor" in first)) throw new Error("Missing snapshot cursor");
  expect(first.nextCursor).toBeTruthy();
  sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(extra, unrelated);
  expect(reader.read(principal, 1, first.nextCursor!)).toHaveProperty("entries");
  expect(rechecked).toBe(0);

  const intermediate = await admin.createPage(space, "New ancestor", grant);
  sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(intermediate, moving);
  expect(reader.read(principal, 1, first.nextCursor!)).toHaveProperty("entries");
  expect(rechecked).toBe(1);

  sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(hidden, intermediate);
  expect(reader.read(principal, 1, first.nextCursor!)).toEqual({ reset: "grants_changed" });
  expect(rechecked).toBe(2);
});

it("journals a 1,000-sibling reorder once and preserves ordinary row deletion edges", async () => {
  const space = await admin.personalWorkspace();
  const parent = await admin.createPage(space, "Parent");
  const database = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Database" })).database.id;
  const sqlite = app.db.$client;
  const seed = sqlite.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, kind, position) VALUES (?, ?, ?, 'Fixture', ?, ?)");
  const head = () => sqlite.prepare<[], number>("SELECT max(seq) FROM mobile_catalog_changes").pluck().get()!;
  const eventsAfter = (seq: number) =>
    sqlite.prepare("SELECT entity, entity_id, scope_id, parent_id FROM mobile_catalog_changes WHERE seq > ? ORDER BY seq").all(seq);
  sqlite.transaction(() => {
    for (let i = 0; i < 1000; i++) seed.run(`sib-${i}`, space, parent, "page", i);
  })();
  let before = head();
  ok(await admin.post("/api/pages/sib-999/move", { parentId: parent, index: 0 }));
  expect(eventsAfter(before)).toEqual([{ entity: "children_order", entity_id: parent, scope_id: space, parent_id: parent }]);
  expect(sqlite.prepare("SELECT id FROM pages WHERE parent_id = ? ORDER BY position LIMIT 1").pluck().get(parent)).toBe("sib-999");

  before = head();
  expect(() =>
    app.db.transaction((tx) => {
      placeAmongSiblings(tx, getPageMeta(tx, "sib-999")!, 500);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(eventsAfter(before)).toEqual([]);

  catalogReorder(app.db, () => {
    sqlite.exec("UPDATE pages SET position = position + 10 WHERE id IN ('sib-0', 'sib-1')");
    sqlite.prepare("UPDATE pages SET position = position + 10 WHERE id IN (?, ?)").run(parent, database);
  });
  expect(eventsAfter(before)).toEqual([
    { entity: "children_order", entity_id: parent, scope_id: space, parent_id: parent },
    { entity: "children_order", entity_id: space, scope_id: space, parent_id: null },
  ]);
  before = head();

  sqlite.transaction(() => {
    for (let i = 0; i < 1000; i++) seed.run(`ordinary-row-${i}`, space, database, "row", i);
    sqlite.exec("UPDATE pages SET title = 'Unreferenced' WHERE id LIKE 'ordinary-row-%'");
    sqlite.exec("DELETE FROM pages WHERE id = 'ordinary-row-999'");
  })();
  expect(eventsAfter(before)).toEqual([{ entity: "page_delete", entity_id: "ordinary-row-999", scope_id: space, parent_id: database }]);
  expect(sqlite.prepare("SELECT structural FROM mobile_catalog_changes WHERE entity_id = 'ordinary-row-999'").pluck().get()).toBe(0);
  ok(await admin.put("/api/favorites/ordinary-row-0", {}));
  before = head();
  sqlite.exec("UPDATE pages SET title = 'Referenced' WHERE id = 'ordinary-row-0'");
  expect(eventsAfter(before)).toEqual([{ entity: "page", entity_id: "ordinary-row-0", scope_id: space, parent_id: database }]);
});

it("reauthorizes a frozen referenced row even if its last reference is removed before it moves", async () => {
  const member = await catalogMember(app, admin, "Member");
  const space = await catalogSpace(admin, "Visible");
  const privateSpace = await catalogSpace(admin, "Private");
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "viewer" }));
  const dbId = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Visible database" })).database.id;
  const hiddenDb = ok(await admin.post("/api/databases", { workspaceId: privateSpace, parentId: null, title: "Hidden database" })).database.id;
  const row = ok(await admin.post(`/api/databases/${dbId}/rows`, { values: {} })).row.id;
  ok(await member.put(`/api/favorites/${row}`, {}));
  const headers = await signIn(member);
  const first = await batch(headers, 1);
  expect(typed(await finish(headers, first, 1), "page").some((page) => page.id === row)).toBe(true);
  ok(await member.delete(`/api/favorites/${row}`));
  expect(typed(await finish(headers, first, 1), "page").some((page) => page.id === row)).toBe(true);
  const sqlite = app.db.$client;
  const last = sqlite.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get();
  sqlite.prepare("UPDATE pages SET workspace_id = ?, parent_id = ? WHERE id = ?").run(privateSpace, hiddenDb, row);
  expect(sqlite.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get()).toBe(last);
  await assertReset(headers, first.nextCursor);
  expect((await member.get(`/api/pages/${row}`)).statusCode).toBe(404);
});

it("keeps a frozen snapshot after unrelated pruning and still detects a pruned revoke-and-regrant", async () => {
  const f = await catalogFixture(app, admin);
  const headers = await signIn(f.guest);
  const userId = await f.guest.id();
  const first = await batch(headers, 1);
  const expected = await batch(headers, 1, first.nextCursor);
  const sqlite = app.db.$client;
  const prune = sqlite.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201000)
    INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, structural) SELECT 'page', ?, ?, 0 FROM n
  `);
  const through = sqlite.prepare<[], string>("SELECT seq FROM mobile_catalog_clock").pluck().get()!;
  prune.run(f.hidden, f.outside);
  const stats = sqlite.prepare<[], { floor: number; n: number }>("SELECT min(seq) - 1 AS floor, count(*) AS n FROM mobile_catalog_changes").get()!;
  expect(BigInt(stats.floor)).toBeGreaterThan(BigInt(through));
  expect(stats.n).toBeGreaterThanOrEqual(200_000);
  expect(stats.n).toBeLessThan(201_000);
  expect(await batch(headers, 1, first.nextCursor)).toEqual(expected);
  ok(await admin.delete(`/api/pages/${f.shared}/shares/${userId}`));
  ok(await admin.put(`/api/pages/${f.shared}/shares`, { userId, role: "viewer" }));
  prune.run(f.hidden, f.outside);
  await assertReset(headers, first.nextCursor);
});

it.each(["lifecycle", "hierarchy"] as const)("reauthorizes snapshot %s after the relevant journal entry is pruned", async (mode) => {
  const reader = await catalogMember(app, admin, "Reader");
  const space = await reader.personalWorkspace();
  const hidden = await admin.personalWorkspace();
  const id = await reader.createPage(space, "Frozen page");
  const auth = await signIn(reader);
  const query = `?limit=1${mode === "lifecycle" ? "&sidebarVersion=1" : ""}`;
  const first = mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", PATH + query, undefined, auth)));
  expect(first.nextCursor).toBeTruthy();
  const sqlite = app.db.$client;
  if (mode === "lifecycle") sqlite.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), id);
  else sqlite.prepare("UPDATE pages SET workspace_id = ?, parent_id = NULL WHERE id = ?").run(hidden, id);
  sqlite.exec(`INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('recent', 'ambient'), ('recent', 'ambient');
    DELETE FROM mobile_catalog_changes WHERE seq < (SELECT max(seq) FROM mobile_catalog_changes)`);
  const next = await anon.request("GET", `${PATH}${query}&cursor=${first.nextCursor}`, undefined, auth);
  expect(next.statusCode).toBe(409);
  expect(next.json()).toMatchObject({ reason: "grants_changed" });
});
