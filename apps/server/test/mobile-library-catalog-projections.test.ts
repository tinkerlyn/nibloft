import { rmSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  mobileCatalogSnapshotSchema,
  type MobileCatalogChanges,
  type MobileCatalogSnapshot,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { pagePermissions, pages, users } from "../src/db/schema.js";
import { libraryMetadataPublisher } from "../src/mobile/library/metadata.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogGuest, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, applyChanges, baselineOf, ordered } from "./fixtures/mobile-changes.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1/catalog";
const fingerprintVersion = MOBILE_CATALOG_FINGERPRINT_VERSION;
type Auth = ReturnType<typeof bearer>;
type Projection = { sidebarVersion?: 2; libraryMetadata?: 1; extendedRevisions?: true };
const metadata: Projection = { libraryMetadata: 1 };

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
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

const json = (response: LightMyRequestResponse, status = 200) => {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
};
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const clock = () => app.db.$client.prepare<[], string>("SELECT seq FROM mobile_catalog_clock").pluck().get();
const changes = (auth: Auth, input: object) => anon.post(prefix + "/changes", { fingerprintVersion, ...input }, auth);
async function snapshot(auth: Auth, projection: Projection = metadata) {
  const params = new URLSearchParams();
  if (projection.sidebarVersion) params.set("sidebarVersion", String(projection.sidebarVersion));
  if (projection.libraryMetadata) params.set("libraryMetadata", "1");
  if (projection.extendedRevisions) params.set("extendedRevisions", "1");
  const response = mobileCatalogSnapshotSchema.parse(json(await anon.request("GET", prefix + "/snapshot?" + params, undefined, auth)));
  expect(response.nextCursor).toBeNull();
  return response;
}
const fields = (before: MobileCatalogSnapshot, projection = metadata, limit = 256) => ({
  ...projection,
  watermark: before.watermark,
  baseline: baselineOf(before.entries),
  limit,
});
const publish = () => libraryMetadataPublisher(app.db)(Date.now() + 120_000);
const editBody = (id: string, text: string, updatedBy?: string) =>
  app.db
    .update(pages)
    .set({
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
      updatedAt: new Date(Date.now() + Number(text.length) * 1000),
      updatedBy,
    })
    .where(eq(pages.id, id))
    .run();

function libraryOf(result: MobileCatalogSnapshot, id: string) {
  const page = result.entries.find((entry) => entry.type === "page" && entry.id === id);
  return page?.type === "page" ? page.library : undefined;
}

it("completes separate and combined Library metadata and S19 revision deltas for one session", async () => {
  const auth = await signIn(admin);
  const space = await admin.personalWorkspace();
  const ids: string[] = [];
  for (const title of ["Alpha", "Beta"]) ids.push(await admin.createPage(space, title));
  const revisions: Projection = { sidebarVersion: 2, extendedRevisions: true };
  const names: Projection = { sidebarVersion: 2, libraryMetadata: 1 };
  const both: Projection = { ...names, ...revisions };
  const beforeRevisions = await snapshot(auth, revisions);
  const beforeNames = await snapshot(auth, names);
  const beforeBoth = await snapshot(auth, both);
  expect(new Set([beforeRevisions, beforeNames, beforeBoth].map(({ watermark }) => watermark.proof)).size).toBe(3);

  for (const [i, id] of ids.entries()) {
    json(await admin.patch(`/api/pages/${id}`, { title: `Revised ${i}`, icon: "📗" }));
    editBody(id, "Updated content");
  }
  expect(publish()).toBeGreaterThan(0);

  const firstRevisions = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(beforeRevisions, revisions))));
  advanceCatalogDigestWindow();
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const firstNames = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(beforeNames, names, 1))));
  const firstBoth = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(beforeBoth, both, 1))));
  expect(firstNames.more).toBe(true);
  expect(firstBoth.more).toBe(true);
  json(await changes(auth, { ...names, cursor: firstBoth.cursor, limit: 1 }), 400);
  json(await changes(auth, fields(beforeBoth, names)), 400);

  const complete = async (first: MobileCatalogChanges, before: MobileCatalogSnapshot, projection: Projection) => {
    let last = first;
    const all = [...first.changes];
    while (last.more) {
      last = mobileCatalogChangesSchema.parse(json(await changes(auth, { ...projection, cursor: last.cursor, limit: 1 })));
      all.push(...last.changes);
    }
    const current = await snapshot(auth, projection);
    expect(last.watermark).toEqual(current.watermark);
    expect(ordered(applyChanges(before.entries, all))).toEqual(ordered(current.entries));
    for (const id of ids) {
      const updated = all.find((change) => change.type === "upsert" && change.entry.type === "page" && change.entry.id === id);
      expect(updated?.type).toBe("upsert");
      if (updated?.type !== "upsert" || updated.entry.type !== "page") throw new Error("Missing page delta");
      if (projection.libraryMetadata) expect(updated.entry.library).toBeDefined();
      else expect(updated.entry.library).toBeUndefined();
      if (projection.extendedRevisions) {
        expect(updated.revisions).toMatchObject({
          lifecycle: expect.any(String),
          cover: expect.any(String),
          icon: expect.any(String),
        });
      } else {
        expect(updated.revisions?.lifecycle).toBeUndefined();
        expect(updated.revisions?.cover).toBeUndefined();
      }
    }
    return { cursor: last.cursor, watermark: last.watermark };
  };
  await complete(firstRevisions, beforeRevisions, revisions);
  const namesResult = await complete(firstNames, beforeNames, names);
  const bothResult = await complete(firstBoth, beforeBoth, both);
  json(await changes(auth, { ...names, cursor: bothResult.cursor }), 400);
  expect(json(await changes(auth, { ...both, cursor: bothResult.cursor }))).toMatchObject({ changes: [], watermark: bothResult.watermark });
  expect(json(await changes(auth, { ...both, cursor: namesResult.cursor }))).toMatchObject({ changes: [], watermark: bothResult.watermark });
  expect(bothResult.watermark?.proof).not.toBe(namesResult.watermark?.proof);

  const bulk = json(await anon.post(prefix + "/revisions", { ids, extendedRevisions: true }, auth));
  expect(bulk.pages).toHaveLength(ids.length);
  expect(bulk.pages[0].fields).toMatchObject({
    lifecycle: { revision: expect.any(String) },
    cover: { revision: expect.any(String) },
    icon: { revision: expect.any(String) },
  });
});

it("publishes a visible author rename without advancing the catalog clock and binds metadataRevision to the proof", async () => {
  const author = await catalogMember(app, admin, "Author");
  const id = await author.createPage(await author.personalWorkspace(), "By author");
  const auth = await signIn(author);
  const before = await snapshot(auth);
  const seq = clock();
  app.db
    .update(users)
    .set({ name: "Renamed Author" })
    .where(eq(users.id, await author.id()))
    .run();
  expect(clock()).toBe(seq);
  const delta = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(before))));
  expect(delta.changes).toContainEqual(
    expect.objectContaining({
      type: "upsert",
      entry: expect.objectContaining({
        id,
        library: expect.objectContaining({ createdByName: "Renamed Author" }),
      }),
    }),
  );
  expect(delta.watermark?.seq).toBe(before.watermark.seq);
  expect(delta.watermark?.metadataRevision).not.toBe(before.watermark.metadataRevision);
  const forged = { ...before.watermark, metadataRevision: delta.watermark?.metadataRevision };
  json(await changes(auth, { ...fields(before), watermark: forged }), 400);
});

it("publishes a guest directory change from a share attribution without a catalog event", async () => {
  const editor = await catalogMember(app, admin, "Editor");
  const editorId = await editor.id();
  const page = await admin.createPage(await admin.personalWorkspace(), "Shared");
  const guest = await catalogGuest(app, admin, page);
  const guestId = await guest.id();
  editBody(page, "By editor", editorId);
  publish();
  const auth = await signIn(guest);
  const before = await snapshot(auth);
  expect(libraryOf(before, page)?.updatedByName).toBeNull();
  const seq = clock();
  app.db
    .update(pagePermissions)
    .set({ grantedBy: editorId })
    .where(and(eq(pagePermissions.userId, guestId), eq(pagePermissions.pageId, page)))
    .run();
  expect(clock()).toBe(seq);
  const delta = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(before))));
  expect(delta.changes).toContainEqual(
    expect.objectContaining({
      type: "upsert",
      entry: expect.objectContaining({
        id: page,
        library: expect.objectContaining({ updatedByName: "Editor" }),
      }),
    }),
  );
});

it.each(["body edit", "author rename"])("invalidates a frozen catalog batch after a visible %s advances only the metadata sequence", async (event) => {
  const auth = await signIn(admin);
  const space = await admin.personalWorkspace();
  const a = await admin.createPage(space, "A");
  const b = await admin.createPage(space, "B");
  const before = await snapshot(auth);
  editBody(a, "First visible edit");
  editBody(b, "Second visible edit");
  expect(publish()).toBe(2);
  const first = mobileCatalogChangesSchema.parse(json(await changes(auth, fields(before, metadata, 1))));
  expect(first.more).toBe(true);
  const seq = clock();
  if (event === "body edit") {
    editBody(a, "Changed again before completion");
    expect(publish()).toBe(1);
  } else {
    app.db
      .update(users)
      .set({ name: "Renamed during batch" })
      .where(eq(users.id, await admin.id()))
      .run();
  }
  expect(clock()).toBe(seq);
  expect(json(await changes(auth, { ...metadata, cursor: first.cursor, limit: 1 }), 409)).toMatchObject({
    error: "catalog_changes_retry",
    reason: "batch_changed",
  });
});

it("removes page metadata and directory journal rows on permanent deletion", async () => {
  const auth = await signIn(admin);
  const page = await admin.createPage(await admin.personalWorkspace(), "Permanently deleted");
  await snapshot(auth);
  await catalogGuest(app, admin, page);
  editBody(page, "Edit before deletion");
  expect(publish()).toBe(1);
  const journal = app.db.$client.prepare<[string], string>("SELECT entity FROM mobile_library_metadata_changes WHERE entity_id = ? ORDER BY entity").pluck();
  expect(journal.all(page)).toEqual(["library_directory_page", "library_metadata"]);
  json(await admin.delete(`/api/pages/${page}`));
  json(await admin.delete(`/api/pages/${page}/permanent`));
  expect(journal.all(page)).toEqual([]);
});

it("keeps a metadata cursor usable after an S19 upgrade that found no changes", async () => {
  const auth = await signIn(admin);
  await admin.createPage(await admin.personalWorkspace(), "A");
  const old: Projection = { sidebarVersion: 2, libraryMetadata: 1 };
  const before = await snapshot(auth, old);
  const baseline = baselineOf(before.entries);
  const committed = mobileCatalogChangesSchema.parse(json(await changes(auth, { ...old, watermark: before.watermark, baseline })));
  const next: Projection = { ...old, extendedRevisions: true };
  const upgraded = mobileCatalogChangesSchema.parse(json(await changes(auth, { ...next, cursor: committed.cursor })));
  expect(upgraded.changes).toEqual([]);

  json(await changes(auth, { ...next, cursor: upgraded.cursor, baseline }));
  json(await changes(auth, { ...next, watermark: upgraded.watermark, baseline }));
});

it("uses the signed metadata revision to catch up a second device at the same sequence", async () => {
  const space = await admin.personalWorkspace();
  const page = await admin.createPage(space, "Multiple Library revisions");
  const firstDevice = await signIn(admin);
  const secondDevice = await signIn(admin);
  const before = await snapshot(secondDevice);
  editBody(page, "Different Library body", await admin.id());
  expect(publish()).toBe(1);
  const latest = await snapshot(firstDevice);
  expect(before.watermark.seq).toBe(latest.watermark.seq);
  expect(before.watermark.metadataRevision).not.toBe(latest.watermark.metadataRevision);
  expect(json(await changes(secondDevice, { ...metadata, watermark: before.watermark }), 409)).toMatchObject({ reason: "baseline_required" });
  const delta = mobileCatalogChangesSchema.parse(json(await changes(secondDevice, fields(before))));
  expect(delta.watermark).toEqual(latest.watermark);
  expect(ordered(applyChanges(before.entries, delta.changes))).toEqual(ordered(latest.entries));
});

it("upgrades a signed non-extended watermark and continues from its new proof", async () => {
  const auth = await signIn(admin);
  await admin.createPage(await admin.personalWorkspace(), "Page");
  const old = { ...metadata, sidebarVersion: 2 as const };
  const before = await snapshot(auth, old);
  const extended = { ...old, extendedRevisions: true };
  const upgraded = mobileCatalogChangesSchema.parse(json(await changes(auth, { ...extended, watermark: before.watermark })));
  expect(upgraded.changes).toEqual([]);
  expect(upgraded.watermark?.seq).toBe(before.watermark.seq);
  expect(upgraded.watermark?.proof).not.toBe(before.watermark.proof);
  expect(json(await changes(auth, { ...extended, cursor: upgraded.cursor }))).toEqual(upgraded);
});

const metadataSnapshotPath = `${prefix}/snapshot?libraryMetadata=1&limit=1`;
async function readFrozenMetadata(auth: Auth) {
  const initial = mobileCatalogSnapshotSchema.parse(json(await anon.request("GET", metadataSnapshotPath, undefined, auth)));
  return () => anon.request("GET", `${metadataSnapshotPath}&cursor=${initial.nextCursor!}`, undefined, auth);
}

it("rechecks the guest's author directory when a page above a shared one moves", async () => {
  const writer = await catalogMember(app, admin, "Writer");
  const writerId = await writer.id();
  const space = await admin.personalWorkspace();
  const root = await admin.createPage(space, "Private root");
  const branch = await admin.createPage(space, "Shared branch", root);
  const old = await admin.createPage(space, "Shared with the writer", branch);
  const other = await admin.createPage(space, "Private new place");
  const ancestor = await admin.createPage(space, "Ancestor", old);
  const page = await admin.createPage(space, "Shared", ancestor);
  const guest = await catalogGuest(app, admin, page);
  json(await admin.put(`/api/pages/${root}/shares`, { userId: writerId, role: "viewer" }));
  editBody(page, "Guest sees writer label once they can read a page shared with the writer", writerId);
  publish();
  const auth = await signIn(guest);
  // Somebody a page above is shared with that the guest can't open is not named.
  expect(libraryOf(await snapshot(auth), page)?.updatedByName).toBeNull();
  json(await admin.put(`/api/pages/${branch}/shares`, { userId: await guest.id(), role: "viewer" }));
  json(await admin.put(`/api/pages/${old}/shares`, { userId: writerId, role: "viewer" }));
  expect(libraryOf(await snapshot(auth), page)?.updatedByName).toBe("Writer");
  const continueSnapshot = await readFrozenMetadata(auth);
  app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(other, ancestor);
  expect(json(await continueSnapshot(), 409)).toMatchObject({ reason: "grants_changed" });
  expect(libraryOf(await snapshot(auth), page)?.updatedByName).toBeNull();
});

it.each([false, true])("rechecks author names after an off-catalog cross-space move, pruned = %s", async (pruned) => {
  const writer = await catalogMember(app, admin, "Writer");
  const reader = await catalogMember(app, admin, "Reader");
  const space = await catalogSpace(admin, "Shared workspace");
  const hidden = await admin.personalWorkspace();
  const writerId = await writer.id();
  const readerId = await reader.id();
  json(await admin.put(`/api/workspaces/${space}/members`, { userId: readerId, role: "viewer" }));
  const page = await admin.createPage(space, "Visible page with a known editor");
  const writerShare = "off-catalog-row";
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, title, kind) VALUES (?, ?, 'Writer share', 'row')").run(writerShare, space);
  json(await admin.put(`/api/pages/${writerShare}/shares`, { userId: writerId, role: "viewer" }));
  editBody(page, "Edited by writer", writerId);
  publish();
  const auth = await signIn(reader);
  expect(libraryOf(await snapshot(auth), page)?.updatedByName).toBe("Writer");
  const continueSnapshot = await readFrozenMetadata(auth);
  const sqlite = app.db.$client;
  sqlite.prepare("UPDATE pages SET workspace_id = ?, parent_id = NULL WHERE id = ?").run(hidden, writerShare);
  if (pruned) {
    sqlite.exec(`INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('recent', 'ambient'), ('recent', 'ambient');
      DELETE FROM mobile_catalog_changes WHERE seq < (SELECT max(seq) FROM mobile_catalog_changes)`);
  }
  expect(json(await continueSnapshot(), 409)).toMatchObject({ reason: "grants_changed" });
  expect(libraryOf(await snapshot(auth), page)?.updatedByName).toBeNull();
});
