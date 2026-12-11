import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileLibraryLinksPageSchema, type MobileLibraryLinksPage } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { libraryMetadataPublisher } from "../src/mobile/library/metadata.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1";
let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  // Drain the index explicitly so a pending-queue observation cannot race the background worker.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  await app.close();
  vi.useRealTimers();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

const json = (r: LightMyRequestResponse, status = 200) => {
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
type Auth = ReturnType<typeof bearer>;
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const body = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});
const index = () => libraryLinkIndexer(app.db)(100_000, Infinity);
const setBody = (id: string, ...targets: string[]) =>
  app.db
    .update(pages)
    .set({ contentJson: body(...targets) })
    .where(eq(pages.id, id))
    .run();
const raw = (auth: Auth, cursor?: MobileLibraryLinksPage["cursor"], limit = 256) => anon.post(prefix + "/library/links", { cursor, limit }, auth);
const links = async (auth: Auth, cursor?: MobileLibraryLinksPage["cursor"], limit = 256) =>
  mobileLibraryLinksPageSchema.parse(json(await raw(auth, cursor, limit)));
async function drain(auth: Auth, cursor?: MobileLibraryLinksPage["cursor"]) {
  const wire: { status: number; body: string; bytes: number }[] = [];
  const read = async (position: typeof cursor) => {
    const response = await raw(auth, position);
    wire.push({ status: response.statusCode, body: response.body, bytes: Buffer.byteLength(response.body) });
    return mobileLibraryLinksPageSchema.parse(json(response));
  };
  let page = await read(cursor);
  const all = [page];
  while (page.more) {
    expect(page.changes.length).toBeGreaterThan(0);
    all.push((page = await read(page.cursor)));
  }
  return {
    last: page,
    requests: all.length,
    changes: all.flatMap((p) => p.changes),
    revalidating: all.some((p) => p.revalidating),
    indexing: all.some((p) => p.indexing),
    wire,
  };
}
const observe = (d: Awaited<ReturnType<typeof drain>>) => ({
  requests: d.requests,
  changes: d.changes.length,
  revalidating: d.revalidating,
  indexing: d.indexing,
  cursor: d.last.cursor.position,
});

const readerScopes = ["no access", "one shared page", "one space among many"] as const;
async function readerScope(scope: (typeof readerScopes)[number]) {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const secret = await admin.createPage(privateSpace, "Secret");
  let visible: string | undefined;
  if (scope === "one shared page") {
    visible = await admin.createPage(privateSpace, "Shared", secret);
    json(await admin.put(`/api/pages/${visible}/shares`, { userId: await outsider.id(), role: "viewer" }));
  }
  if (scope === "one space among many") {
    const mine = await catalogSpace(admin, "Mine");
    await catalogSpace(admin, "Another private space");
    json(await admin.put(`/api/workspaces/${mine}/members`, { userId: await outsider.id(), role: "editor" }));
    visible = await admin.createPage(mine, "Readable");
    setBody(visible, await admin.createPage(mine, "Target"));
  }
  return { auth: await signIn(outsider), secret, visible };
}

it.each(readerScopes)("keeps every link observable unchanged while private work is queued for a reader with %s", async (scope) => {
  const { auth, secret, visible } = await readerScope(scope);
  index();
  const first = await drain(auth);
  const quiet = await drain(auth, first.last.cursor);
  expect(observe(quiet)).toEqual({ requests: 1, changes: 0, revalidating: false, indexing: false, cursor: first.last.cursor.position });
  setBody(secret, visible ?? secret);
  expect(app.db.$client.prepare("SELECT 1 FROM mobile_library_link_work WHERE page_id = ?").get(secret)).toBeDefined();
  const noisy = await drain(auth, first.last.cursor);
  expect(noisy).toEqual(quiet);
  index();
  expect(await drain(auth, first.last.cursor)).toEqual(quiet);
  if (visible) {
    setBody(visible, visible);
    expect((await drain(auth, first.last.cursor)).indexing).toBe(true);
  }
});

it.each(["page", "database row"])("keeps the cursor unchanged when an unreadable %s sibling is created", async (kind) => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const parent =
    kind === "page"
      ? await admin.createPage(privateSpace, "Unreadable parent")
      : json(await admin.post("/api/databases", { workspaceId: privateSpace, title: "Unreadable database" })).database.id;
  const child = async (title: string) =>
    kind === "page"
      ? admin.createPage(privateSpace, title, parent)
      : (json(await admin.post(`/api/databases/${parent}/rows`, { values: {} })).row.id as string);
  const shared = await child("Shared");
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  const quiet = await drain(auth, first.last.cursor);
  expect(observe(quiet)).toEqual({ requests: 1, changes: 0, revalidating: false, indexing: false, cursor: first.last.cursor.position });
  await child("Unreadable sibling");
  index();
  const after = await drain(auth, first.last.cursor);
  expect(after).toEqual(quiet);
});

it("keeps the cursor unchanged when an unreadable page is moved under the unreadable parent", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const parent = await admin.createPage(privateSpace, "Unreadable parent");
  const shared = await admin.createPage(privateSpace, "Shared", parent);
  const elsewhere = await admin.createPage(privateSpace, "Elsewhere");
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  const quiet = await drain(auth, first.last.cursor);
  json(await admin.post(`/api/pages/${elsewhere}/move`, { workspaceId: privateSpace, parentId: parent }));
  index();
  const after = await drain(auth, first.last.cursor);
  expect(after).toEqual(quiet);
});

it("revalidates when an unreadable ancestor itself moves or is trashed", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const space = await catalogSpace(admin, "Private");
  const oldRoot = await admin.createPage(space, "Old root");
  const ancestor = await admin.createPage(space, "Unreadable ancestor", oldRoot);
  const shared = await admin.createPage(space, "Shared", ancestor);
  const child = await admin.createPage(space, "Readable child", shared);
  setBody(shared, child);
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  expect(first.changes).toContainEqual(expect.objectContaining({ op: "upsert", link: expect.objectContaining({ source: shared, target: child }) }));
  json(await admin.post(`/api/pages/${ancestor}/move`, { workspaceId: space, parentId: null }));
  const moved = await drain(auth, first.last.cursor);
  expect(moved.revalidating).toBe(true);
  json(await admin.delete(`/api/pages/${ancestor}`));
  const trashed = await drain(auth, moved.last.cursor);
  expect(trashed.revalidating).toBe(true);
  expect(trashed.changes).toContainEqual(expect.objectContaining({ op: "remove" }));
});

it("keeps private edits, links and trash elsewhere invisible to a single-page reader", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const parent = await admin.createPage(privateSpace, "Unreadable parent");
  const shared = await admin.createPage(privateSpace, "Shared", parent);
  const other = await admin.createPage(privateSpace, "Other");
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  setBody(other, shared, parent); // a backlink to the shared page from an unreadable source
  setBody(parent, shared); // the unreadable parent links to the shared page
  index();
  json(await admin.delete(`/api/pages/${other}`));
  index();
  const after = await drain(auth, first.last.cursor);
  expect(observe(after)).toEqual({ requests: 1, changes: 0, revalidating: false, indexing: false, cursor: first.last.cursor.position });
});

it("keeps another space's structural activity invisible to a space member", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const mine = await catalogSpace(admin, "Mine");
  json(await admin.put(`/api/workspaces/${mine}/members`, { userId: await outsider.id(), role: "editor" }));
  const a = await admin.createPage(mine, "A");
  const b = await admin.createPage(mine, "B");
  setBody(a, b);
  const privateSpace = await catalogSpace(admin, "Private");
  const p = await admin.createPage(privateSpace, "P");
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  expect(first.changes.length).toBeGreaterThan(0);
  const q = await admin.createPage(privateSpace, "Q", p);
  setBody(p, q);
  json(await admin.post(`/api/pages/${q}/move`, { workspaceId: privateSpace, parentId: null }));
  json(await admin.delete(`/api/pages/${q}`));
  await catalogSpace(admin, "Another private");
  json(await admin.patch("/api/auth/me", { name: "Renamed admin" }));
  index();
  const after = await drain(auth, first.last.cursor);
  expect(observe(after)).toEqual({ requests: 1, changes: 0, revalidating: false, indexing: false, cursor: first.last.cursor.position });
});

it("revoke: edges are removed, cached replay re-authorises, later activity on the revoked page is invisible", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const shared = await admin.createPage(privateSpace, "Shared");
  const child = await admin.createPage(privateSpace, "Child", shared);
  setBody(shared, child);
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const start = await links(auth, undefined, 1);
  expect(start.more).toBe(true);
  const second = await links(auth, start.cursor, 1); // cached against start.cursor
  json(await admin.delete(`/api/pages/${shared}/shares/${await outsider.id()}`));
  const replay = await raw(auth, start.cursor, 1);
  expect(replay.statusCode).toBe(409);
  expect(replay.json()).toMatchObject({ error: "library_links_reset" });
  // Fresh stream after revoke: nothing. Later activity on the formerly shared page stays invisible.
  const fresh = await signIn(outsider);
  const empty = await drain(fresh);
  expect(empty.changes).toEqual([]);
  const grand = await admin.createPage(privateSpace, "Grandchild", shared);
  setBody(shared, child, grand);
  index();
  expect(observe(await drain(fresh, empty.last.cursor))).toEqual({
    requests: 1,
    changes: 0,
    revalidating: false,
    indexing: false,
    cursor: empty.last.cursor.position,
  });
  void second;
});

it("revoke within a live stream sends removals for every delivered edge", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const shared = await admin.createPage(privateSpace, "Shared");
  const child = await admin.createPage(privateSpace, "Child", shared);
  setBody(shared, child);
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  const delivered = first.changes.flatMap((c) => (c.op === "upsert" ? [c.link.id] : []));
  expect(delivered.length).toBeGreaterThan(0);
  json(await admin.delete(`/api/pages/${shared}/shares/${await outsider.id()}`));
  const after = await drain(auth, first.last.cursor);
  expect(after.revalidating).toBe(true);
  expect(after.changes.flatMap((c) => (c.op === "remove" ? [c.id] : [])).sort()).toEqual(delivered.sort());
});

it.each(readerScopes)("keeps the catalog watermark seq and response bytes unchanged for a reader with %s", async (scope) => {
  const { auth, secret } = await readerScope(scope);
  const snapshot = (session: Auth, opted = false) =>
    anon.request("GET", prefix + "/catalog/snapshot" + (opted ? "?libraryMetadata=1" : ""), undefined, session);
  const flush = () => libraryMetadataPublisher(app.db)(Date.now() + 120_000);
  const save = (n: number) =>
    app.db
      .update(pages)
      .set({ contentJson: body(), updatedAt: new Date(Date.now() + n * 1000) })
      .where(eq(pages.id, secret))
      .run();
  const unchanged = (before: LightMyRequestResponse, after: LightMyRequestResponse) => {
    expect(json(after).watermark.seq).toBe(json(before).watermark.seq);
    expect(after.body).toBe(before.body);
  };

  const before = await snapshot(auth);
  save(1);
  expect(flush()).toBeGreaterThan(0);
  unchanged(before, await snapshot(auth));

  const opted = await snapshot(auth, true);
  const poll = () =>
    anon.post(
      prefix + "/catalog/changes",
      {
        watermark: json(opted).watermark,
        fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
        libraryMetadata: 1,
      },
      auth,
    );
  const quiet = await poll();
  expect(json(quiet).changes).toEqual([]);
  save(2);
  expect(flush()).toBeGreaterThan(0);
  unchanged(opted, await snapshot(auth, true));
  unchanged(quiet, await poll());

  const admins = await signIn(admin);
  const page = (result: LightMyRequestResponse) => json(result).entries.find((entry: { id?: string }) => entry.id === secret);
  expect(page(await snapshot(admins, true)).library.updatedAt).toBe(app.db.select().from(pages).where(eq(pages.id, secret)).get()!.updatedAt.toISOString());
  unchanged(before, await snapshot(auth));
  save(3);
  expect(flush()).toBeGreaterThan(0);
  unchanged(before, await snapshot(auth));
  unchanged(opted, await snapshot(auth, true));
  unchanged(quiet, await poll());
});

it.each(["revoked_at", "expires_at", "absolute_expires_at"])("releases stream slots at sign-in when sessions end through %s", async (column) => {
  const member = await catalogMember(app, admin, "Churn");
  for (let i = 0; i < 3; i++) json(await raw(await signIn(member)));
  expect((await raw(await signIn(member))).statusCode).toBe(429);
  app.db.$client.prepare(`UPDATE mobile_device_sessions SET ${column} = ?`).run(Date.now() - 1);
  const fresh = await signIn(member);
  expect(await links(fresh)).toMatchObject({ more: false, revalidating: false, changes: [] });
});
