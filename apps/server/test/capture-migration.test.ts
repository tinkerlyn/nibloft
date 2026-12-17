import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateLegacyInboxes } from "../src/capture-migration.js";
import { writeInitialContent } from "../src/collab.js";
import { attachments, favorites, pages, pageSnapshots, pageVisits, users } from "../src/db/schema.js";
import { catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { ordered, pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

it("purges legacy Inbox trees transactionally, keeps other destinations, and removes replica references", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const member = await catalogMember(app, owner, "EmptyInbox");
  const userId = await owner.id();
  const memberId = await member.id();
  const anon = new Client(app);
  const auth = bearer((await signInDevice(anon, owner)).access_token);
  const ownSpace = await owner.personalWorkspace();
  const accountSpace = ok(await owner.get("/api/account-space")).id;
  const emptySpace = ok(await member.get("/api/account-space")).id;
  const home = ok(await owner.get("/api/home")).pageId;
  const destination = await owner.createPage(ownSpace, "Capture page");

  app.db
    .insert(pages)
    .values([
      { id: "legacy", title: "Discard this old page", workspaceId: accountSpace, createdBy: userId },
      { id: "note", title: "Discardeduniqueword", workspaceId: accountSpace, parentId: "legacy", createdBy: userId },
      { id: "trashed", title: "Already trashed note", workspaceId: accountSpace, parentId: "note", deletedAt: new Date() },
      { id: "empty", title: "Empty inbox", workspaceId: emptySpace, createdBy: memberId },
    ])
    .run();
  const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: destination, title: "Capture page" } }] }] };
  writeInitialContent(app.db, "note", content);
  app.db.insert(pageSnapshots).values({ id: "old-version", pageId: "note", title: "Previous note", content }).run();
  app.db.insert(attachments).values({ id: "old-file", pageId: "note", filename: "Discardeduniquefile.txt", mimeType: "text/plain", size: 12 }).run();
  app.db.insert(favorites).values({ userId, pageId: "note", position: 0 }).run();
  app.db.insert(pageVisits).values({ userId, pageId: "note", visitedAt: new Date() }).run();
  app.db
    .update(users)
    .set({ inboxPageId: "legacy", captureTarget: { pageId: destination, values: {} } })
    .where(eq(users.id, userId))
    .run();
  app.db.update(users).set({ inboxPageId: "empty" }).where(eq(users.id, memberId)).run();
  expect(ok(await owner.get(`/api/pages/${destination}/backlinks`)).pages).toContainEqual(expect.objectContaining({ id: "note" }));
  const before = await snapshot(anon, auth);
  expect(before.entries).toContainEqual(expect.objectContaining({ type: "page", id: "note" }));

  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_inbox_cleanup BEFORE UPDATE OF inbox_page_id ON users
    BEGIN SELECT RAISE(ABORT, 'rollback test'); END;
  `);
  expect(() => migrateLegacyInboxes(app.db)).toThrow(/UPDATE users SET inbox_page_id/);
  app.db.$client.exec("DROP TRIGGER fail_inbox_cleanup");
  expect(app.db.select().from(pages).where(eq(pages.id, "note")).get()).toBeDefined();
  expect(app.db.select().from(users).where(eq(users.id, userId)).get()?.inboxPageId).toBe("legacy");

  migrateLegacyInboxes(app.db);
  const seq = () => app.db.$client.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get();
  const migrated = seq();
  migrateLegacyInboxes(app.db);
  expect(seq()).toBe(migrated);
  for (const id of ["legacy", "note", "trashed", "empty"]) {
    expect(app.db.select().from(pages).where(eq(pages.id, id)).get()).toBeUndefined();
  }
  expect(app.db.select().from(attachments).where(eq(attachments.id, "old-file")).get()).toBeUndefined();
  expect(app.db.select().from(pageSnapshots).where(eq(pageSnapshots.id, "old-version")).get()).toBeUndefined();
  expect(app.db.select().from(pageVisits).where(eq(pageVisits.pageId, "note")).all()).toEqual([]);
  expect(app.db.select().from(favorites).where(eq(favorites.pageId, "note")).all()).toEqual([]);
  expect(app.db.$client.prepare("SELECT count(*) FROM pages_fts WHERE pages_fts MATCH 'Discardeduniqueword'").pluck().get()).toBe(0);
  expect(app.db.$client.prepare("SELECT count(*) FROM attachments_fts WHERE attachments_fts MATCH 'Discardeduniquefile'").pluck().get()).toBe(0);
  expect(ok(await owner.get(`/api/pages/${destination}/backlinks`)).pages).toEqual([]);
  expect(ok(await owner.get("/api/capture/target")).target.pageId).toBe(destination);
  expect(ok(await member.get("/api/capture/target")).target).toBeNull();
  expect(app.db.select({ inbox: users.inboxPageId }).from(users).all()).toEqual([{ inbox: null }, { inbox: null }]);

  const updated = await pull(anon, auth, before, () => 50);
  expect(updated.entries).toContainEqual(expect.objectContaining({ type: "sidebar", homePageId: home, inboxPageId: null, captureTargetPageId: destination }));
  expect(updated.entries).not.toContainEqual(expect.objectContaining({ type: "page", id: "note" }));
  expect(ordered(updated.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
});

it("clears a capture destination whose page is deleted with the legacy tree", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const userId = await owner.id();
  const workspaceId = ok(await owner.get("/api/account-space")).id;
  const parent = await owner.createPage(workspaceId, "Legacy inbox");
  const child = await owner.createPage(workspaceId, "Old capture destination", parent);
  app.db
    .update(users)
    .set({ inboxPageId: parent, captureTarget: { pageId: child, values: {} } })
    .where(eq(users.id, userId))
    .run();
  migrateLegacyInboxes(app.db);
  expect(ok(await owner.get("/api/capture/target"))).toEqual({ page: null, target: null });
});

it("re-roots a Home nested under a legacy Inbox without deleting Home or its descendants", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const userId = await owner.id();
  const workspaceId = ok(await owner.get("/api/account-space")).id;
  const home = ok(await owner.get("/api/home")).pageId;
  const sibling = await owner.createPage(workspaceId, "Existing root");
  const inbox = await owner.createPage(workspaceId, "Inbox");
  const note = await owner.createPage(workspaceId, "Old note", inbox);
  ok(await owner.post(`/api/pages/${home}/move`, { parentId: note }));
  const child = await owner.createPage(workspaceId, "Home child", home);
  app.db.update(users).set({ inboxPageId: inbox }).where(eq(users.id, userId)).run();

  migrateLegacyInboxes(app.db);
  const row = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get();
  expect(row(inbox)).toBeUndefined();
  expect(row(note)).toBeUndefined();
  expect(row(home)).toMatchObject({ parentId: null, workspaceId });
  expect(row(home)!.position).toBeGreaterThan(row(sibling)!.position);
  expect(row(child)?.parentId).toBe(home);
  expect(ok(await owner.get("/api/home")).pageId).toBe(home);
});

it("preserves a legacy pointer below Home even when it is also a migration root", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const userId = await owner.id();
  const home = ok(await owner.get("/api/home")).pageId;
  const workspaceId = ok(await owner.get("/api/account-space")).id;
  const inbox = await owner.createPage(workspaceId, "Protected page", home);
  app.db.update(users).set({ inboxPageId: inbox }).where(eq(users.id, userId)).run();
  migrateLegacyInboxes(app.db);
  expect(ok(await owner.get(`/api/pages/${inbox}`)).page.parentId).toBe(home);
  expect(app.db.select().from(users).where(eq(users.id, userId)).get()?.inboxPageId).toBeNull();
});

it("clears a guest's legacy Inbox pointer without touching a shared page or someone else's notes", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const formerMember = await catalogMember(app, owner, "FormerMember");
  const formerId = await formerMember.id();
  const workspaceId = await owner.personalWorkspace();
  const parent = await owner.createPage(workspaceId, "Ordinary shared page");
  const note = await owner.createPage(workspaceId, "Someone else's note", parent);
  app.db.update(users).set({ inboxPageId: parent, role: "guest" }).where(eq(users.id, formerId)).run();

  migrateLegacyInboxes(app.db);
  expect(ok(await owner.get(`/api/pages/${note}`)).page.parentId).toBe(parent);
  expect(app.db.select().from(users).where(eq(users.id, formerId)).get()?.inboxPageId).toBeNull();
});

it("shares the device setting with web and keeps the Build 7 sidebar shape", async () => {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const auth = bearer((await signInDevice(anon, owner)).access_token);
  const path = "/api/mobile/v1/account/capture-target";
  expect((await owner.get(path)).statusCode).toBe(401);
  expect(ok(await anon.request("GET", path, undefined, auth))).toEqual({ page: null, target: null, presets: [] });
  const workspace = await owner.personalWorkspace();
  const pageId = await owner.createPage(workspace, "Notes");
  expect(ok(await anon.request("PUT", path, { target: { pageId } }, auth))).toMatchObject({ target: { pageId }, page: { id: pageId } });
  expect(ok(await owner.get("/api/capture/target"))).toMatchObject({ target: { pageId }, page: { id: pageId } });
  expect((await snapshot(anon, auth)).entries).toContainEqual(expect.objectContaining({ type: "sidebar", inboxPageId: null, captureTargetPageId: pageId }));
});
