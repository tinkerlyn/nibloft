import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { mobileCatalogSnapshotSchema, type MobileCatalogEntry, type PageSummary, type WorkspaceSummary } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pages, users } from "../src/db/schema.js";
import { catalogFixture, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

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

async function snapshot(browser: Client) {
  const headers = bearer((await signInDevice(anon, browser)).access_token);
  const entries: MobileCatalogEntry[] = [];
  let cursor: string | null = null;
  do {
    const res = await anon.request("GET", `${PATH}?limit=7${cursor ? `&cursor=${cursor}` : ""}`, undefined, headers);
    const body = mobileCatalogSnapshotSchema.parse(ok(res));
    entries.push(...body.entries);
    cursor = body.nextCursor;
  } while (cursor);
  return entries;
}

it("matches browser visibility for every page and eight callers, with only referenced row frames", async () => {
  const f = await catalogFixture(app, admin);
  // Extra callers and structure.
  const viewer = await catalogMember(app, admin, "Viewer");
  ok(await admin.put(`/api/workspaces/${f.team}/members`, { userId: await viewer.id(), role: "viewer" }));
  const outsider = await catalogMember(app, admin, "Outsider");
  const owner2 = await catalogMember(app, admin, "Ownertwo");
  const { workspace: private2 } = ok(await owner2.post("/api/workspaces", { name: "Private two" }));
  const p2root = await owner2.createPage(private2.id, "P2 secret root");
  const p2mid = await owner2.createPage(private2.id, "P2 secret mid", p2root);
  const p2deep = await owner2.createPage(private2.id, "P2 deep shared", p2mid);
  const p2deepChild = await owner2.createPage(private2.id, "P2 deep child", p2deep);
  ok(await owner2.put(`/api/pages/${p2deep}/shares`, { userId: await outsider.id(), role: "commenter" }));
  // Outsider favorites an ancestor it cannot see (inserted directly: the route refuses it) and a visible page.
  app.db.$client.prepare("INSERT INTO favorites (user_id, page_id, position, created_at) VALUES (?, ?, 0, 1)").run(await outsider.id(), p2root);
  ok(await outsider.put(`/api/favorites/${p2deepChild}`, {}));
  // A row that appears through each of the browser reference sources, plus an ordinary and a trashed row.
  const row = async (title: string): Promise<string> => {
    const id = ok(await admin.post(`/api/databases/${f.database}/rows`, { values: {} })).row.id;
    ok(await admin.patch(`/api/pages/${id}`, { title }));
    return id;
  };
  const ordinary = await row("Ordinary database row");
  const recent = await row("Recent row");
  const capture = await row("Capture row");
  const home = await row("Home row");
  const direct = await row("Directly shared row");
  const memberShare = await row("Shared with a member");
  ok(await viewer.get(`/api/pages/${recent}`));
  ok(await f.editor.put("/api/inbox/target", { target: { pageId: capture } }));
  app.db
    .update(users)
    .set({ homePageId: home })
    .where(eq(users.id, await f.commenter.id()))
    .run();
  expect(ok(await f.commenter.get("/api/home")).pageId).toBe(home);
  ok(await admin.put(`/api/pages/${direct}/shares`, { userId: await f.guest.id(), role: "viewer" }));
  ok(await admin.put(`/api/pages/${memberShare}/shares`, { userId: await viewer.id(), role: "viewer" }));
  // A stale personal reference cannot grant reach.
  app.db.$client.prepare("INSERT INTO favorites (user_id, page_id, position) VALUES (?, ?, 1)").run(await outsider.id(), ordinary);
  app.db.$client.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, 1)").run(await outsider.id(), capture);
  expect((await outsider.get(`/api/pages/${capture}`)).statusCode).toBe(404);

  // Template, locked page, block with a child, trashed row.
  const template = await admin.createPage(f.team, "A template");
  ok(await admin.patch(`/api/pages/${template}`, { template: true }));
  const locked = await admin.createPage(f.team, "A locked page");
  ok(await admin.patch(`/api/pages/${locked}`, { locked: true }));
  app.db.insert(pages).values({ id: "block-child", workspaceId: f.team, parentId: "internal-block", title: "Under block" }).run();
  const row2 = ok(await admin.post(`/api/databases/${f.database}/rows`, { values: {} })).row.id;
  ok(await admin.delete(`/api/pages/${row2}`));

  const callers: [string, Client][] = [
    ["admin-owner", admin],
    ["editor", f.editor],
    ["commenter", f.commenter],
    ["viewer", viewer],
    ["group-only", f.grouped],
    ["guest", f.guest],
    ["share-outside-membership", outsider],
    ["space-owner-not-admin", owner2],
  ];
  const allIds = app.db.select({ id: pages.id, kind: pages.kind, title: pages.title }).from(pages).all();
  for (const [name, browser] of callers) {
    // Capture the browser's references themselves before reading every page (which records new visits).
    const favorites = ok(await browser.get("/api/favorites")).pages.map((p: PageSummary) => p.id);
    const recents = ok(await browser.get("/api/recent?limit=12")).pages.map((p: PageSummary) => p.id);
    const shared = ok(await browser.get("/api/pages/shared")).pages as (PageSummary & { shared: boolean })[];
    const captureTarget = browser === f.guest ? null : ok(await browser.get("/api/inbox/target")).page?.id;
    const refs = new Set([...favorites, ...recents, ...shared.filter((p) => p.shared).map((p) => p.id), captureTarget]);
    if (browser === f.commenter) refs.add(home);
    if (browser === viewer) refs.add(memberShare);
    const entries = await snapshot(browser);
    const json = JSON.stringify(entries);
    const catalogPages = entries.filter((e): e is Extract<MobileCatalogEntry, { type: "page" }> => e.type === "page");
    const readable = new Map<string, { role: string; parentId: string | null }>();
    // GET /api/pages/:id records visits; recents were read above already.
    for (const p of allIds) {
      const res = await browser.get(`/api/pages/${p.id}`);
      if (res.statusCode === 200) readable.set(p.id, res.json().page);
    }
    const browserSet = allIds
      .filter((p) => readable.has(p.id) && p.kind !== "block" && (p.kind !== "row" || refs.has(p.id)))
      .map((p) => p.id)
      .sort();
    const browserRows = allIds
      .filter((p) => p.kind === "row" && readable.has(p.id) && refs.has(p.id))
      .map((p) => p.id)
      .sort();
    expect(
      catalogPages
        .filter((p) => p.kind === "row")
        .map((p) => p.id)
        .sort(),
      name,
    ).toEqual(browserRows);
    expect(json, name).not.toContain(ordinary);
    const catalogSet = catalogPages.map((p) => p.id).sort();
    const missing = browserSet.filter((id) => !catalogSet.includes(id));
    const extra = catalogSet.filter((id) => !readable.has(id));
    const roleDiff = catalogPages.filter((p) => readable.get(p.id)?.role !== p.role).map((p) => p.id);
    const parentLeak = catalogPages
      .filter((p) => {
        const parent = readable.get(p.id)?.parentId;
        return p.parentId !== (parent && catalogSet.includes(parent) ? parent : null);
      })
      .map((p) => p.id);
    // No id or title of an unreadable page anywhere in the JSON.
    const leaked = allIds.filter(
      (p) => !readable.has(p.id) && p.kind !== "block" && (json.includes(`"${p.id}"`) || (p.title.length > 0 && json.includes(JSON.stringify(p.title)))),
    );
    const browserSpaces: WorkspaceSummary[] = ok(await browser.get("/api/workspaces")).workspaces;
    const catalogSpaces = entries
      .filter((e) => e.type === "space")
      .map((e) => (e as { id: string }).id)
      .sort();
    const catalogFavorites = entries
      .filter((e): e is Extract<MobileCatalogEntry, { type: "favorite" }> => e.type === "favorite")
      .sort((a, b) => a.order - b.order)
      .map((e) => e.pageId);
    expect({ name, missing, extra, roleDiff, parentLeak, leaked }).toEqual({ name, missing: [], extra: [], roleDiff: [], parentLeak: [], leaked: [] });
    expect(catalogSpaces).toEqual(browserSpaces.map((s) => s.id).sort());
    expect(catalogFavorites).toEqual(favorites);
    expect(
      entries
        .filter((e) => e.type === "recent")
        .sort((a, b) => a.order - b.order)
        .map((e) => e.pageId),
    ).toEqual(recents);
    if (name === "space-owner-not-admin") expect(json).not.toContain(f.team);
    if (name === "admin-owner") {
      expect(json).not.toContain(private2.id);
      expect(json).not.toContain("P2 secret");
    }
  }
}, 30_000);
