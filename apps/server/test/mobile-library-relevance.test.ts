import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileLibraryLinksPageSchema, type MobileLibraryLinksPage } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages, users } from "../src/db/schema.js";
import { createLibraryLinks } from "../src/mobile/library/links.js";
import { libraryLinkIndexer, pruneLibraryLinkJournal } from "../src/mobile/library/link-index.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1";
let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

const json = (r: LightMyRequestResponse, status = 200) => {
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const body = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});
const index = () => libraryLinkIndexer(app.db)(100_000, Infinity);
async function sessionByName(name: string) {
  await signInDevice(anon, admin, { deviceName: name });
  return app.db.$client.prepare<[string], string>("SELECT id FROM mobile_device_sessions WHERE device_name = ?").pluck().get(name)!;
}
const links = async (auth: ReturnType<typeof bearer>, cursor?: MobileLibraryLinksPage["cursor"], limit = 1) =>
  mobileLibraryLinksPageSchema.parse(json(await anon.post(prefix + "/library/links", { cursor, limit }, auth)));

async function drain(auth: ReturnType<typeof bearer>, cursor?: MobileLibraryLinksPage["cursor"], limit = 1) {
  let page = await links(auth, cursor, limit);
  const pages = [page];
  while (page.more) {
    expect(page.changes.length).toBeGreaterThan(0);
    pages.push((page = await links(auth, page.cursor, limit)));
  }
  return { cursor: page.cursor, requests: pages.length, changes: pages.flatMap((p) => p.changes), revalidating: pages.some((p) => p.revalidating) };
}

it("private edges leave snapshot and delta paging unchanged", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  await outsider.createPage(await outsider.personalWorkspace(), "Readable page with no links");
  const auth = await signIn(outsider);
  const empty = await drain(auth);
  expect(empty).toMatchObject({ requests: 1, changes: [] });

  const privateSpace = await catalogSpace(admin, "Private");
  const target = await admin.createPage(privateSpace, "Private target");
  for (let i = 0; i < 7; i++) {
    const source = await admin.createPage(privateSpace, `Private source ${i}`);
    app.db
      .update(pages)
      .set({ contentJson: body(target) })
      .where(eq(pages.id, source))
      .run();
  }
  index();
  const fresh = await signIn(outsider);
  const snapshot = await drain(fresh);
  expect(snapshot.changes).toEqual([]);
  expect(snapshot.requests).toBe(1);

  const extra = await admin.createPage(privateSpace, "Another private source");
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, extra))
    .run();
  const extra2 = await admin.createPage(privateSpace, "Yet another");
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, extra2))
    .run();
  index();
  const db = app.db.$client;
  const queries = vi.spyOn(Object.getPrototypeOf(db.prepare("SELECT 1")), "all");
  const delta = await drain(fresh, snapshot.cursor);
  const scopeQueries = queries.mock.contexts.map((context) => (context as { source?: string }).source ?? "");
  expect(scopeQueries.some((statement) => statement.includes("CROSS JOIN mobile_library_link_changes"))).toBe(false);
  expect(delta.changes).toEqual([]);
  expect(delta).toMatchObject({ requests: 1, revalidating: false, cursor: snapshot.cursor });
});

it("private trash leaves the completed link page and cursor unchanged", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  await outsider.createPage(await outsider.personalWorkspace(), "Readable page with no links");
  const privateSpace = await catalogSpace(admin, "Private");
  const target = await admin.createPage(privateSpace, "Private target");
  for (let i = 0; i < 5; i++) {
    const source = await admin.createPage(privateSpace, `Private source ${i}`);
    app.db
      .update(pages)
      .set({ contentJson: body(target) })
      .where(eq(pages.id, source))
      .run();
  }
  const victim = await admin.createPage(privateSpace, "Trashed later");
  index();
  const auth = await signIn(outsider);
  const first = await drain(auth);
  expect(first.changes).toEqual([]);
  const unchanged = async () => {
    const after = await drain(auth, first.cursor);
    expect(after).toEqual({ ...first, revalidating: false, requests: 1 });
  };
  json(await admin.delete(`/api/pages/${victim}`));
  await unchanged();
  const destination = await catalogSpace(admin, "Separate private space");
  json(await admin.post(`/api/pages/${target}/move`, { workspaceId: destination, parentId: null }));
  await unchanged();
  app.db.delete(pages).where(eq(pages.id, target)).run();
  await unchanged();
});

it("private trash leaves opted-in catalog changes byte-identical", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const victim = await admin.createPage(privateSpace, "Trashed later");
  const auth = await signIn(outsider);
  const snapshot = json(await anon.request("GET", prefix + "/catalog/snapshot?libraryMetadata=1", undefined, auth));
  const legacy = json(await anon.request("GET", prefix + "/catalog/snapshot", undefined, auth));
  const ask = (watermark: unknown, libraryMetadata?: 1) =>
    anon.post(prefix + "/catalog/changes", { watermark, fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, libraryMetadata }, auth);
  // Before: both say "no change".
  const before = await ask(snapshot.watermark, 1);
  expect(json(before).changes).toEqual([]);
  json(await admin.delete(`/api/pages/${victim}`));
  // Legacy projection: still "no change" (correctly scoped).
  expect(json(await ask(legacy.watermark)).changes).toEqual([]);
  const after = await ask(snapshot.watermark, 1);
  expect(after.statusCode).toBe(200);
  expect(after.body).toBe(before.body);
});

it("unrelated author renames leave a frozen snapshot and the metadata delta unchanged", async () => {
  const stranger = await catalogMember(app, admin, "Stranger");
  const ws = await admin.personalWorkspace();
  await admin.createPage(ws, "A");
  await admin.createPage(ws, "B");
  const auth = await signIn(admin);
  const first = json(await anon.request("GET", prefix + "/catalog/snapshot?limit=1&libraryMetadata=1", undefined, auth));
  expect(first.nextCursor).not.toBeNull();
  const next = () => anon.request("GET", prefix + `/catalog/snapshot?limit=1&libraryMetadata=1&cursor=${first.nextCursor}`, undefined, auth);
  const poll = () =>
    anon.post(prefix + "/catalog/changes", { watermark: first.watermark, fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, libraryMetadata: 1 }, auth);
  const before = await next();
  const idle = await poll();
  const statements = vi.spyOn(Object.getPrototypeOf(app.db.$client.prepare("SELECT 1")), "iterate");
  json(await stranger.patch("/api/auth/me", { name: "Renamed stranger" }));
  const after = await next();
  expect(after.statusCode).toBe(200);
  expect(after.body).toBe(before.body);
  expect((await poll()).body).toBe(idle.body);
  expect(statements.mock.contexts.some((context) => (context as { source?: string }).source?.includes("SELECT id, creator_name, editor_name"))).toBe(false);
});

it("removes an edge deleted from the index while a revalidation is pending (guards the cleanup walk)", async () => {
  const ws = await admin.personalWorkspace();
  const source = await admin.createPage(ws, "Source");
  const target = await admin.createPage(ws, "Target");
  const stable = await admin.createPage(ws, "Unchanged target");
  app.db
    .update(pages)
    .set({ contentJson: body(stable) })
    .where(eq(pages.id, target))
    .run();
  const unrelated = await admin.createPage(ws, "Unrelated");
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, source))
    .run();
  index();
  const auth = await signIn(admin);
  const first = await drain(auth, undefined, 256);
  const edge = first.changes.find((c) => c.op === "upsert" && c.link.source === source && c.link.target === target);
  expect(edge).toBeDefined();
  app.db.update(pages).set({ contentJson: body() }).where(eq(pages.id, source)).run();
  index();
  json(await admin.delete(`/api/pages/${unrelated}`));
  const after = await drain(auth, first.cursor, 256);
  expect(after.revalidating).toBe(true);
  expect(after.changes).toEqual([{ op: "remove", id: edge!.op === "upsert" ? edge!.link.id : "" }]);
});

it("flags a pending index and clears the flag when its work is drained", async () => {
  const ws = await admin.personalWorkspace();
  const source = await admin.createPage(ws, "Pending source");
  const target = await admin.createPage(ws, "Pending target");
  const user = app.db
    .select()
    .from(users)
    .where(eq(users.id, await admin.id()))
    .get()!;
  const stream = createLibraryLinks(app.db, app.config.appSecret);
  const sessionId = await sessionByName("Index readiness");
  const principal = () => ({ kind: "mobile" as const, user, sessionId, clientId: "" });
  // Make the first read in the same event-loop turn as the write, ahead of the worker.
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, source))
    .run();
  const initial = mobileLibraryLinksPageSchema.parse(stream.read(principal, { limit: 1 }));
  expect(initial).toMatchObject({ indexing: true, more: false, changes: [] });
  index();
  const complete = mobileLibraryLinksPageSchema.parse(stream.read(principal, { limit: 1, cursor: initial.cursor }));
  expect(complete.indexing).toBeUndefined();
  expect(complete.changes).toContainEqual(expect.objectContaining({ op: "upsert", link: expect.objectContaining({ source, target }) }));
});

it("uses the source's pruned position when continuing a link cursor", async () => {
  const ws = await admin.personalWorkspace();
  const source = await admin.createPage(ws, "Source before pruning");
  const target = await admin.createPage(ws, "Target before pruning");
  const auth = await signIn(admin);
  const first = await links(auth);
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, source))
    .run();
  index();
  pruneLibraryLinkJournal(app.db)(Date.now() + 31 * 60_000);
  const after = await links(auth, first.cursor);
  expect(after).toMatchObject({ revalidating: true, more: false, changes: [expect.objectContaining({ op: "upsert" })] });
});

it("paginates within the reserved replay bytes without evicting another stream", async () => {
  const ws = await admin.personalWorkspace();
  const source = await admin.createPage(ws, "Replay source");
  const targets = await Promise.all(["A", "B", "C", "D", "E"].map((title) => admin.createPage(ws, title)));
  app.db
    .update(pages)
    .set({ contentJson: body(...targets) })
    .where(eq(pages.id, source))
    .run();
  index();
  const user = app.db
    .select()
    .from(users)
    .where(eq(users.id, await admin.id()))
    .get()!;
  const stream = createLibraryLinks(app.db, app.config.appSecret, 6_000);
  const sessionA = await sessionByName("Byte cap A");
  const sessionB = await sessionByName("Byte cap B");
  const a = () => ({ kind: "mobile" as const, user, sessionId: sessionA, clientId: "" });
  const b = () => ({ kind: "mobile" as const, user, sessionId: sessionB, clientId: "" });
  const initialA = stream.read(a, { limit: 256 });
  expect(initialA.more).toBe(true);
  expect(initialA.changes.length).toBeGreaterThan(0);
  const nextA = stream.read(a, { cursor: initialA.cursor, limit: 256 });
  const initialB = stream.read(b, { limit: 256 });
  stream.read(b, { cursor: initialB.cursor, limit: 256 });
  expect(stream.read(a, { cursor: initialA.cursor, limit: 256 })).toEqual(nextA);
  const end = stream.read(a, { cursor: nextA.cursor, limit: 256 });
  expect(end.more).toBe(false);
  expect([...initialA.changes, ...nextA.changes, ...end.changes]).toHaveLength(targets.length);
});

it("keeps a frozen snapshot when a relevant creator grant leaves projected names the same", async () => {
  const author = await catalogMember(app, admin, "KnownAuthor");
  const visible = await admin.personalWorkspace();
  const page = await admin.createPage(visible, "Page by author");
  app.db
    .update(pages)
    .set({ createdBy: await author.id() })
    .where(eq(pages.id, page))
    .run();
  const auth = await signIn(admin);
  const first = json(await anon.request("GET", prefix + "/catalog/snapshot?limit=1&libraryMetadata=1", undefined, auth));
  const next = () => anon.request("GET", prefix + `/catalog/snapshot?limit=1&libraryMetadata=1&cursor=${first.nextCursor}`, undefined, auth);
  const before = await next();
  // Account grant event for an author that remains visible to the admin.
  app.db.$client.prepare("INSERT INTO mobile_catalog_changes(entity,entity_id) VALUES ('user_grants',?)").run(await author.id());
  const after = await next();
  expect(after.statusCode).toBe(200);
  expect(after.body).toBe(before.body);
});
