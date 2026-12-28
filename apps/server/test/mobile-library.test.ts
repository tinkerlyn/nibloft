import { advanceCatalogDigestWindow } from "./fixtures/mobile-changes.js";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogFingerprintInput,
  mobileCatalogSnapshotSchema,
  mobileLibraryLinksPageSchema,
  mobilePersonalPageSchema,
  type LibraryPage,
  type MobileCatalogChanges,
  type MobileCatalogEntry,
  type MobileCatalogSnapshot,
  type MobileLibraryLinksPage,
  type MobilePersonalCommand,
  type MobilePersonalFrame,
  type MobileSavedSearch,
  type PageGraph,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pagePermissions, pages } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { libraryMetadataPublisher } from "../src/mobile/library/metadata.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogFixture, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { edit, fingerprint } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1";
type Headers = ReturnType<typeof bearer>;
type Page = Extract<MobileCatalogEntry, { type: "page" }>;
type Link = Extract<MobileLibraryLinksPage["changes"][number], { op: "upsert" }>["link"];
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

function json(result: LightMyRequestResponse, status = 200) {
  expect(result.statusCode, result.body).toBe(status);
  return result.json();
}
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const get = (auth: Headers, suffix: string) => anon.request("GET", prefix + suffix, undefined, auth);
const post = (auth: Headers, suffix: string, input: unknown) => anon.post(prefix + suffix, input, auth);
const share = async (page: string, browser: Client) => json(await admin.put(`/api/pages/${page}/shares`, { userId: await browser.id(), role: "viewer" }));
const revoke = async (page: string, user: Client) => json(await admin.delete(`/api/pages/${page}/shares/${await user.id()}`));
const mention = (pageId: string, type = "pageMention") => ({ type, attrs: { pageId, title: "LINK_TITLE_SENTINEL" } });
const mark = (id: string) => ({
  type: "text",
  text: "PRIVATE_EXCERPT_SENTINEL",
  marks: [{ type: "link", attrs: { href: `https://nibloft.test/page/${id}` } }],
});
const body = (...content: object[]) => ({ type: "doc", content: [{ type: "paragraph", content }] });

function stored(id: string, content: object, by?: string, at?: Date) {
  app.db.update(pages).set({ contentJson: content, updatedBy: by, updatedAt: at }).where(eq(pages.id, id)).run();
}

function index() {
  libraryLinkIndexer(app.db)(100_000, Infinity);
}

async function catalog(auth: Headers, optIn = true): Promise<MobileCatalogSnapshot> {
  const snapshot = mobileCatalogSnapshotSchema.parse(json(await get(auth, "/catalog/snapshot" + (optIn ? "?libraryMetadata=1" : ""))));
  expect(snapshot.nextCursor).toBeNull();
  return snapshot;
}

function pack(entries: MobileCatalogEntry[]) {
  return Buffer.concat(entries.map((entry) => createHash("sha256").update(mobileCatalogFingerprintInput(entry)).digest())).toString("base64url");
}

async function catalogDelta(auth: Headers, before: MobileCatalogSnapshot, optIn = true): Promise<MobileCatalogChanges> {
  return json(
    await post(auth, "/catalog/changes", {
      watermark: before.watermark,
      baseline: pack(before.entries),
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      libraryMetadata: optIn ? 1 : undefined,
    }),
  );
}

async function links(auth: Headers, cursor?: MobileLibraryLinksPage["cursor"], limit = 2) {
  return mobileLibraryLinksPageSchema.parse(json(await post(auth, "/library/links", { cursor, limit })));
}

async function collectLinks(auth: Headers, prior?: MobileLibraryLinksPage["cursor"], into = new Map<string, Link>()) {
  let page = await links(auth, prior);
  const changes = [];
  for (let count = 0; ; count++) {
    expect(count).toBeLessThan(30);
    changes.push(...page.changes);
    for (const change of page.changes) {
      if (change.op === "upsert") into.set(change.link.id, change.link);
      else into.delete(change.id);
    }
    if (!page.more) return { cursor: page.cursor, changes, values: [...into.values()] };
    page = await links(auth, page.cursor);
  }
}

async function saved(auth: Headers): Promise<MobileSavedSearch[]> {
  return json(await get(auth, "/library/saved-searches")).searches;
}
const send = async (auth: Headers, ...commands: MobilePersonalCommand[]) =>
  json(await post(auth, "/personal/commands", { incarnation: mobileGeneration(app.db), commands })).outcomes;
const pair = (source: string, target: string, kind: string) => `${source}:${target}:${kind}`;
const graphPairs = (items: Link[]) => [...new Set(items.flatMap(({ graph, source, target }) => (graph ? [pair(source, target, graph)] : [])))].sort();

it("matches Library, backlinks, graph and each account's saved searches across the web role matrix", async () => {
  const f = await catalogFixture(app, admin);
  const viewer = await catalogMember(app, admin, "Viewer");
  const member = await catalogMember(app, admin, "Member");
  const hiddenAuthor = await catalogMember(app, admin, "UNREADABLE_AUTHOR_SENTINEL");
  const removed = await catalogMember(app, admin, "Removed");
  const authorId = await hiddenAuthor.id();
  json(await admin.put(`/api/workspaces/${f.team}/members`, { userId: await viewer.id(), role: "viewer" }));
  await share(f.first, member);
  await share(f.second, member);
  await share(f.first, removed);
  await revoke(f.first, removed);
  stored(f.first, body(mention(f.second), mention(f.database, "pageLink"), mention(f.hidden), mention(f.first)));
  stored(f.second, body(mark(f.first)));
  stored(f.shared, body(mention(f.child), mention(f.hidden)));
  stored(f.child, body(mention(f.shared), mention(f.hidden)), authorId, new Date("2026-03-04T05:06:07Z"));
  stored("internal-block", body(mention(f.second)));
  stored(f.row, body(mention(f.second)));
  stored(f.hidden, body(mention(f.second)));
  app.db.update(pages).set({ createdBy: authorId }).where(eq(pages.id, f.hidden)).run();
  app.db.update(pages).set({ createdBy: authorId }).where(eq(pages.id, f.row)).run();
  await share(f.row, f.guest);
  app.db
    .insert(pages)
    .values({
      id: "trashed-block",
      workspaceId: f.team,
      parentId: f.database,
      kind: "block",
      deletedAt: new Date(),
      contentJson: body(mention(f.second)),
    })
    .run();
  libraryMetadataPublisher(app.db)(Date.now() + 61_000);
  index();

  for (const [label, browser] of [
    ["owner", admin],
    ["member", member],
    ["editor", f.editor],
    ["viewer", viewer],
    ["group", f.grouped],
    ["guest", f.guest],
    ["removed", removed],
  ] as const) {
    const auth = await signIn(browser);
    json(await browser.post("/api/search/saved", { name: `Search for ${label}`, query: "open", filters: { kind: "page", editedSince: "7d" } }), 201);
    const webSearches = json(await browser.get("/api/search/saved")).searches;
    expect(await saved(auth), label).toEqual(webSearches.map((s: object) => ({ ...s, order: 0, revision: expect.any(String) })));
    const personal = mobilePersonalPageSchema.parse(json(await post(auth, "/personal/snapshot", { includeSavedSearches: true })));
    expect(
      personal.changes.flatMap((op) => (op.op === "upsert" && op.frame.kind === "savedSearch" ? [op.frame.value] : [])),
      label,
    ).toEqual(await saved(auth));

    const webLibrary = json(await browser.get("/api/pages/all")).pages as LibraryPage[];
    const knownAuthors = new Set((json(await browser.get("/api/users")).users as { name: string }[]).map((u) => u.name));
    const { entries } = await catalog(auth);
    const device = new Map(entries.flatMap((e) => (e.type === "page" ? [[e.id, e] as const] : [])));
    for (const p of webLibrary) {
      expect(device.get(p.id)?.library, label).toMatchObject({ updatedAt: p.updatedAt, createdAt: p.createdAt, createdByName: p.createdByName });
      if (p.id === f.child)
        expect(device.get(p.id)?.library?.updatedByName, label).toBe(knownAuthors.has("UNREADABLE_AUTHOR_SENTINEL") ? "UNREADABLE_AUTHOR_SENTINEL" : null);
    }

    const graph: PageGraph = json(await browser.get("/api/pages/graph"));
    const { values, changes } = await collectLinks(auth);
    expect(graphPairs(values), label).toEqual(graph.links.map(({ source, target, kind }) => pair(source, target, kind)).sort());
    for (const target of [f.first, f.second, f.child, f.shared]) {
      const response = await browser.get(`/api/pages/${target}/backlinks`);
      const webSources = response.statusCode === 200 ? (response.json().pages as { id: string }[]).map(({ id }) => id) : [];
      const actual = [...new Set(values.filter((link) => link.backlink && link.target === target).map(({ source }) => source))];
      expect(actual.sort(), label).toEqual(webSources.sort());
    }
    if (browser === f.guest) expect(device.get(f.row)?.library?.createdByName).toBeNull();
    const wire = JSON.stringify({ entries, changes, personal });
    expect(wire, label).not.toContain("LINK_TITLE_SENTINEL");
    expect(wire, label).not.toContain("PRIVATE_EXCERPT_SENTINEL");
    expect(wire, label).not.toContain("internal-block");
    expect(wire, label).not.toContain(f.trashed);
    expect(wire, label).not.toContain(f.underTrash);
    if (browser !== admin) {
      expect(wire, label).not.toContain(f.hidden);
      expect(wire, label).not.toContain("Hidden ancestor");
      expect(wire, label).not.toContain("UNREADABLE_AUTHOR_SENTINEL");
    }
  }
});

it("requires the synced block's host and target to be readable even when its body is directly shared", async () => {
  const workspace = await admin.personalWorkspace();
  const member = await catalogMember(app, admin, "BlockReader");
  const host = await admin.createPage(workspace, "HIDDEN_HOST_SENTINEL");
  const target = await admin.createPage(workspace, "Readable target");
  const block = "shared-block-private-host";
  app.db
    .insert(pages)
    .values({ id: block, workspaceId: workspace, parentId: host, kind: "block", contentJson: body(mention(target)) })
    .run();
  app.db
    .insert(pagePermissions)
    .values({ pageId: block, userId: await member.id(), role: "viewer" })
    .run();
  await share(target, member);
  expect((await member.get(`/api/pages/${host}`)).statusCode).toBe(404);
  index();
  const auth = await signIn(member);
  const known = new Map<string, Link>();
  const first = await collectLinks(auth, undefined, known);
  expect(first.values).toEqual([]);
  expect(JSON.stringify(first.changes)).not.toContain(host);
  await share(host, member);
  const after = await collectLinks(auth, first.cursor, known);
  expect(after.values).toEqual([{ id: expect.any(String), source: host, target, backlink: true, graph: null }]);

  const newHost = await admin.createPage(workspace, "SECOND_HIDDEN_HOST");
  app.db.update(pages).set({ parentId: newHost }).where(eq(pages.id, block)).run();
  // Hold the old index row. A directly shared block stays readable after the move.
  app.db.$client.prepare("DELETE FROM mobile_library_link_work WHERE page_id = ?").run(block);
  const relocated = await links(auth, after.cursor, 256);
  expect(relocated.changes).toEqual([{ op: "remove", id: after.values[0]?.id }]);
  expect(JSON.stringify(relocated)).not.toContain(newHost);
});

it("coalesces stored body edits, with independent legacy fingerprints and snapshot continuations", async () => {
  const ws = await admin.personalWorkspace();
  const id = await admin.createPage(ws, "Tracked metadata");
  const auth = await signIn(admin);
  const before = await catalog(auth);
  const legacy = await catalog(auth, false);
  const outsider = await catalogMember(app, admin, "Unrelated");
  const outsiderAuth = await signIn(outsider);
  const outsiderSnapshot = await catalog(outsiderAuth);
  const beforePage = before.entries.find((e): e is Page => e.type === "page" && e.id === id)!;
  // The released client treats catalog page entries as strict and fingerprints every field.
  const legacyPage = legacy.entries.find((e): e is Page => e.type === "page" && e.id === id)!;
  const releasedPageSchema = mobileCatalogSnapshotSchema.shape.entries.element.options[1].omit({ library: true });
  expect(releasedPageSchema.safeParse(legacyPage).success).toBe(true);
  expect(releasedPageSchema.safeParse(beforePage).success).toBe(false);
  expect(Object.keys(legacyPage).sort()).toEqual(["icon", "id", "kind", "pageType", "parentId", "position", "role", "title", "tree", "type", "workspaceId"]);
  expect(
    json(
      await post(auth, "/catalog/changes", {
        watermark: legacy.watermark,
        baseline: pack(legacy.entries),
        libraryMetadata: 1,
        fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      }),
      400,
    ).error,
  ).toBe("invalid_input");

  const time = Date.now();
  const who = await admin.id();
  const deadline = app.db.$client.prepare<[string], number>("SELECT due_at FROM mobile_library_page_metadata WHERE page_id = ?").pluck();
  stored(id, body({ type: "text", text: "First edit" }), who, new Date(time));
  const due = deadline.get(id)!;
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let count = 1; count < 10; count++) stored(id, body({ type: "text", text: `typed ${count}` }), who, new Date(time + count));
  expect(deadline.get(id)).toBe(due);
  const publish = libraryMetadataPublisher(app.db);
  expect(publish(due - 1)).toBe(0);
  expect((await catalogDelta(auth, before)).changes).toEqual([]);
  expect(publish(due)).toBe(1);
  expect(publish(due + 1)).toBe(0);
  expect(await catalogDelta(auth, legacy, false)).toMatchObject({ changes: [], watermark: legacy.watermark });
  expect(
    json(
      await post(outsiderAuth, "/catalog/changes", {
        watermark: outsiderSnapshot.watermark,
        libraryMetadata: 1,
        fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      }),
    ).changes,
  ).toEqual([]);
  const changed = await catalogDelta(auth, before);
  const updates = changed.changes.flatMap((c) => (c.type === "upsert" && c.entry.type === "page" ? [c.entry] : []));
  expect(updates).toEqual([{ ...beforePage, library: { ...beforePage.library, updatedAt: new Date(time + 9).toISOString(), updatedByName: "Boris" } }]);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_library_metadata_changes WHERE entity = 'library_metadata'").pluck().get()).toBe(1);
});

it("keeps distinct visible metadata revisions and resumes deltas at the same catalog sequence", async () => {
  const workspace = await admin.personalWorkspace();
  const id = await admin.createPage(workspace, "Two edit publications");
  const by = await admin.id();
  const auth = await signIn(admin);
  const before = await catalog(auth);
  const publish = libraryMetadataPublisher(app.db);
  const now = Date.now();
  stored(id, body({ type: "text", text: "First" }), by, new Date(now + 1000));
  expect(publish(now + 120_000)).toBe(1);
  const first = await catalogDelta(auth, before);
  expect(first.watermark?.seq).toBe(before.watermark.seq);
  expect(first.watermark?.metadataRevision).not.toBe(before.watermark.metadataRevision);
  const after = await catalog(auth);
  expect(after.watermark).toEqual(first.watermark);
  stored(id, body({ type: "text", text: "Second" }), by, new Date(now + 2000));
  expect(publish(now + 120_000)).toBe(1);
  advanceCatalogDigestWindow();
  const fromCursor = json(
    await post(auth, "/catalog/changes", {
      cursor: first.cursor,
      baseline: pack(after.entries),
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      libraryMetadata: 1,
    }),
  );
  expect(fromCursor.watermark.seq).toBe(before.watermark.seq);
  expect(fromCursor.watermark.metadataRevision).not.toBe(first.watermark?.metadataRevision);
  expect(fromCursor.changes).toContainEqual(
    expect.objectContaining({
      type: "upsert",
      entry: expect.objectContaining({
        id,
        library: expect.objectContaining({ updatedAt: new Date(now + 2000).toISOString() }),
      }),
    }),
  );
  expect(await catalogDelta(auth, before)).toEqual(await catalogDelta(auth, before));
  expect((await catalogDelta(auth, before)).watermark).toEqual(fromCursor.watermark);
});

it("invalidates frozen metadata and removes the last editor's name when directory access changes", async () => {
  const workspace = await catalogSpace(admin, "Limited directory");
  const writer = await catalogMember(app, admin, "FormerEditor");
  const viewer = await catalogMember(app, admin, "DirectoryViewer");
  const writerId = await writer.id();
  json(await admin.put(`/api/workspaces/${workspace}/members`, { userId: writerId, role: "editor" }));
  json(await admin.put(`/api/workspaces/${workspace}/members`, { userId: await viewer.id(), role: "viewer" }));
  const page = await admin.createPage(workspace, "Shared page");
  stored(page, body({ type: "text", text: "Stored edit" }), writerId, new Date());
  libraryMetadataPublisher(app.db)(Date.now() + 61_000);
  const auth = await signIn(viewer);
  const before = await catalog(auth);
  expect(before.entries.find((e): e is Page => e.type === "page" && e.id === page)?.library?.updatedByName).toBe("FormerEditor");
  const pending = json(await get(auth, "/catalog/snapshot?limit=1&libraryMetadata=1"));
  expect(pending.nextCursor).not.toBeNull();
  json(await admin.delete(`/api/workspaces/${workspace}/members/${writerId}`));
  const continuation = await get(auth, `/catalog/snapshot?limit=1&libraryMetadata=1&cursor=${pending.nextCursor}`);
  expect(json(continuation, 409)).toMatchObject({ error: "catalog_reset", reason: "grants_changed" });
  expect(continuation.body).not.toContain("FormerEditor");
  const delta = await catalogDelta(auth, before);
  expect(delta.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ id: page, library: expect.objectContaining({ updatedByName: null }) }) }),
    ]),
  );
  expect(JSON.stringify(delta)).not.toContain("FormerEditor");
});

it("follows the people of the shared pages of an ordinary account in the names of last editors", async ({ onTestFinished }) => {
  const workspace = await catalogSpace(admin, "Shared one by one");
  const writer = await catalogMember(app, admin, "SharedWriter");
  const reader = await catalogMember(app, admin, "SinglePageReader");
  const third = await catalogMember(app, admin, "Third");
  const writerId = await writer.id();
  json(await admin.put(`/api/workspaces/${workspace}/members`, { userId: writerId, role: "owner" }));
  const [page, other] = [await admin.createPage(workspace, "First"), await admin.createPage(workspace, "Second")];
  stored(page, body({ type: "text", text: "Stored edit" }), writerId, new Date());
  libraryMetadataPublisher(app.db)(Date.now() + 61_000);
  await share(page, reader);
  await share(other, reader);
  const auth = await signIn(reader);
  const editor = (changes: { type: string; entry?: unknown }[]) =>
    changes.flatMap(({ entry }) => (entry && (entry as Page).id === page ? [(entry as Page).library?.updatedByName ?? null] : []));
  const before = await catalog(auth);
  // A member of the space is nobody the reader knows.
  expect(before.entries.find((e): e is Page => e.type === "page" && e.id === page)?.library?.updatedByName).toBeNull();
  // The writer shares the other page with somebody: now they are one of its people.
  json(await writer.put(`/api/pages/${other}/shares`, { userId: await third.id(), role: "viewer" }));
  expect(editor((await catalogDelta(auth, before)).changes)).toEqual(["SharedWriter"]);
  const known = await catalog(auth);
  // In the trash, that page names nobody any more. (An account's catalog is compared once every two seconds.)
  json(await admin.delete(`/api/pages/${other}`));
  const later = Date.now() + 3000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  onTestFinished(() => clock.mockRestore());
  expect(editor((await catalogDelta(auth, known)).changes)).toEqual([null]);
});

it("replays saved-search commands and mirrors browser writes without disclosing stale filters or private searches", async () => {
  const workspace = await catalogSpace(admin, "Private space");
  const { database } = json(await admin.post("/api/databases", { workspaceId: workspace, title: "PRIVATE_DATABASE_SENTINEL" }));
  const member = await catalogMember(app, admin, "Member");
  const outsider = await catalogMember(app, admin, "FOREIGN_PERSON_SENTINEL");
  await share(database.id, member);
  const a = await signIn(member);
  const b = await signIn(member);
  const stranger = await signIn(outsider);
  const filters = { databaseId: database.id, workspaceId: workspace, authorId: await outsider.id(), kind: "row" as const };
  const id = randomUUID();
  const create = edit("savedSearch.create", { id, name: "Original", query: "", filters });
  const first = await send(a, create);
  expect(first[0]).toMatchObject({ outcome: "applied", target: { id, fields: {} } });
  expect(await send(a, create)).toEqual(first);
  expect((await send(a, { ...create, payload: { ...create.payload, name: "Reused" } }))[0]).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect(JSON.stringify(first)).not.toContain(database.id);
  expect((await saved(b))[0]?.filters).toEqual({ databaseId: database.id, kind: "row" });
  expect(await saved(stranger)).toEqual([]);

  const snapshot = mobilePersonalPageSchema.parse(json(await post(b, "/personal/snapshot", { includeSavedSearches: true })));
  const frames = snapshot.changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : [])) as MobilePersonalFrame[];
  const renameA = edit("savedSearch.rename", { id, name: "Device A" }, { search: (await saved(a))[0]!.revision });
  await send(a, renameA);
  const renameB = edit("savedSearch.rename", { id, name: "Device B" }, { search: (await saved(b))[0]!.revision });
  await send(b, renameB);
  expect((await send(stranger, edit("savedSearch.rename", { id, name: "Suspicious" })))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
  await revoke(database.id, member);
  expect(await send(a, create)).toEqual(first);
  const delta = mobilePersonalPageSchema.parse(
    json(
      await post(b, "/personal/changes", {
        cursor: snapshot.cursor,
        baseline: fingerprint(frames),
        includeSavedSearches: true,
      }),
    ),
  );
  expect(delta.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ op: "remove" }),
      expect.objectContaining({
        op: "upsert",
        frame: expect.objectContaining({ kind: "savedSearch", value: expect.objectContaining({ name: "Device B", filters: { kind: "row" } }) }),
      }),
    ]),
  );
  expect(JSON.stringify({ delta, saved: await saved(b) })).not.toContain(database.id);
  expect(JSON.stringify(await saved(b))).not.toContain(filters.authorId);

  const foreignA = json(await outsider.post("/api/search/saved", { name: "First foreign search" }), 201);
  const foreignB = json(await outsider.post("/api/search/saved", { name: "Second foreign search" }), 201);
  const other = json(await member.post("/api/search/saved", { name: "Alpha", query: "", filters: {} }), 201);
  const { orderRevision } = json(await get(b, "/library/saved-searches"));
  await send(b, edit("savedSearch.reorder", { id: "savedSearches", ids: [foreignB.id, id, other.id] }, { order: orderRevision }));
  expect((await saved(a)).map((s) => s.id)).toEqual([id, other.id]);
  expect((await saved(stranger)).map((s) => s.id)).toEqual([foreignA.id, foreignB.id]);
  expect(json(await member.get("/api/search/saved")).searches.map((s: { id: string }) => s.id)).toEqual([other.id, id]);
  json(await member.patch(`/api/search/saved/${other.id}`, { name: "Browser edit" }));
  expect((await saved(a))[1]?.name).toBe("Browser edit");
  const remove = edit("savedSearch.delete", { id }, { search: (await saved(a))[0]!.revision });
  const removed = await send(a, remove);
  expect(removed[0]).toMatchObject({ outcome: "applied" });
  expect(await send(a, remove)).toEqual(removed);
  expect((await send(b, edit("savedSearch.rename", { id, name: "Too late" })))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
  expect((await saved(a)).map((s) => s.id)).toEqual([other.id]);
});

it("deltas add and drop links after edits, trash, restore, moves, and grant changes", async () => {
  const workspace = await catalogSpace(admin, "Readers");
  const privateSpace = await catalogSpace(admin, "Restricted");
  const guest = await catalogMember(app, admin, "Reader");
  json(await admin.put(`/api/workspaces/${workspace}/members`, { userId: await guest.id(), role: "viewer" }));
  const auth = await signIn(guest);
  const source = await admin.createPage(workspace, "Link source");
  const target = await admin.createPage(workspace, "Link target");
  const known = new Map<string, Link>();
  let current = await collectLinks(auth, undefined, known);
  expect(current.values).toEqual([]);
  const refresh = async (visible: boolean, lostId?: string) => {
    index();
    current = await collectLinks(auth, current.cursor, known);
    expect(current.values.length).toBe(visible ? 1 : 0);
    if (!visible) expect(current.changes).toEqual([expect.objectContaining({ op: "remove" })]);
    if (lostId) expect(JSON.stringify(current.changes)).not.toContain(lostId);
  };

  stored(source, body(mention(target)));
  await refresh(true);
  stored(source, body());
  await refresh(false);
  stored(source, body(mark(target)));
  await refresh(true);
  json(await admin.delete(`/api/pages/${target}`));
  await refresh(false, target);
  json(await admin.post(`/api/pages/${target}/restore`, {}));
  await refresh(true);
  json(await admin.post(`/api/pages/${source}/move`, { workspaceId: privateSpace, parentId: null }));
  await refresh(false, source);
  await share(source, guest);
  await refresh(true);
  const before = await catalog(auth);
  await revoke(source, guest);
  await refresh(false, source);
  const catalogChanges = await catalogDelta(auth, before);
  expect(catalogChanges.changes[0]?.type).toBe("remove");
  expect(JSON.stringify(catalogChanges)).not.toContain(source);
});

it("rejects foreign link cursors and fences cached link, catalog and personal pages after a revoke", async () => {
  const member = await catalogMember(app, admin, "Fenced");
  const workspace = await admin.personalWorkspace();
  const from = await admin.createPage(workspace, "Visible source");
  const to = await admin.createPage(workspace, "REVOKED_PAGE_TITLE_SENTINEL");
  const { database } = json(await admin.post("/api/databases", { workspaceId: workspace, title: "REVOKED_DB_TITLE" }));
  await share(from, member);
  await share(to, member);
  await share(database.id, member);
  stored(from, body(mention(to), mention(database.id)));
  index();
  const a = await signIn(member);
  const b = await signIn(member);
  const page = await links(a, undefined, 1);
  const secondReq = { cursor: page.cursor, limit: 1 };
  const second = json(await post(a, "/library/links", secondReq));
  expect(second.changes).toHaveLength(1);
  expect(json(await post(a, "/library/links", secondReq))).toEqual(second);
  expect(json(await post(b, "/library/links", secondReq), 400).error).toBe("invalid_input");
  const snap = json(await get(a, "/catalog/snapshot?limit=1&libraryMetadata=1"));
  for (const name of ["A", "B"]) json(await member.post("/api/search/saved", { name, filters: { databaseId: database.id } }), 201);
  const personal = json(await post(a, "/personal/snapshot", { includeSavedSearches: true, limit: 1 }));
  expect(personal.more).toBe(true);
  await revoke(to, member);
  await revoke(database.id, member);
  const failure = json(await post(a, "/library/links", secondReq), 409);
  expect(failure).toMatchObject({ error: "library_links_reset", reason: "access_changed" });
  expect(JSON.stringify(failure)).not.toContain("REVOKED");
  expect(json(await get(a, `/catalog/snapshot?limit=1&libraryMetadata=1&cursor=${snap.nextCursor}`), 409).error).toBe("catalog_reset");
  expect(json(await post(a, "/personal/snapshot", { cursor: personal.cursor, limit: 1 }), 409)).toMatchObject({ error: "personal_reset" });
});

it("bounds work on 5,000 pages and 50,000 links, and reads only one changed key for a sparse delta", async () => {
  const workspace = await admin.personalWorkspace();
  const db = app.db.$client;
  const owner = await admin.id();
  const auth = await signIn(admin);
  db.prepare(
    `
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999)
    INSERT INTO pages(id, workspace_id, title, created_by)
    SELECT printf('p%05d', i), ?, printf('Page %d', i), ? FROM n
  `,
  ).run(workspace, owner);
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999),
      offset(j) AS (SELECT 1 UNION ALL SELECT j+1 FROM offset WHERE j<10)
    INSERT INTO mobile_library_links(body_id, source_id, target_id, kind, graph)
    SELECT printf('p%05d', i), printf('p%05d', i), printf('p%05d', (i+j)%5000), 'body', 1 FROM n CROSS JOIN offset
  `);
  const query = vi.spyOn(Object.getPrototypeOf(db.prepare("SELECT 1")), "all");
  function expectLinkRead(index: string, rows: number) {
    const reads = query.mock.contexts.flatMap((context, i) => {
      const statement = context as { source?: string };
      return statement.source?.includes("CROSS JOIN mobile_library_links") || statement.source?.includes("CROSS JOIN mobile_library_link_changes") ? [i] : [];
    });
    expect(reads).toHaveLength(1);
    const i = reads[0]!;
    const statement = query.mock.contexts[i] as { source: string };
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement.source}`).all(query.mock.calls[i]?.[0]);
    expect(JSON.stringify(plan)).toContain(index);
    expect(query.mock.results[i]?.value).toHaveLength(rows);
  }
  let page = await links(auth, undefined, 256);
  expect(page.changes).toHaveLength(256);
  expectLinkRead("mobile_library_link_source", 257);
  let count = page.changes.length;
  let requests = 1;
  while (page.more) {
    query.mockClear();
    page = await links(auth, page.cursor, 256);
    expectLinkRead("mobile_library_link_source", page.changes.length + Number(page.more));
    count += page.changes.length;
    requests++;
  }
  expect(count).toBe(50_000);
  expect(requests).toBe(196);
  query.mockClear();
  db.exec("DELETE FROM mobile_library_links WHERE id = 1");
  const delta = await links(auth, page.cursor, 256);
  expect(delta).toMatchObject({ more: false, revalidating: false, changes: [{ op: "remove" }] });
  expectLinkRead("mobile_library_link_change_source", 1);
}, 60_000);
