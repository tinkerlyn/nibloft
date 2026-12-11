import { AccountRecovery } from "../../src/account/recovery/flow";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFilePage } from "../../../server/src/file-pages.ts";
import { fileStore } from "../../../server/src/files.ts";
import { listDescendants } from "../../../server/src/pages.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { readLifecycleRevision, saveDeltaRevisions } from "../../src/page-actions/revisions";
import { readTrashExtent } from "../../src/page-actions/trashPaging";
import { applyChanges, base64url, markReset, readCatalogState, readFrames } from "../../src/sync/catalog";
import { appendDocumentUpdate, ReplicaError } from "../../src/storage";
import { PageActions } from "../../src/page-actions/edits";
import { headerMenu, lifecycleMenu } from "../../src/page-actions/model";
import { mobileCatalogRevisionsSchema, mobileDeviceCommandBatchSchema } from "../../src/reuse/contracts";
import { tIn } from "../../src/reuse/i18n";
import { canMovePage, canOrganise, sidebarPageMenuActions } from "../../src/reuse/sidebar";
import { SidebarEdits } from "../../src/sidebar/edits";
import { buildSidebar, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { ReplicaManager } from "../../src/storage/manager";
import { pendingSyncWork, planBatch } from "../../src/sync/outbox";
import { SyncEngine } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const api = (id) => "/api/pages/" + id;
const stop = [];
const t = (key, vars) => tIn("en", key, vars);
afterEach(async () => {
  for (const close of stop.splice(0).reverse()) await close();
});

async function fixture() {
  const app = await makeApp();
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const space = await catalogSpace(owner, "Page controls");
  const root = await mkdtemp(join(tmpdir(), "nibloft-page-actions-"));
  stop.push(async () => {
    await app.close();
    app.db.$client.close();
    await rm(app.config.dataDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  const files = nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  let time = Date.now();

  async function open(browser = owner, independent = false, hooks = {}) {
    const activeFiles = independent ? nodeFiles(join(root, randomUUID())) : files;
    let storage = independent ? new ReplicaManager(nodeSql, activeFiles) : manager;
    let headers = bearer((await signInDevice(anon, browser)).access_token);
    const identity = { canonicalOrigin: "https://localhost:3000", instanceId: "0".repeat(32), accountId: await browser.id() };
    let online = true;
    let loseReply = false;
    let sidebarAvailable = true;
    let pageActionsAvailable = hooks.extended === true;
    const coverUploads = [];
    const prepareCalls = [];
    const dispatches = [];
    const replies = [];
    const revisionRequests = [];
    const bulkRequests = [];
    const statuses = [];
    async function request(method, path, body, extraHeaders) {
      if (!online) throw new ConnectionError("offline");
      const response = await anon.request(method, "/api/mobile/v1" + path, body, { ...headers, ...extraHeaders });
      statuses.push(response.statusCode);
      if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
      return response.json();
    }
    const services = {
      transport: {
        session: async () => (await request("GET", "/sessions/current")).session.id,
        sidebarProjection: () => true,
        supportsSidebarCommands: () => sidebarAvailable,
        supportsPageAction: () => pageActionsAvailable,
        lifecycleRevisions: () => hooks.extended === true,
        coverRevisions: () => hooks.extended === true,
        async prepareCover(pageId, { generation }, draft, stage, signal) {
          prepareCalls.push(pageId);
          if (hooks.beforePrepare) await hooks.beforePrepare(signal);
          if (hooks.failPrepare) throw hooks.failPrepare;
          if (draft.kind === "photo")
            return request("POST", "/covers/photo?" + new URLSearchParams({ pageId, incarnation: generation }), { source: draft.source, id: draft.id });
          coverUploads.push({ pageId, hash: stage.hash });
          const boundary = "nibloft-test-cover";
          const body = Buffer.concat([
            Buffer.from(
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${draft.filename}"\r\nContent-Type: ${draft.contentType}\r\n\r\n`,
            ),
            await readFile(stage.path),
            Buffer.from(`\r\n--${boundary}--\r\n`),
          ]);
          const upload = () =>
            request("POST", "/covers/upload?" + new URLSearchParams({ pageId, incarnation: generation }), body, {
              "content-type": "multipart/form-data; boundary=" + boundary,
            });
          if (hooks.fillCoverDrafts) {
            hooks.fillCoverDrafts = false;
            for (let n = 0; n < 16; n++) await upload();
          }
          const result = await upload();
          await hooks.afterPrepare?.(result, signal);
          return result;
        },
        snapshot: (cursor, _session, version) =>
          request("GET", "/catalog/snapshot?sidebarVersion=" + version + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")),
        changes: (body) => {
          if (hooks.failPullAfterCover && dispatches.flat().some(({ type }) => type === "page.setCover")) throw new ConnectionError("offline");
          if (hooks.failPullAfterDelete && dispatches.flat().some(({ type }) => type === "page.deletePermanently")) throw new ConnectionError("offline");
          return request("POST", "/catalog/changes", { ...body, ...(hooks.extended && { extendedRevisions: true }) });
        },
        catalogRevisions: async (ids) => {
          bulkRequests.push(ids);
          const reply = await request("POST", "/catalog/revisions", { ids, ...(hooks.extended && { extendedRevisions: true }) });
          return mobileCatalogRevisionsSchema.parse(hooks.bulk ? hooks.bulk(reply) : reply);
        },
        trash: async (cursor) => {
          const reply = await request("GET", "/catalog/trash" + (cursor ? "?cursor=" + encodeURIComponent(JSON.stringify(cursor)) : ""));
          return hooks.trash ? hooks.trash(reply) : reply;
        },
        personal: hooks.personal ? { support: () => ({ stream: false }) } : undefined,
        commands: async (body) => {
          await hooks.beforeCommands?.(body);
          if (hooks.failCommandsOnce) {
            hooks.failCommandsOnce = false;
            throw new ConnectionError("unauthorized", { delivery: "unsent" });
          }
          dispatches.push(body.commands);
          const result = await request("POST", "/commands", body);
          replies.push(result.outcomes);
          if (loseReply) {
            loseReply = false;
            throw new ConnectionError("timeout");
          }
          return hooks.commandReply ? hooks.commandReply(result) : result;
        },
        revisions: async (id, _session, field) => {
          revisionRequests.push({ id, field });
          const read = () => request("GET", "/commands/revisions?id=" + encodeURIComponent(id) + (field ? "&field=" + field : ""));
          return hooks.revision ? hooks.revision(id, field, read) : read();
        },
      },
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
      now: () => time,
      jitter: () => 0.5,
      coverPreparationAllowed: () => hooks.coverPreparationAllowed ?? true,
      coverPreparationFinished: hooks.coverPreparationFinished,
    };
    let replica = await storage.open(identity);
    let engine = SyncEngine.open(replica, services);
    stop.push(() => replica.close());
    if (hooks.personal) vi.spyOn(engine.personal, "pull").mockImplementation(hooks.personal);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    return {
      get engine() {
        return engine;
      },
      get replica() {
        return replica;
      },
      get edits() {
        return PageActions.for(engine);
      },
      dispatches,
      coverUploads,
      prepareCalls,
      files: activeFiles,
      identity,
      get storage() {
        return storage;
      },
      replies,
      revisionRequests,
      bulkRequests,
      statuses,
      advance(ms) {
        time += ms;
      },
      enablePageActions() {
        pageActionsAvailable = true;
      },
      disablePageActions() {
        pageActionsAvailable = false;
      },
      disableSidebar() {
        sidebarAvailable = false;
      },
      close: () => replica.close(),
      disconnect() {
        online = false;
      },
      reconnect() {
        online = true;
        time += 60_000;
      },
      loseNextReply() {
        loseReply = true;
      },
      async rotateSession() {
        headers = bearer((await signInDevice(anon, browser)).access_token);
        return engine.signedIn();
      },
      async reopen(restored = false) {
        await replica.close();
        if (restored) {
          await activeFiles.remove((await activeFiles.root()) + "/install-id");
          storage = new ReplicaManager(nodeSql, activeFiles);
        }
        replica = await storage.open(identity);
        engine = SyncEngine.open(replica, services);
      },
    };
  }
  const database = app.db.$client;
  return { app, owner, space, open, database };
}

async function makeFile(app, owner, space, parentId, kind = "page") {
  const bytes = Buffer.from("%PDF-1.4\n% Page controls fixture\n%%EOF\n");
  const attachment = {
    id: randomUUID(),
    filename: "Notes.pdf",
    mimeType: "application/pdf",
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    pageCount: 1,
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, bytes, attachment.mimeType);
  return createFilePage(app.db, app.config.dataDir, {
    id: randomUUID(),
    workspaceId: space,
    parentId,
    kind,
    title: "PDF",
    userId: await owner.id(),
    attachment,
  });
}

const menuOptions = { t, sidebarCommands: true, pageCommands: true, starred: false, home: false, creatable: ["document", "file", "notebook", "whiteboard"] };
const ids = (menu) => menu.map(({ id }) => id);
const favorites = async (engine) => (await engine.readPageTree()).favorites.map(({ id }) => id);
const trash = async (engine) => (await engine.readPageTree()).sidebar.trash.pages;

it("offers the web sidebar's lifecycle actions in order for member, editor, viewer, group member and guest", async () => {
  const { app, owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Shared page");
  const member = await catalogMember(app, owner, "Member");
  const editor = await catalogMember(app, owner, "Editor");
  const viewer = await catalogMember(app, owner, "Viewer");
  const directFull = await catalogMember(app, owner, "DirectFull");
  const groupMember = await catalogMember(app, owner, "GroupMember");
  const guest = await catalogGuest(app, owner, id);
  const { group } = ok(await owner.post("/api/admin/groups", { name: "Editors" }));
  ok(await owner.put("/api/workspaces/" + space + "/groups", { groupId: group.id, role: "editor" }));
  ok(await owner.put("/api/admin/groups/" + group.id + "/members", { userId: await groupMember.id() }));
  ok(await owner.put("/api/workspaces/" + space + "/members", { userId: await editor.id(), role: "editor" }));
  ok(await owner.put("/api/workspaces/" + space + "/members", { userId: await viewer.id(), role: "viewer" }));
  ok(await owner.put(api(id) + "/shares", { userId: await member.id(), role: "viewer" }));
  ok(await owner.put(api(id) + "/shares", { userId: await directFull.id(), role: "full" }));
  for (const browser of [member, editor, viewer, groupMember, guest, directFull]) {
    const client = await open(browser);
    const tree = await client.engine.readPageTree();
    const catalog = indexCatalog(tree);
    const page = catalog.pages.get(id);
    expect(page).toBeDefined();
    const browserSpaces = ok(await browser.get("/api/workspaces")).workspaces;
    const editable = canOrganise(browserSpaces.find((workspace) => workspace.id === space));
    const move = editable && canMovePage(page.kind, page.role);
    if (browser === directFull) expect({ editable, move }).toEqual({ editable: false, move: false });
    const expected = sidebarPageMenuActions({ editable, duplicate: true, move, imports: false }).map(
      (action) => ({ favorite: "favorite.add", duplicate: "page.duplicate", trash: "page.trash" })[action] ?? action,
    );
    expect(ids(lifecycleMenu({ ...menuOptions, page, editable }))).toEqual(expected);
    const model = buildSidebar({
      tree,
      t,
      open: new Set(),
      closed: new Set(),
      guest: browser === guest,
      admin: false,
      account: "Test",
      commands: true,
      sidebarCommands: true,
      trash: true,
      creatable: menuOptions.creatable,
    });
    const row = model.rows.find((row) => row.id === "page:" + id);
    expect(ids(row.actions).filter((action) => ["favorite.add", "copy", "page.duplicate", "rename", "move", "page.trash"].includes(action))).toEqual(expected);
  }
});

it("uses catalog revisions for offline rename and move without opening the page", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Unopened");
  const parentId = await owner.createPage(space, "Destination");
  const client = await open();
  client.disconnect();
  await client.reopen();
  const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
  const edits = new SidebarEdits(client.engine);
  expect(await edits.rename(page, "Offline title", false)).toBe("queued");
  expect(await edits.move(page, { workspaceId: space, parentId }, false)).toBe("queued");
  expect(client.revisionRequests.filter((call) => call.id === id && !call.field)).toEqual([]);
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(api(id))).page).toMatchObject({ title: "Offline title", parentId });
});

it.each([false, true])("replays favorites and a nested typed copy after reopening (lost reply %s)", async (loseReply) => {
  const { app, owner, space, open, database } = await fixture();
  ok(await owner.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  const parent = await owner.createPage(space, "Parent");
  const source = await owner.createPage(space, "Source", parent);
  const note = await owner.createPage(space, "Other");
  const viewer = await catalogMember(app, owner, "Inherited");
  const viewerId = await viewer.id();
  ok(await owner.put(api(parent) + "/shares", { userId: viewerId, role: "viewer" }));
  const direct = await catalogMember(app, owner, "Direct");
  ok(await owner.put(api(source) + "/shares", { userId: await direct.id(), role: "viewer" }));
  const nested = await owner.createPage(space, "Nested", source);
  for (const pageType of ["notebook", "whiteboard"]) {
    ok(await owner.post("/api/pages", { workspaceId: space, parentId: nested, pageType, title: pageType }));
  }
  const dbId = ok(await owner.post("/api/databases", { workspaceId: space, parentId: source, title: "Database" })).database.id;
  const row = ok(await owner.post("/api/databases/" + dbId + "/rows", { title: "Record" })).row;
  const pdf = await makeFile(app, owner, space, nested);
  const fileRow = await makeFile(app, owner, space, dbId, "row");
  const client = await open();
  client.disconnect();
  const copyId = randomUUID();
  await client.edits.favorite(source, true);
  await client.edits.favorite(note, true);
  await client.edits.reorder(note, -1);
  await client.edits.favorite(source, false);
  await client.edits.duplicate(source, copyId);
  expect(await favorites(client.engine)).toEqual([note]);
  await client.reopen();
  expect(await favorites(client.engine)).toEqual([note]);
  client.reconnect();
  if (loseReply) {
    client.loseNextReply();
    expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    await client.reopen();
    client.reconnect();
  }
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(await favorites(client.engine)).toEqual([note]);
  expect(ok(await owner.get("/api/favorites")).pages.map(({ id }) => id)).toEqual([note]);
  if (loseReply) {
    expect(client.dispatches).toHaveLength(2);
    expect(client.dispatches[1]).toEqual(client.dispatches[0]);
    expect(client.replies[1]).toEqual(client.replies[0]);
  } else expect(client.dispatches).toHaveLength(1);
  const [addSource, addNote, reorder, removeSource] = client.dispatches[0];
  expect([addNote.dependsOn, reorder.dependsOn, removeSource.dependsOn]).toEqual([[], [addSource.id, addNote.id], [addSource.id]]);
  expect(database.prepare("SELECT count(*) FROM pages WHERE parent_id = ? AND id != ?").pluck().get(parent, source)).toBe(1);
  const copies = listDescendants(app.db, copyId);
  expect(copies.map(({ title }) => title).sort()).toEqual(["Database", "Nested", "PDF", "PDF", "Record", "notebook", "whiteboard"]);
  expect(copies.find(({ title }) => title === "Record")).toMatchObject({ kind: row.kind ?? "row" });
  for (const pageType of ["notebook", "whiteboard"]) {
    const copy = copies.find((entry) => entry.pageType === pageType);
    expect(ok(await owner.get(api(copy.id) + "/body"))).toMatchObject({ pageType });
  }
  for (const entry of copies.filter(({ pageType }) => pageType === "file")) {
    const body = ok(await owner.get(api(entry.id) + "/body"));
    expect(body.sha256).toBe(ok(await owner.get(api(pdf.id) + "/body")).sha256);
    expect(body.attachmentId).not.toBe(ok(await owner.get(api(fileRow.id) + "/body")).attachmentId);
  }
  expect(ok(await viewer.get(api(copyId))).page.role).toBe("viewer");
  expect((await direct.get(api(copyId))).statusCode).toBe(404);
});

it("replays Trash exactly once after a pull removes the source and restores to the space root after its parent is trashed", async () => {
  const { owner, space, open, database } = await fixture();
  const parent = await owner.createPage(space, "Former parent");
  const child = await owner.createPage(space, "Child", parent);
  const grandchild = await owner.createPage(space, "Grandchild", child);
  ok(await owner.put("/api/favorites/" + grandchild, {}));
  const client = await open();
  client.disconnect();
  expect(await client.edits.trash(child, false)).toBe("queued");
  expect(await favorites(client.engine)).toEqual([]);
  expect((await client.engine.readPageTree()).pendingTrash).toMatchObject([{ id: child }]);
  client.reconnect();
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches[1]).toEqual(client.dispatches[0]);
  expect(client.replies[1]).toEqual(client.replies[0]);
  expect(database.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.trashed'").pluck().get(child)).toBe(1);

  client.disconnect();
  ok(await owner.delete(api(parent)));
  expect(await client.edits.restore((await trash(client.engine))[0], false)).toBe("queued");
  expect(await trash(client.engine)).toEqual([]);
  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(api(child))).page.parentId).toBeNull();
  expect(await favorites(client.engine)).toEqual([grandchild]);
  expect(await client.engine.readNotSent()).toEqual([]);
});

it("rolls back a stale lifecycle revision, reports it locally, and follows a browser permanent deletion", async () => {
  const { owner, space, open } = await fixture();
  const target = await owner.createPage(space, "Stale page");
  const client = await open();
  client.disconnect();
  expect(await client.edits.trash(target, false)).toBe("queued");
  expect(indexCatalog(await client.engine.readPageTree()).pages.has(target)).toBe(false);
  ok(await owner.delete(api(target)));
  ok(await owner.post(api(target) + "/restore"));
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const catalog = indexCatalog(await client.engine.readPageTree());
  expect(catalog.pages.has(target)).toBe(true);
  const entries = await client.engine.readNotSent();
  expect(entries).toMatchObject([{ command: { type: "page.trash" }, reason: "conflicted" }]);
  expect(describeNotSent(entries[0], catalog, t)).toMatchObject({ label: t("page.trash"), message: t("mobilePageActions.review"), canRetry: false });

  client.disconnect();
  expect(await client.edits.trash(target, false)).toBe("queued");
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect((await trash(client.engine)).map(({ id }) => id)).toContain(target);
  ok(await owner.delete(api(target) + "/permanent"));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await trash(client.engine)).toEqual([]);
  expect(await client.replica.read("SELECT * FROM sidebar_revisions WHERE page_id = ?", ["lifecycle:" + target])).toEqual([]);
  const command = { id: "01956d2c-6ba0-7bc6-8abd-0d48dc0b44fb", type: "page.delete", payload: { id: target }, base: {}, dependsOn: [] };
  expect(mobileDeviceCommandBatchSchema.shape.commands.element.safeParse(command).success).toBe(false);
});

it("prevents stale account data and successful-looking writes while frozen", async () => {
  const { app, owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Private trashed page");
  ok(await owner.delete(api(id)));
  const client = await open();
  expect((await trash(client.engine)).map(({ id }) => id)).toEqual([id]);
  const other = await catalogMember(app, owner, "OtherPerson");
  const otherClient = await open(other);
  expect(await trash(otherClient.engine)).toEqual([]);
  const [entry] = await trash(client.engine);
  expect(await client.engine.lifecycleRevision(id, Date.parse(entry.deletedAt), false)).toBeDefined();
  client.engine.freeze();
  expect(await client.engine.lifecycleRevision(id, Date.parse(entry.deletedAt), false)).toBeUndefined();
  expect((await client.engine.readPageTree()).sidebar).toBeUndefined();
  expect(await client.engine.loadTrash(null)).toBeUndefined();
  await expect(client.engine.enqueue({ type: "favorite.add", payload: { id }, base: {}, dependsOn: [] })).rejects.toThrow("recovery");
});

it("uses full access for destructive commands but still offers an editor's header rename and permitted copy", async () => {
  const { app, owner, space, open } = await fixture();
  const parent = await owner.createPage(space, "Shared parent");
  const id = await owner.createPage(space, "Shared child", parent);
  const editor = await catalogMember(app, owner, "PageEditor");
  ok(await owner.put(api(parent) + "/shares", { userId: await editor.id(), role: "editor" }));
  const client = await open(editor);
  const { pages } = indexCatalog(await client.engine.readPageTree());
  const page = pages.get(id);
  expect(ids(headerMenu({ ...menuOptions, page, editable: false }, pages.get(parent)))).toEqual(["favorite.add", "copy", "page.duplicate", "rename"]);
});

it.each([0, 1])("reconciles two offline devices in reconnect order %s", async (first) => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Trashed by two devices");
  const clients = [await open(), await open(owner, true)];
  for (const client of clients) {
    client.disconnect();
    expect(await client.edits.trash(id, false)).toBe("queued");
    await client.reopen();
  }
  for (const client of [clients[first], clients[1 - first]]) {
    client.reconnect();
    expect(await client.engine.sync()).toEqual({ phase: "idle" });
    expect((await trash(client.engine)).map((page) => page.id)).toEqual([id]);
    expect(client.dispatches).toHaveLength(1);
  }
  expect(await clients[first].engine.readNotSent()).toEqual([]);
  expect(await clients[1 - first].engine.readNotSent()).toMatchObject([{ reason: "conflicted" }]);
  expect(database.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.trashed'").pluck().get(id)).toBe(1);
});

it("uses a preloaded location revision to move a locked page offline", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Locked");
  const parentId = await owner.createPage(space, "Destination");
  ok(await owner.patch(api(id), { locked: true }));
  const client = await open();
  client.disconnect();
  const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
  expect(page.locked).toBe(true);
  expect(await new SidebarEdits(client.engine).move(page, { workspaceId: space, parentId }, false)).toBe("queued");
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(api(id))).page).toMatchObject({ locked: true, parentId });
});

it("replays unsent Favourite and Duplicate after sign-in and keeps Trash for review", async () => {
  const { owner, space, open } = await fixture();
  const source = await owner.createPage(space, "Source");
  const original = await open();
  original.disconnect();
  const copyId = randomUUID();
  await original.edits.favorite(source, true);
  await original.edits.duplicate(source, copyId);
  expect(await original.edits.trash(source, false)).toBe("queued");
  await original.close();
  const fresh = await open();
  expect(fresh.dispatches.flat().map(({ type }) => type)).toEqual(["favorite.add", "page.duplicate"]);
  expect(await fresh.engine.readNotSent()).toMatchObject([{ command: { type: "page.trash" }, reason: "edit_base_requires_review" }]);
  expect(ok(await owner.get(api(copyId))).page.id).toBe(copyId);
  expect(await favorites(fresh.engine)).toEqual([source]);
});

it("reuses the exact sent envelope after a catalog pull removes a dependency proof", async () => {
  const { owner, space, open } = await fixture();
  const client = await open();
  const id = randomUUID();
  const creation = await new SidebarEdits(client.engine).create({
    id,
    workspaceId: space,
    parentId: null,
    title: "Offline source",
    linkInParent: false,
  });
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  await client.engine.enqueue({ type: "favorite.add", payload: { id }, base: {}, dependsOn: [creation] });
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  ok(await owner.delete(api(id)));
  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches[2]).toEqual(client.dispatches[1]);
  expect(client.replies[2]).toEqual(client.replies[1]);
  expect(await favorites(client.engine)).toEqual([]);
  expect(await client.engine.readNotSent()).toEqual([]);
});

it("pages past the first fifty trashed pages online and keeps the first page in the offline replica", async () => {
  const { owner, space, open } = await fixture();
  for (let index = 0; index < 52; index++) {
    const id = await owner.createPage(space, "Trashed note " + index);
    ok(await owner.delete(api(id)));
  }
  const client = await open();
  const first = await client.engine.loadTrash(null);
  expect(first.pages).toHaveLength(50);
  expect(first.cursor).not.toBeNull();
  const last = await client.engine.loadTrash(first.cursor);
  expect(last.pages).toHaveLength(2);
  expect(last.cursor).toBeNull();
  expect(new Set([...first.pages, ...last.pages].map(({ id }) => id)).size).toBe(52);
  client.disconnect();
  await client.reopen();
  const cached = (await client.engine.readPageTree()).sidebar.trash;
  expect(cached).toEqual({ pages: first.pages, more: true });
});

it("takes a changed field base from the catalog delta and can rename again offline", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Initial");
  const client = await open();
  expect(client.bulkRequests.flat()).toContain(id);
  const requests = client.bulkRequests.length;
  ok(await owner.patch(api(id), { title: "Changed in browser" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.bulkRequests).toHaveLength(requests);
  client.disconnect();
  const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
  expect(await new SidebarEdits(client.engine).rename(page, "Offline again", false)).toBe("queued");
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(api(id))).page.title).toBe("Offline again");
});

it("holds optimistic favorites if the server withdraws sidebar command support", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Page");
  const client = await open();
  client.disconnect();
  await client.edits.favorite(id, true);
  expect(await favorites(client.engine)).toEqual([id]);
  client.disableSidebar();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches).toEqual([]);
  expect(await favorites(client.engine)).toEqual([]);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "sidebar_commands_unavailable" }]);
});

it("keeps an unrelated offline favourite when an earlier favourite is refused", async () => {
  const { owner, space, open } = await fixture();
  const gone = await owner.createPage(space, "Trashed meanwhile");
  const kept = await owner.createPage(space, "Still here");
  const client = await open();
  client.disconnect();
  await client.edits.favorite(gone, true);
  await client.edits.favorite(kept, true);
  ok(await owner.delete(api(gone)));
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get("/api/favorites")).pages.map(({ id }) => id)).toEqual([kept]);
  expect(await favorites(client.engine)).toEqual([kept]);
  expect(await client.engine.readNotSent()).toMatchObject([{ command: { payload: { id: gone } }, reason: "no_permission" }]);
});

it("reports access denied when a queued copy loses its source grant", async () => {
  const { app, owner, space, open } = await fixture();
  const member = await catalogMember(app, owner, "Member");
  const memberId = await member.id();
  ok(await owner.put("/api/workspaces/" + space + "/members", { userId: memberId, role: "editor" }));
  const source = await owner.createPage(space, "Source");
  const client = await open(member);
  client.disconnect();
  const copyId = randomUUID();
  await client.edits.duplicate(source, copyId);
  ok(await owner.delete("/api/workspaces/" + space + "/members/" + memberId));
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const held = await client.engine.readNotSent();
  const catalog = indexCatalog(await client.engine.readPageTree());
  expect(catalog.pages.has(copyId)).toBe(false);
  expect((await owner.get(api(copyId))).statusCode).toBe(404);
  expect(held).toMatchObject([{ reason: "no_permission" }]);
  expect(describeNotSent(held[0], catalog, t).message).toBe(t("error.forbidden"));
});

it("does not copy again after losing a duplicate reply and signing in with a new lineage", async () => {
  const { owner, space, open, database } = await fixture();
  const source = await owner.createPage(space, "Source");
  const original = await open();
  const copyId = randomUUID();
  await original.edits.duplicate(source, copyId);
  original.loseNextReply();
  expect(await original.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await original.close();
  const fresh = await open();
  expect(fresh.dispatches).toEqual([]);
  expect(await fresh.engine.readNotSent()).toMatchObject([{ reason: "delivery_unconfirmed_after_reset" }]);
  expect(ok(await owner.get(api(copyId))).page.id).toBe(copyId);
  expect(database.prepare("SELECT count(*) FROM pages WHERE workspace_id = ? AND id != ?").pluck().get(space, source)).toBe(1);
});

it("rolls back Trash when full access is reduced to editor before replay", async () => {
  const { app, owner, space, open } = await fixture();
  const member = await catalogMember(app, owner, "Sharee");
  const id = await owner.createPage(space, "Shared");
  const userId = await member.id();
  ok(await owner.put(api(id) + "/shares", { userId, role: "full" }));
  const client = await open(member);
  client.disconnect();
  expect(await client.edits.trash(id, false)).toBe("queued");
  expect(indexCatalog(await client.engine.readPageTree()).pages.has(id)).toBe(false);
  ok(await owner.put(api(id) + "/shares", { userId, role: "editor" }));
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(indexCatalog(await client.engine.readPageTree()).pages.get(id)?.role).toBe("editor");
  expect((await owner.get(api(id))).statusCode).toBe(200);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "no_permission" }]);
});

it("reports unconfirmed delivery if support is withdrawn after a lost Trash receipt", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Uncertain");
  const client = await open();
  expect(await client.edits.trash(id, true)).toBe("queued");
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  client.disableSidebar();
  client.advance(60_000);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const held = await client.engine.readNotSent();
  expect(held).toMatchObject([{ reason: "sidebar_delivery_unconfirmed" }]);
  expect(describeNotSent(held[0], indexCatalog(await client.engine.readPageTree()), t).message).toBe(t("mobilePageActions.unconfirmed"));
  expect((await trash(client.engine)).map(({ id }) => id)).toEqual([id]);
  expect(client.dispatches).toHaveLength(1);
});

it("uses the create receipt to Trash an offline-created page after reopening", async () => {
  const { owner, space, open, database } = await fixture();
  const client = await open();
  client.disconnect();
  const id = randomUUID();
  const create = await new SidebarEdits(client.engine).create({ id, workspaceId: space, parentId: null, title: "Offline", linkInParent: false });
  expect(await client.edits.trash(id, false)).toBe("queued");
  expect(indexCatalog(await client.engine.readPageTree()).pages.has(id)).toBe(false);
  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const [batch] = client.dispatches;
  expect(batch[1]).toMatchObject({ type: "page.trash", dependsOn: [create], base: { lifecycle: { commandId: create } } });
  expect(await client.engine.readNotSent()).toEqual([]);
  expect((await trash(client.engine)).map(({ id }) => id)).toEqual([id]);
  expect((await owner.get(api(id))).statusCode).toBe(404);
  expect(database.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.trashed'").pluck().get(id)).toBe(1);
});

it("makes Duplicate depend on its offline-created source", async () => {
  const { owner, space, open } = await fixture();
  const client = await open();
  client.disconnect();
  const id = randomUUID();
  const copyId = randomUUID();
  const create = await new SidebarEdits(client.engine).create({ id, workspaceId: space, parentId: null, title: "Offline", linkInParent: false });
  await client.edits.duplicate(id, copyId);
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches[0][1]).toMatchObject({ type: "page.duplicate", dependsOn: [create] });
  expect((await owner.get(api(copyId))).statusCode).toBe(200);
});

it("shares the 50-read warmup budget between lifecycle and location and keeps it across relaunch", async () => {
  const { owner, space, open } = await fixture();
  const ids = [];
  for (let i = 0; i < 400; i++) {
    const id = await owner.createPage(space, "Page " + i);
    if (i < 50) ok(await owner.patch(api(id), { locked: true }));
    ids.push(id);
  }
  const client = await open();
  expect(client.revisionRequests).toHaveLength(50);
  const preferred = ids
    .filter((id) => !client.revisionRequests.some((request) => request.id === id))
    .sort()
    .at(-1);
  for (let pass = 0; pass < 6; pass++) {
    client.advance(30_000);
    if (pass === 2) await client.reopen();
    expect(await client.engine.sync()).toEqual({ phase: "idle" });
  }
  expect(client.revisionRequests).toHaveLength(50);
  expect(client.statuses).not.toContain(429);
  client.engine.prioritizePageAction(preferred);
  client.advance(10 * 60_000);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.revisionRequests[50].id).toBe(preferred);
  expect(client.revisionRequests).toHaveLength(100);
});

it.each(["404", "mismatch"])("backs off a warmup target after a %s across the next window", async (failure) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Stale target");
  const client = await open(owner, false, {
    async revision(target, field, read) {
      if (target !== id || field !== "lifecycle") return read();
      if (failure === "404") throw new ConnectionError("api_error", { status: 404 });
      const reply = await read();
      reply.fields.lifecycle.value = 123;
      return reply;
    },
  });
  const count = () => client.revisionRequests.filter((call) => call.id === id && call.field === "lifecycle").length;
  expect(count()).toBe(1);
  client.advance(11 * 60_000);
  await client.reopen();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(count()).toBe(1);
  client.advance(20 * 60_000);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(count()).toBe(2);
});

it("isolates warmup transport errors and completes the personal pull", async () => {
  const { owner, space, open } = await fixture();
  await owner.createPage(space, "Page");
  const personal = vi.fn(async () => {});
  const client = await open(owner, false, {
    personal,
    bulk() {
      throw new ConnectionError("throttled", { status: 429 });
    },
  });
  expect(client.bulkRequests.length).toBeGreaterThan(0);
  expect(personal).toHaveBeenCalledTimes(1);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(personal).toHaveBeenCalledTimes(2);
});

it("prefers an available bulk lifecycle observation and skips its single-page read", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Page with bulk lifecycle");
  const client = await open(owner, false, {
    bulk(reply) {
      const match = reply.pages.find((page) => page.id === id);
      match.fields.lifecycle = { value: null, revision: match.fields.title.revision };
      return reply;
    },
  });
  expect(client.revisionRequests.filter((call) => call.id === id)).toEqual([]);
  expect(await client.engine.lifecycleRevision(id, null, false)).toMatchObject({ target: { fields: { lifecycle: { value: null } } } });
});

it("falls back to the scoped cached lifecycle revision after a flaky online read", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Cache fallback");
  let flaky = false;
  const client = await open(owner, false, {
    revision(target, _field, read) {
      if (target === id && flaky) throw new ConnectionError("timeout");
      return read();
    },
  });
  flaky = true;
  expect(await client.edits.trash(id, true)).toBe("queued");
  flaky = false;
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect((await trash(client.engine)).map(({ id }) => id)).toEqual([id]);
});

it("rejects a changed online lifecycle value without falling back to the old observation", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Already trashed remotely");
  const client = await open();
  ok(await owner.delete(api(id)));
  expect(await client.edits.trash(id, true)).toBe("refreshTrash");
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(await client.engine.lifecycleRevision(id, 1, false)).toBeUndefined();
});

it("preserves a matching locked Move revision when a delta omits location", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Locked page");
  const parentId = await owner.createPage(space, "Destination");
  ok(await owner.patch(api(id), { locked: true }));
  const client = await open();
  const cached = await client.engine.readSidebarRevision(id);
  const { target } = await client.engine.revisions(id);
  const page = indexCatalog(await client.engine.readPageTree()).pages.get(id);
  const catalog = await client.replica.readSnapshot(readCatalogState);
  await client.replica.write((tx) =>
    saveDeltaRevisions(
      tx,
      {
        watermark: catalog.watermark,
        changes: [{ type: "upsert", entry: page, revisions: { title: target.fields.title.revision, icon: target.fields.icon.revision } }],
      },
      catalog.session,
    ),
  );
  expect((await client.engine.readSidebarRevision(id)).target.fields.location).toEqual(cached.target.fields.location);
  client.disconnect();
  expect(await new SidebarEdits(client.engine).move(page, { workspaceId: space, parentId }, false)).toBe("queued");
});

it("refuses Trash locally while a descendant has unsent document edits", async () => {
  const { owner, space, open } = await fixture();
  const root = await owner.createPage(space, "Parent");
  const child = await owner.createPage(space, "Unsent child", root);
  const client = await open();
  await client.replica.write((tx) => appendDocumentUpdate(tx, { pageId: child, operationId: "unsent", bytes: new Uint8Array([0, 0]), origin: "local" }));
  expect(await client.edits.trash(root, false)).toBe("unsentDocument");
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(indexCatalog(await client.engine.readPageTree()).pages.has(root)).toBe(true);
  expect(await client.replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "unsent" }]);
});

it("rolls back queued Trash if document edits become pending before dispatch", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Queued Trash");
  const client = await open();
  expect(await client.edits.trash(id, false)).toBe("queued");
  await client.replica.write((tx) => appendDocumentUpdate(tx, { pageId: id, operationId: "later", bytes: new Uint8Array([0, 0]), origin: "local" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches).toEqual([]);
  const held = await client.engine.readNotSent();
  const catalog = indexCatalog(await client.engine.readPageTree());
  expect(catalog.pages.has(id)).toBe(true);
  expect(held).toMatchObject([{ reason: "trash_unsent_document" }]);
  expect(describeNotSent(held[0], catalog, t).message).toBe(t("mobilePageActions.unsentDocument"));
});

it("hides Trash and pending sidebar work during a reset and rejects new sidebar enqueue", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Live");
  const deleted = await owner.createPage(space, "In Trash");
  ok(await owner.delete(api(deleted)));
  const client = await open();
  await client.edits.favorite(id, true);
  expect(await favorites(client.engine)).toEqual([id]);
  expect(await client.engine.readSidebarRevision(id)).toBeDefined();
  expect(await readLifecycleRevision(client.replica, id, null)).toBeDefined();
  const requests = client.revisionRequests.length;
  await client.replica.write((tx) => markReset(tx, "grants_changed"));
  expect((await client.engine.readPageTree()).sidebar.trash).toBeUndefined();
  expect(await favorites(client.engine)).toEqual([]);
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(await client.engine.readSidebarRevision(id)).toBeUndefined();
  expect(await readLifecycleRevision(client.replica, id, null)).toBeUndefined();
  expect(await client.engine.lifecycleRevision(id, null, true)).toBeUndefined();
  expect(client.revisionRequests).toHaveLength(requests);
  await expect(client.engine.enqueue({ type: "favorite.remove", payload: { id }, base: {}, dependsOn: [] })).rejects.toThrow("Refresh the account");
});

it("hides an account's Trash and refuses writes while its recovery marker exists", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Trash in recovery");
  ok(await owner.delete(api(id)));
  const client = await open();
  const [entry] = await trash(client.engine);
  await client.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'choice')");
  });
  expect((await client.engine.readPageTree()).sidebar).toBeUndefined();
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(await client.engine.lifecycleRevision(id, Date.parse(entry.deletedAt), true)).toBeUndefined();
  expect(await client.engine.loadTrash(null)).toBeUndefined();
  await expect(client.engine.enqueue({ type: "favorite.add", payload: { id }, base: {}, dependsOn: [] })).rejects.toThrow("recovery");
});

it("hides backed-up Trash and its queue until the replica is validated again", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Trashed before backup");
  ok(await owner.delete(api(id)));
  const client = await open();
  const [entry] = await trash(client.engine);
  await client.engine.enqueue({ type: "favorite.add", payload: { id }, base: {}, dependsOn: [] });
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSentCount()).toBe(1);
  expect(await client.edits.restore(entry, false)).toBe("queued");
  await client.reopen(true);
  expect(client.replica.restoredFromBackup).toBe(true);
  expect((await client.engine.readPageTree()).sidebar).toBeUndefined();
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(await client.engine.readNotSentCount()).toBe(0);
  expect(await client.engine.lifecycleRevision(id, Date.parse(entry.deletedAt), false)).toBeUndefined();
  await expect(client.engine.enqueue({ type: "favorite.add", payload: { id }, base: {}, dependsOn: [] })).rejects.toThrow("Refresh the account");
});

it("requires a live full-access frame before using a cached offline lifecycle proof", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Full access");
  const client = await open();
  expect(await client.engine.lifecycleRevision(id, null, false)).toBeDefined();
  await client.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames", key: "page:" + id }, "UPDATE sync_frames SET frame = json_set(frame, '$.role', 'editor') WHERE key = ?", [
      "page:" + id,
    ]);
  });
  expect(await client.engine.lifecycleRevision(id, null, false)).toBeUndefined();
  expect(await client.edits.trash(id, false)).toBe("needsRevision");
});

it("queues at most one Trash and one Restore per page while its lifecycle change is pending", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Active");
  const deleted = await owner.createPage(space, "Trashed");
  ok(await owner.delete(api(deleted)));
  const client = await open();
  const [entry] = await trash(client.engine);
  expect(await Promise.all([client.edits.trash(id, false), client.edits.trash(id, false)])).toEqual(["queued", "unchanged"]);
  expect(await Promise.all([client.edits.restore(entry, false), client.edits.restore(entry, false)])).toEqual(["queued", "unchanged"]);
  expect((await client.engine.readPendingPageCommands()).map(({ type }) => type)).toEqual(["page.trash", "page.restore"]);
});

it.each(["title", "icon", "location"])("does not cache a bulk %s revision for a value different from the displayed page", async (field) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Mismatch");
  const kept = await owner.createPage(space, "Still matches");
  const client = await open(owner, false, {
    bulk(reply) {
      const row = reply.pages.find((entry) => entry.id === id);
      row.fields[field].value = field === "location" ? { ...row.fields.location.value, position: 100 } : "Changed meanwhile";
      return reply;
    },
  });
  expect(await client.engine.readSidebarRevision(id)).toBeUndefined();
  expect(await client.engine.readSidebarRevision(kept)).toBeDefined();
});

it("drops the former lifecycle revision when a live page is removed from the catalog", async () => {
  const { app, owner, space, open } = await fixture();
  const browser = await catalogMember(app, owner, "GuestReader");
  const userId = await browser.id();
  const id = await owner.createPage(space, "Private later");
  ok(await owner.put(api(id) + "/shares", { userId, role: "full" }));
  const client = await open(browser);
  expect(await client.replica.read("SELECT * FROM sidebar_revisions WHERE page_id = ?", ["lifecycle:" + id])).toHaveLength(1);
  ok(await owner.delete(api(id) + "/shares/" + userId));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.replica.read("SELECT * FROM sidebar_revisions WHERE page_id = ?", ["lifecycle:" + id])).toEqual([]);
});

it("rejects a Trash result if the replica generation changes during the page request", async () => {
  const { owner, open } = await fixture();
  let replica;
  const client = await open(owner, false, {
    async trash(reply) {
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET watermark = json_set(watermark, '$.incarnation', ?)", ["f".repeat(32)]);
      });
      return reply;
    },
  });
  replica = client.replica;
  expect(await client.engine.loadTrash(null)).toBeUndefined();
});

it("rejects a Trash continuation supplied for another generation", async () => {
  const { owner, open } = await fixture();
  const client = await open(owner, false, {
    trash: (reply) => ({ ...reply, cursor: { stream: "trash", generation: "f".repeat(32), position: "synthetic" } }),
  });
  expect(await client.engine.loadTrash(null)).toBeUndefined();
});

it("reloads the already-loaded Trash extent when a catalog change invalidates its cursor", async () => {
  const { owner, space, open } = await fixture();
  for (let index = 0; index < 52; index++) ok(await owner.delete(api(await owner.createPage(space, "Trashed " + index))));
  const client = await open();
  const before = await client.engine.readPageTree();
  const first = await readTrashExtent((cursor) => client.engine.loadTrash(cursor), 52);
  expect(first.pages).toHaveLength(52);
  ok(await owner.delete(api(await owner.createPage(space, "Newest"))));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const after = await client.engine.readPageTree();
  expect(after.trashScope).toBe(before.trashScope);
  expect(after.catalogStamp).not.toBe(before.catalogStamp);
  const loaded = await readTrashExtent((cursor) => client.engine.loadTrash(cursor), first.pages.length);
  expect(loaded.pages).toHaveLength(53);
  expect(loaded.pages[0].title).toBe("Newest");
});

it("requires a fresh action instead of retrying a held sidebar draft", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Gone");
  const client = await open();
  const command = await client.edits.favorite(id, true);
  ok(await owner.delete(api(id)));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  await expect(client.engine.resubmitNotSent(command)).rejects.toThrow("Review the current page");
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
});

it("splits favourite reorders when their combined IDs exceed the device batch limit", async () => {
  const { open } = await fixture();
  const client = await open();
  const pageIds = Array.from({ length: 600 }, (_, index) => "old-" + index);
  for (const order of [pageIds, [...pageIds].reverse()]) {
    await client.engine.enqueue({ type: "favorites.reorder", payload: { pageIds: order }, base: {}, dependsOn: [] });
  }
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches.map((batch) => batch.length)).toEqual([1, 1]);
  expect(client.replies.flat().every(({ outcome }) => outcome === "applied")).toBe(true);
});

it("excludes pending changes to unlisted favourites from a reorder", async () => {
  const { owner, space, open } = await fixture();
  const gone = await owner.createPage(space, "Trashed meanwhile");
  const first = await owner.createPage(space, "First");
  const second = await owner.createPage(space, "Second");
  const client = await open();
  client.disconnect();
  await client.edits.favorite(gone, true);
  await client.edits.favorite(gone, false);
  await client.edits.favorite(first, true);
  await client.edits.favorite(second, true);
  await client.edits.reorder(second, -1);
  ok(await owner.delete(api(gone)));
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get("/api/favorites")).pages.map(({ id }) => id)).toEqual([second, first]);
  expect((await client.engine.readNotSent()).map(({ reason }) => reason)).toEqual(["no_permission", "dependency_failed"]);
});

it("purges both edit and lifecycle observations in the page removal transaction", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Removed");
  const client = await open();
  const { frames, catalog } = await client.replica.readSnapshot(function* (tx) {
    return { frames: yield* readFrames(tx), catalog: yield* readCatalogState(tx) };
  });
  const position = frames.findIndex((frame) => frame.type === "page" && frame.id === id);
  const bytes = new Uint8Array(Math.ceil(frames.length / 8));
  bytes[Math.floor(position / 8)] = 1 << (position % 8);
  expect(await client.replica.read("SELECT * FROM sidebar_revisions WHERE page_id IN (?, ?)", [id, "lifecycle:" + id])).toHaveLength(2);
  await applyChanges(
    client.replica,
    catalog.session,
    frames,
    {
      changes: [{ type: "remove", mask: base64url(bytes) }],
      watermark: { ...catalog.watermark, frameCount: catalog.watermark.frameCount - 1 },
      cursor: catalog.cursor,
    },
    Date.now(),
  );
  expect(await client.replica.read("SELECT * FROM sidebar_revisions WHERE page_id IN (?, ?)", [id, "lifecycle:" + id])).toEqual([]);
});

it("honors the warmup Retry-After before reading revisions for another page", async () => {
  const { owner, space, open } = await fixture();
  const first = await owner.createPage(space, "First page");
  const client = await open(owner, false, {
    revision(id, _field, read) {
      if (id === first) throw new ConnectionError("throttled", { status: 429, retryAfterMs: 60_000 });
      return read();
    },
  });
  const second = await owner.createPage(space, "Second page");
  client.advance(30_000);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.revisionRequests.some(({ id }) => id === second)).toBe(false);
  client.advance(30_001);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.revisionRequests.some(({ id }) => id === second)).toBe(true);
});

const extended = { extended: true };
const coverFixture = {
  filename: "cover.png",
  contentType: "image/png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZkAAAAASUVORK5CYII=",
};
const frame = async (client, id) => indexCatalog(await client.engine.readPageTree()).pages.get(id);
const readCoverDrafts = (client) => client.replica.read("SELECT hash, size, prepared, retry_at, attempts FROM page_cover_drafts ORDER BY command_id");
const coverBytes = Buffer.from(coverFixture.base64, "base64");
const coverHash = (bytes = coverBytes) => createHash("sha256").update(bytes).digest("hex");
async function queueCover(client, id, bytes = coverBytes, online = false, contentType = "image/png") {
  return client.edits.pickCover(await frame(client, id), online, async (path) => {
    await writeFile(path, bytes);
    return { filename: "cover.png", contentType, size: bytes.length, hash: coverHash(bytes) };
  });
}
const draftTitle = async (client) =>
  (await client.engine.readNotSent()).map((entry) => describeNotSent(entry, indexCatalog({ spaces: [], shared: [], favorites: [], recents: [] }), t));

async function syncCovers(client) {
  let state = await client.engine.sync();
  for (let work = client.engine.drainCoverPreparation(); work; work = client.engine.drainCoverPreparation()) {
    await work;
    state = await client.engine.sync();
  }
  return state;
}

it("retains a pending permanent deletion and local bytes until an exact replay of the applied receipt", async () => {
  const { app, owner, space, open, database } = await fixture();
  ok(await owner.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  const root = await owner.createPage(space, "Trashed tree");
  const child = await owner.createPage(space, "Child", root);
  const pdf = await makeFile(app, owner, space, child);
  const notebook = ok(await owner.post("/api/pages", { workspaceId: space, parentId: child, pageType: "notebook", title: "Notebook" })).page;
  const file = ok(await owner.get(api(pdf.id) + "/body")).attachmentId;
  ok(await owner.delete(api(root)));
  const client = await open(owner, false, extended);
  const [entry] = await trash(client.engine);
  expect(entry.id).toBe(root);
  expect(client.bulkRequests.flat()).toContain(root);
  expect(client.revisionRequests).toEqual([]);

  const bytes = new Uint8Array([9, 8, 7]);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const stage = await client.replica.createStaging();
  await client.replica.appendStaging(stage, bytes);
  await client.replica.publishBlob(stage, { hash, size: bytes.length, owner: root });
  client.disconnect();
  expect(await client.edits.deletePermanently(entry, false)).toBe("queued");
  expect(await client.edits.deletePermanently(entry, false)).toBe("unchanged");
  expect(await client.edits.restore(entry, false)).toBe("unchanged");
  await client.reopen();
  expect((await client.engine.readPageTree()).deletingTrash).toMatchObject([{ id: root }]);
  expect(await client.replica.originalPath(hash)).not.toBeNull();

  client.reconnect();
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(database.prepare("SELECT id FROM pages WHERE id IN (?, ?, ?, ?)").all(root, child, pdf.id, notebook.id)).toEqual([]);
  expect(database.prepare("SELECT id FROM attachments WHERE id = ?").get(file)).toBeUndefined();
  expect(await client.replica.originalPath(hash)).not.toBeNull();
  expect(await trash(client.engine)).toMatchObject([{ id: root }]);

  await client.reopen();
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches).toHaveLength(2);
  expect(client.dispatches[1]).toEqual(client.dispatches[0]);
  expect(client.replies[1]).toEqual(client.replies[0]);
  expect(database.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.deleted'").pluck().get(root)).toBe(1);
  expect(await client.replica.originalPath(hash)).toBeNull();
  expect(await trash(client.engine)).toEqual([]);
  expect((await client.engine.readPageTree()).deletingTrash).toBeUndefined();
});

it("uses the Trash delta proof and holds a delete of a page restored elsewhere", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Restored elsewhere");
  const client = await open(owner, false, extended);
  const bulkCount = client.bulkRequests.length;
  ok(await owner.delete(api(id)));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.bulkRequests).toHaveLength(bulkCount);
  expect(client.revisionRequests).toEqual([]);
  const [entry] = await trash(client.engine);
  expect(await client.edits.deletePermanently(entry, false)).toBe("queued");
  ok(await owner.post(api(id) + "/restore"));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toMatchObject([{ command: { type: "page.deletePermanently" }, reason: "conflicted" }]);
  expect(await draftTitle(client)).toMatchObject([{ title: "Restored elsewhere", label: t("trash.deleteForever"), message: t("mobilePageActions.review") }]);
  expect((await owner.get(api(id))).statusCode).toBe(200);
});

it.each(["stale", "locked"])("keeps the original bases and holds appearance edits when the page is %s", async (condition) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Appearance");
  const client = await open(owner, false, extended);
  const page = await frame(client, id);
  client.disconnect();
  expect(await client.edits.setIcon(page, "🌙", false)).toBe("queued");
  expect((await frame(client, id)).icon).toBe("🌙");
  expect(await client.edits.setCover(page, "gradient:ocean", false)).toBe("queued");
  await client.reopen();
  expect((await frame(client, id)).icon).toBe("🌙");
  const browser = condition === "stale" ? { icon: "🌲", cover: "gradient:forest" } : { locked: true };
  for (const [field, value] of Object.entries(browser)) ok(await owner.patch(api(id), { [field]: value }));
  client.reconnect();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  const held = await client.engine.readNotSent();
  const reason = condition === "stale" ? "conflicted" : "locked";
  expect(held.map(({ command, reason: why }) => [command.type, why])).toEqual([
    ["page.setIcon", reason],
    ["page.setCover", reason],
  ]);
  expect((await draftTitle(client)).map(({ message }) => message)).toEqual(
    Array(2).fill(t(condition === "stale" ? "mobilePageActions.review" : "error.pageLocked")),
  );
  expect(ok(await owner.get(api(id))).page).toMatchObject(browser);
});

it.each([false, true])("sends queued icon, cover and typed row copy once across either reconnect order (reverse %s)", async (reverse) => {
  const { app, owner, space, open } = await fixture();
  ok(await owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const pageId = await owner.createPage(space, "Appearance");
  const database = ok(await owner.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  const file = await makeFile(app, owner, space, database, "row");
  const rowPath = "/api/databases/" + database + "/rows/";
  const field = ok(await owner.post("/api/databases/" + database + "/properties", { name: "Text", type: "text" })).property.id;
  ok(await owner.patch(rowPath + file.id, { values: { [field]: "A typed cell" } }));
  const browserCopy = ok(await owner.post(rowPath + file.id + "/duplicate")).row;
  ok(await owner.patch(api(database), { locked: true }));
  ok(await owner.patch(api(file.id), { locked: true }));
  const [a, b] = [await open(owner, false, extended), await open(owner, true, extended)];
  const copyId = randomUUID();
  a.disconnect();
  b.disconnect();
  expect(await a.edits.setIcon(await frame(a, pageId), "⭐️", false)).toBe("queued");
  expect(await queueCover(b, pageId)).toBe("queued");
  await a.edits.duplicateRow(file.id, database, copyId);
  const secondId = randomUUID();
  await a.edits.duplicateRow(file.id, database, secondId, "Source PDF");
  expect((await a.engine.readPageTree()).pendingRowCopies).toEqual([
    { id: copyId, databaseId: database, title: "" },
    { id: secondId, databaseId: database, title: "Source PDF" },
  ]);
  await a.reopen();
  await b.reopen();
  expect(await readCoverDrafts(b)).toMatchObject([{ hash: coverHash(), size: coverBytes.length, prepared: null }]);
  for (const device of reverse ? [b, a] : [a, b]) {
    device.reconnect();
    expect(await syncCovers(device)).toEqual({ phase: "idle" });
    expect(await syncCovers(device)).toEqual({ phase: "idle" });
    expect(await device.engine.readNotSent()).toEqual([]);
  }
  expect(a.dispatches.flat().map(({ type }) => type)).toEqual(["page.setIcon", "row.duplicate", "row.duplicate"]);
  expect(b.dispatches.flat().map(({ type }) => type)).toEqual(["page.setCover"]);
  expect(b.coverUploads).toEqual([{ pageId, hash: coverHash() }]);
  expect(await readCoverDrafts(b)).toEqual([]);
  expect(ok(await owner.get(api(pageId))).page).toMatchObject({ icon: "⭐️", cover: expect.stringMatching(/^\/api\/attachments\//) });
  expect(ok(await owner.get(rowPath + copyId)).row).toMatchObject({ pageType: "file", title: browserCopy.title, values: { [field]: "A typed cell" } });
  const copyBody = ok(await owner.get(api(copyId) + "/body"));
  const browserBody = ok(await owner.get(api(browserCopy.id) + "/body"));
  expect(copyBody).toMatchObject({ pageType: "file", sha256: browserBody.sha256 });
  expect(copyBody.attachmentId).not.toBe(browserBody.attachmentId);
  expect(ok(await owner.get(rowPath + secondId)).row).toMatchObject({ pageType: "file", values: { [field]: "A typed cell" } });
});

it("keeps the bytes through a lost cover command reply and reuses the same uploaded reference", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Lost cover reply");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  client.loseNextReply();
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "timeout" });
  const [staged] = await readCoverDrafts(client);
  expect(staged.hash).toBe(coverHash());
  expect(await client.replica.originalPath(staged.hash)).not.toBeNull();
  expect(JSON.parse(staged.prepared).cover).toBe(client.dispatches[0][0].payload.cover);
  await client.reopen();
  client.reconnect();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toHaveLength(1);
  expect(client.dispatches[1]).toEqual(client.dispatches[0]);
  expect(await readCoverDrafts(client)).toEqual([]);
});

it.each(["invalid image", "expired", "withdrawn", "locked"])("keeps a %s cover draft for review", async (scenario) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Draft cover");
  const client = await open(owner, false, extended);
  const cover = scenario === "invalid image" ? Buffer.from("Not an image") : coverBytes;
  expect(await queueCover(client, id, cover)).toBe("queued");
  if (scenario === "expired") client.advance(31 * 86400_000);
  if (scenario === "withdrawn") client.disablePageActions();
  if (scenario === "locked") ok(await owner.patch(api(id), { locked: true }));
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  await client.reopen();
  const expected = { "invalid image": "cover_not_image", expired: "expired", withdrawn: "sidebar_commands_unavailable", locked: "locked" }[scenario];
  const [held] = await client.engine.readNotSent();
  expect(held).toMatchObject({ reason: expected, coverDraft: { filename: "cover.png" } });
  expect(await draftTitle(client)).toMatchObject([{ label: t("cover.change"), intent: "cover.png" }]);
  expect(await readCoverDrafts(client)).toMatchObject([{ hash: coverHash(cover) }]);
  expect(await client.replica.originalPath(coverHash(cover))).not.toBeNull();
  expect(client.dispatches).toEqual([]);
  expect(await client.engine.discardNotSent(held.command.id)).toBe(true);
  expect(await readCoverDrafts(client)).toEqual([]);
  expect(await client.replica.originalPath(coverHash(cover))).toBeNull();
});

it("keeps cover drafts and pending actions inside the signed-out account's replica", async () => {
  const { app, owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Private draft");
  const second = await catalogMember(app, owner, "SecondAccount");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  client.engine.freeze();
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  expect(await client.engine.readNotSent()).toEqual([]);
  await client.close();
  const other = await open(second, false, extended);
  expect(await other.engine.readPendingPageCommands()).toEqual([]);
  expect(await readCoverDrafts(other)).toEqual([]);
  expect(await other.replica.originalPath(coverHash())).toBeNull();
  expect(other.coverUploads).toEqual([]);
  await client.reopen();
  expect(await readCoverDrafts(client)).toMatchObject([{ hash: coverHash() }]);
});

it("cancels a never-dispatched permanent delete after relaunch and reconnects days later", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Changed my mind");
  ok(await owner.delete(api(id)));
  const client = await open(owner, false, extended);
  client.disconnect();
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  await client.reopen();
  expect((await client.engine.readPageTree()).cancellableTrash).toEqual([id]);
  expect(await client.edits.cancelPermanentDelete(id)).toBe("cancelled");
  expect((await client.engine.readPageTree()).deletingTrash).toBeUndefined();
  expect(await trash(client.engine)).toMatchObject([{ id }]);
  client.advance(5 * 86400_000);
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches).toEqual([]);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toEqual({ id });
});

it("refuses cancellation after a permanent delete has a wire form and preserves local files on a malformed receipt", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Sending delete");
  ok(await owner.delete(api(id)));
  const hooks = {
    extended: true,
    commandReply: (reply) => ({
      ...reply,
      outcomes: reply.outcomes.map((item) => ({ ...item, target: { ...item.target, id: "another-page" } })),
    }),
  };
  const client = await open(owner, false, hooks);
  const bytes = Buffer.from("keep until a valid receipt");
  const stage = await client.replica.createStaging();
  await client.replica.appendStaging(stage, bytes);
  await client.replica.publishBlob(stage, { hash: coverHash(bytes), size: bytes.length, owner: id });
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], true)).toBe("queued");
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  await client.reopen();
  expect(await client.edits.cancelPermanentDelete(id)).toBe("sent");
  await client.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'queued' WHERE wire_command IS NOT NULL"));
  expect(await client.edits.cancelPermanentDelete(id)).toBe("sent");
  await client.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent' WHERE wire_command IS NOT NULL"));
  expect((await client.engine.readPageTree()).deletingTrash).toMatchObject([{ id }]);
  expect((await client.engine.readPageTree()).cancellableTrash).toBeUndefined();
  expect(await client.replica.originalPath(coverHash(bytes))).not.toBeNull();
  delete hooks.commandReply;
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.replica.originalPath(coverHash(bytes))).toBeNull();
});

it("holds an exact permanent delete issued before a restore and re-trash elsewhere", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Re-trashed");
  ok(await owner.delete(api(id)));
  const client = await open(owner, false, extended);
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  ok(await owner.post(api(id) + "/restore"));
  ok(await owner.delete(api(id)));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toMatchObject([{ command: { type: "page.deletePermanently" }, reason: "conflicted" }]);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toEqual({ id });
});

it("resolves the second iPad's confirmed delete quietly after the page is already gone", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Two iPads confirmed");
  ok(await owner.delete(api(id)));
  const [a, b] = [await open(owner, false, extended), await open(owner, true, extended)];
  for (const client of [a, b]) expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  for (const client of [a, b]) expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await b.engine.readNotSent()).toEqual([]);
  expect(await trash(b.engine)).toEqual([]);
  expect(database.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.deleted'").pluck().get(id)).toBe(1);
});

it.each(["timeout", "server_error", "offline"])("an upload with %s backs off across relaunch and lets a rename through", async (failure) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Cover");
  const other = await owner.createPage(space, "Rename");
  const hooks = { extended: true, failPrepare: new ConnectionError(failure) };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await new SidebarEdits(client.engine).rename(await frame(client, other), "Renamed during backoff", false)).toBe("queued");
  const first = await syncCovers(client);
  expect(first).toMatchObject({ phase: "retry", reason: "cover_preparation" });
  expect(ok(await owner.get(api(other))).page.title).toBe("Renamed during backoff");
  expect(client.prepareCalls).toEqual([id]);
  expect(await client.engine.readNotSent()).toEqual([]);
  await client.reopen();
  for (let i = 0; i < 10; i++) {
    client.advance(1000);
    expect(await syncCovers(client)).toMatchObject({ retryAt: first.retryAt });
  }
  expect(client.prepareCalls).toEqual([id]);
  client.advance(5000);
  expect(await syncCovers(client)).toMatchObject({ retryAt: first.retryAt + 30_000 });
  client.advance(29_000);
  await syncCovers(client);
  expect(client.prepareCalls).toEqual([id, id]);
  client.advance(1000);
  expect(await syncCovers(client)).toMatchObject({ retryAt: first.retryAt + 30_000 + 60_000 });
  expect(client.prepareCalls).toEqual([id, id, id]);
  expect(await readCoverDrafts(client)).toMatchObject([{ hash: coverHash(), attempts: 3 }]);
});

it("holds 'too many pending uploads' once and keeps the file without a retry loop", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Upload limit");
  const client = await open(owner, false, { extended: true, fillCoverDrafts: true });
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toEqual([id]);
  expect(database.prepare("SELECT count(*) FROM mobile_cover_drafts").pluck().get()).toBe(16);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "cover_draft_limit" }]);
  expect(await draftTitle(client)).toMatchObject([{ message: t("mobilePageActions.coverUploadQuota") }]);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
});

it("replaces unsent cover picks, unlinks the old protected originals, and uploads just the last file", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Many picks");
  const client = await open(owner, false, extended);
  const images = [0, 1, 2].map((n) => Buffer.concat([coverBytes, Buffer.from([n])]));
  for (let i = 0; i < images.length; i++) {
    expect(await queueCover(client, id, images[i])).toBe("queued");
    expect(await readCoverDrafts(client)).toMatchObject([{ hash: coverHash(images[i]), size: images[i].length }]);
    if (i) expect(await client.replica.originalPath(coverHash(images[i - 1]))).toBeNull();
  }
  const staged = await client.replica.originalPath(coverHash(images[2]));
  expect(await client.engine.pendingCover(id)).toEqual({ uri: "file://" + encodeURI(staged) });
  await client.reopen();
  expect(await client.engine.pendingCover(id)).toEqual({ uri: "file://" + encodeURI(staged) });
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toEqual([{ pageId: id, hash: coverHash(images[2]) }]);
  expect(await client.replica.originalPath(coverHash(images[2]))).toBeNull();
});

it("reuses the prepared cover when the first command handoff failed before sending", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Prepared cover");
  const hooks = { extended: true, failCommandsOnce: true };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  await syncCovers(client);
  expect(await client.replica.read("SELECT state, wire_command FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.setCover'")).toEqual([
    { state: "queued", wire_command: null },
  ]);
  expect(await readCoverDrafts(client)).toMatchObject([{ prepared: expect.any(String) }]);
  await client.reopen();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toHaveLength(1);
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it("waits for the receipt of the preceding cover before preparing the next cover", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Two attempts");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  client.loseNextReply();
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "timeout" });
  const first = client.dispatches[0][0];
  const next = Buffer.concat([coverBytes, Buffer.from([5])]);
  expect(await queueCover(client, id, next)).toBe("queued");
  expect(await readCoverDrafts(client)).toHaveLength(2);
  client.reconnect();
  client.loseNextReply();
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(client.coverUploads).toHaveLength(1);
  expect(client.dispatches[1]).toEqual([first]);
  await client.reopen();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toHaveLength(2);
  expect(client.dispatches.at(-1)).toMatchObject([
    {
      type: "page.setCover",
      dependsOn: [first.id],
      base: { cover: { commandId: first.id } },
    },
  ]);
  expect(await readCoverDrafts(client)).toEqual([]);
});

it("reviews a second icon against the first receipt and reports the intended and last server icon", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Two icons");
  const client = await open(owner, false, extended);
  expect(await client.edits.setIcon(await frame(client, id), "🌙", false)).toBe("queued");
  client.loseNextReply();
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const first = client.dispatches[0][0];
  ok(await owner.patch(api(id), { icon: "🌲" }));
  await expect(client.edits.setIcon(await frame(client, id), "⭐️", false)).resolves.toBe("queued");
  client.reconnect();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches.flat().at(-1)).toMatchObject({ dependsOn: [first.id], base: { icon: { commandId: first.id } } });
  expect(await client.engine.readNotSent()).toMatchObject([{ values: { icon: { intent: "⭐️", current: "🌲" } }, reason: "conflicted" }]);
  expect(ok(await owner.get(api(id))).page.icon).toBe("🌲");
});

it("refuses appearance before picking or journaling without local access, discovery, or a usable catalog", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Local rules");
  const client = await open(owner, false, extended);
  const page = await frame(client, id);
  const pick = vi.fn();
  expect(await client.edits.pickCover({ ...page, locked: true }, false, pick)).toBe("unchanged");
  expect(await client.edits.setIcon({ ...page, role: "viewer" }, "⭐️", false)).toBe("unchanged");
  expect(pick).not.toHaveBeenCalled();
  expect(await client.engine.readPendingPageCommands()).toEqual([]);
  client.disablePageActions();
  const revision = await client.engine.readSidebarRevision(id);
  const enqueue = () =>
    client.engine.enqueue(
      { type: "page.setIcon", payload: { id, icon: "⭐️" }, base: { icon: revision.target.fields.icon.revision }, dependsOn: [] },
      {},
      revision,
    );
  await expect(enqueue()).rejects.toThrow("unavailable");
  client.enablePageActions();
  await client.replica.write((tx) => markReset(tx, "grants_changed"));
  await expect(enqueue()).rejects.toThrow("Refresh the account");
  expect(await client.replica.read("SELECT 1 FROM sync_outbox")).toEqual([]);
});

it("rejects bad cover metadata and oversized files without leaving an authored draft", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Validate files");
  const client = await open(owner, false, extended);
  await expect(queueCover(client, id, coverBytes, false, "image/svg+xml")).rejects.toMatchObject({ details: { serverCode: "cover_not_image" } });
  await expect(
    client.edits.pickCover(await frame(client, id), false, async (_path, limit) => ({
      filename: "large.png",
      contentType: "image/png",
      size: limit + 1,
      hash: coverHash(),
    })),
  ).rejects.toMatchObject({ code: "request_too_large" });
  expect(await client.replica.countAuthoredStaging()).toBe(0);
  expect(await readCoverDrafts(client)).toEqual([]);
});

it("holds page actions after restoring a local replica and preserves the authored original", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Restored backup");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await client.edits.setIcon(await frame(client, id), "💧", false)).toBe("queued");
  await client.reopen(true);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.dispatches).toEqual([]);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "edit_base_requires_review" }, { reason: "edit_base_requires_review" }]);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
});

it("refreshes the online lifecycle proof instead of holding a locally stale Trash or Restore", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Fresh lifecycle");
  const client = await open(owner, false, extended);
  ok(await owner.delete(api(id)));
  ok(await owner.post(api(id) + "/restore"));
  expect(await client.edits.trash(id, true)).toBe("queued");
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  const [entry] = await trash(client.engine);
  expect(entry).toMatchObject({ id });
  expect(await client.edits.restore(entry, true)).toBe("queued");
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.revisionRequests.filter(({ field }) => field === "lifecycle")).toHaveLength(2);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect((await owner.get(api(id))).statusCode).toBe(200);
});

it("releases cover originals when a permanent page purge is confirmed", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Purge the cover with the page");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  ok(await owner.delete(api(id)));
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], true)).toBe("queued");
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it("enforces the account draft budget before opening the picker and permits replacing a draft at the limit", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Large existing cover");
  const other = await owner.createPage(space, "Another cover");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  await client.replica.write((tx) => tx.run({ table: "page_cover_drafts" }, "UPDATE page_cover_drafts SET size = ?", [100 * 1024 * 1024]));
  const pick = vi.fn();
  await expect(client.edits.pickCover(await frame(client, other), false, pick)).rejects.toMatchObject({ details: { serverCode: "cover_storage_limit" } });
  expect(t("mobilePageActions.coverStorageLimit")).toContain("Wait for pending cover changes to finish");
  expect(pick).not.toHaveBeenCalled();
  expect(await queueCover(client, id, Buffer.concat([coverBytes, Buffer.from([8])]))).toBe("queued");
  expect(await readCoverDrafts(client)).toHaveLength(1);
});

it("warns at sign-out about conflicted appearance, exports the file separately, and removes it on explicit discard", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Unsent appearance");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await client.edits.setIcon(await frame(client, id), "🌙", false)).toBe("queued");
  ok(await owner.patch(api(id), { cover: "gradient:forest", icon: "🌲" }));
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toMatchObject([
    { reason: "conflicted", command: { type: "page.setCover" } },
    { reason: "conflicted", command: { type: "page.setIcon" } },
  ]);
  const draftRow = (await client.replica.read("SELECT * FROM page_cover_drafts"))[0];
  expect(draftRow).toMatchObject({ hash: coverHash(), size: coverBytes.length, content_type: "image/png" });
  expect(JSON.stringify(draftRow)).not.toContain(coverFixture.base64);
  expect(draftRow).not.toHaveProperty("base64");
  const original = await client.replica.originalPath(coverHash());
  const recovery = new AccountRecovery(client.storage, client.identity, memoryJournal());
  expect(await recovery.deletionCounts()).toMatchObject({ queued: 0, notSent: 2, pendingUploads: 1 });
  await expect(client.storage.delete(client.identity)).rejects.toMatchObject({ code: "pending-work" });
  await client.reopen();
  client.engine.freeze();
  await recovery.begin("signed_out", client.replica);
  expect(await recovery.finish()).toBe(false);
  expect((await recovery.getIntent()).phase).toBe("choice");
  expect(await client.engine.pendingCover(id)).toBeUndefined();
  expect(await client.replica.originalPath(coverHash())).toBe(original);
  const share = vi.fn(async (content, files) => {
    expect(content).not.toContain(coverFixture.base64);
    const manifest = JSON.parse(content.slice(content.indexOf("{")));
    expect(manifest.commands).toHaveLength(2);
    expect(manifest.coverDrafts).toMatchObject([{ hash: coverHash(), separateFile: `Cover-${coverHash()}.png` }]);
    expect(files).toEqual([{ name: `Cover-${coverHash()}.png`, path: original }]);
    expect(await readFile(files[0].path)).toEqual(coverBytes);
    return true;
  });
  expect(await recovery.export(share, () => "Unsaved work")).toBe(true);
  expect(share).toHaveBeenCalledTimes(1);
  expect(await client.replica.originalPath(coverHash())).toBe(original);
  await recovery.confirmation(true);
  expect(await recovery.discard()).toBe(true);
  await expect(access(original)).rejects.toMatchObject({ code: "ENOENT" });
});

it("exports quarantined cover metadata with a verified separate image file", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Quarantined cover");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  const original = await client.replica.originalPath(coverHash());
  const draftRows = await client.replica.read("SELECT command_id, hash, filename, size, content_type FROM page_cover_drafts");
  const manager = {
    open: async () => {
      throw new ReplicaError("corrupt");
    },
    salvageQuarantined: async () => ({
      featureWork: { R02: { page_cover_drafts: { rows: draftRows } } },
      authoredOriginals: [{ hash: coverHash(), size: coverBytes.length, path: original }],
      documentUpdates: [],
      unreadable: [],
    }),
  };
  const flow = new AccountRecovery(manager, client.identity, memoryJournal());
  const share = vi.fn(async (content, files) => {
    expect(content).not.toContain(coverFixture.base64);
    expect(JSON.parse(content.slice(content.indexOf("{"))).coverDrafts).toMatchObject([{ hash: coverHash(), separateFile: `Cover-${coverHash()}.png` }]);
    expect(files).toEqual([{ name: `Cover-${coverHash()}.png`, path: original }]);
    expect(await readFile(files[0].path)).toEqual(coverBytes);
    return true;
  });
  expect(await flow.exportBeforeDeletion(share, () => "Recovered work")).toBe(true);
  expect(share).toHaveBeenCalledTimes(1);
});

it("removes staged cover files when the server confirms the account has ended", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Account ended");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  const original = await client.replica.originalPath(coverHash());
  const recovery = new AccountRecovery(client.storage, client.identity, memoryJournal());
  await recovery.begin("account_deleted", client.replica);
  expect(await recovery.finish()).toBe(true);
  await expect(access(original)).rejects.toMatchObject({ code: "ENOENT" });
});

function memoryJournal() {
  let intent = null;
  return {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  };
}

it("holds an unsent page action when a different server session replaces the signing lineage", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "New session");
  const client = await open(owner, false, extended);
  expect(await client.edits.setIcon(await frame(client, id), "🌙", false)).toBe("queued");
  expect(await client.rotateSession()).toEqual({ phase: "idle" });
  expect(client.dispatches).toEqual([]);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "edit_base_requires_review" }]);
});

it("releases the authored file at the applied cover receipt even if the subsequent pull fails", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Receipt before refresh");
  const client = await open(owner, false, { extended: true, failPullAfterCover: true });
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "offline" });
  expect(await client.replica.read("SELECT state FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.setCover'")).toEqual([{ state: "applied" }]);
  expect(await readCoverDrafts(client)).toEqual([]);
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it("shows a picked gallery cover while pending and removes that preview when the pick is replaced", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Gallery preview");
  const client = await open(owner, false, extended);
  const thumb = "https://example.test/cover.png";
  expect(await client.edits.galleryCover(await frame(client, id), "openverse", "photo-id", false, thumb)).toBe("queued");
  expect(await client.engine.pendingCover(id)).toEqual({ uri: thumb });
  expect(await client.edits.setCover(await frame(client, id), null, false)).toBe("queued");
  expect(await client.engine.pendingCover(id)).toBeUndefined();
  expect(await client.engine.readPendingPageCommands()).toHaveLength(1);
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toEqual([]);
});

it("a conflicted icon by itself is registered as unsent work and blocks silent replica removal", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Unsent icon only");
  const client = await open(owner, false, extended);
  client.storage.registerUnsentWork(pendingSyncWork);
  expect(await client.edits.setIcon(await frame(client, id), "🌙", false)).toBe("queued");
  ok(await owner.patch(api(id), { icon: "🌲" }));
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "conflicted", values: { icon: { base: null, current: "🌲", intent: "🌙" } } }]);
  await expect(client.storage.delete(client.identity)).rejects.toMatchObject({ code: "pending-work" });
});

it("clears an interrupted picker copy before opening sync and allows removal without discard", async () => {
  const { owner, space, open } = await fixture();
  await owner.createPage(space, "Interrupted picker");
  const client = await open(owner, false, extended);
  const stage = await client.replica.createAuthoredFile();
  await writeFile(stage.path, coverBytes);
  await expect(access(stage.path + ".provisional")).resolves.toBeUndefined();
  // Publication may have written the authored marker just before the app was killed.
  await writeFile(stage.path + ".authored", "");
  expect(await client.replica.countAuthoredStaging()).toBe(0);
  await client.reopen();
  expect(await readdir(dirname(stage.path))).toEqual([]);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(await client.replica.countAuthoredStaging()).toBe(0);
  await expect(client.storage.delete(client.identity)).resolves.toBeUndefined();
});

it.each(["journal refused", "interrupted publication"])("collects an unregistered original after %s and keeps shared originals", async (scenario) => {
  const { owner, space, open } = await fixture();
  const page = await owner.createPage(space, "Registered cover");
  const other = await owner.createPage(space, "Rejected cover");
  const client = await open(owner, false, extended);
  const { replica } = client;
  const root = replica.accountDirectory;
  const download = await replica.createStaging();
  const downloadedBytes = Buffer.from("an already registered download");
  const downloaded = coverHash(downloadedBytes);
  await replica.appendStaging(download, downloadedBytes);
  await replica.publishBlob(download, { owner: page, hash: downloaded, size: downloadedBytes.length });
  expect(await queueCover(client, page)).toBe("queued");
  const discard = vi.spyOn(replica, "discardStaging");
  const orphanBytes = Buffer.concat([coverBytes, Buffer.from([8])]);
  const orphan = coverHash(orphanBytes);
  const orphanPath = join(root, "originals", orphan);
  const orphanMarker = join(root, "authored", orphan);
  if (scenario === "interrupted publication") {
    // At kill time the rename and marker have landed, but the registry transaction has not.
    await writeFile(orphanPath, orphanBytes);
    await writeFile(orphanMarker, "");
    await client.reopen();
  } else {
    const publish = replica.publishBlob.bind(replica);
    vi.spyOn(replica, "publishBlob").mockImplementation(async (id, manifest, commit) => {
      await replica.write((tx) => markReset(tx, "grants_changed"));
      return publish(id, manifest, commit);
    });
    await expect(queueCover(client, other, orphanBytes)).rejects.toThrow("Refresh the account");
    expect(await readdir(join(root, "staging"))).toEqual([]);
    expect(discard).toHaveBeenCalled();
  }
  await expect(access(orphanPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(orphanMarker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(await client.replica.originalPath(downloaded)).not.toBeNull();
});

it("a refused publication preserves the same original used by another draft or download", async () => {
  const { owner, space, open } = await fixture();
  const page = await owner.createPage(space, "Keep this image");
  const other = await owner.createPage(space, "Rejected reference");
  const client = await open(owner, false, extended);
  const stage = await client.replica.createStaging();
  await client.replica.appendStaging(stage, coverBytes);
  await client.replica.publishBlob(stage, { hash: coverHash(), size: coverBytes.length, owner: page });
  expect(await queueCover(client, page)).toBe("queued");
  const publish = client.replica.publishBlob.bind(client.replica);
  vi.spyOn(client.replica, "publishBlob").mockImplementation(async (id, manifest, commit) => {
    await client.replica.write((tx) => markReset(tx, "grants_changed"));
    return publish(id, manifest, commit);
  });
  await expect(queueCover(client, other)).rejects.toThrow("Refresh the account");
  const path = await client.replica.originalPath(coverHash());
  expect(path).not.toBeNull();
  expect(await readFile(path)).toEqual(coverBytes);
  expect(await readCoverDrafts(client)).toHaveLength(1);
});

it("sends an earlier rename during a slow cover upload and requests a follow-up when it finishes", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Slow cover");
  const other = await owner.createPage(space, "Rename independently");
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hooks = { extended: true, beforePrepare: () => { started.resolve(); return release.promise; } };
  const client = await open(owner, false, hooks);
  expect(await new SidebarEdits(client.engine).rename(await frame(client, other), "Already sent", false)).toBe("queued");
  expect(await queueCover(client, id)).toBe("queued");
  const pass = client.engine.sync();
  try {
    await started.promise;
    await expect.poll(async () => ok(await owner.get(api(other))).page.title, { timeout: 3000 }).toBe("Already sent");
    expect(client.coverUploads).toEqual([]);
    expect(await pass).toEqual({ phase: "idle" });
    await client.engine.sync();
    expect(client.prepareCalls).toEqual([id]);
  } finally {
    release.resolve();
  }
  // No manual sync after the upload is released.
  await expect.poll(async () => ok(await owner.get(api(id))).page.cover).toEqual(expect.stringMatching(/^\/api\/attachments\//));
  await client.engine.drain();
  expect(client.dispatches.flat().map(({ type }) => type)).toEqual(["page.rename", "page.setCover"]);
});

it.each(["page.duplicate", "page.trash"])("waits for the earlier cover before sending %s for the same page", async (action) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Cover first");
  const hooks = { extended: true, failPrepare: new ConnectionError("timeout") };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  const copyId = randomUUID();
  if (action === "page.duplicate") await client.edits.duplicate(id, copyId);
  else expect(await client.edits.trash(id, false)).toBe("queued");
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "cover_preparation" });
  expect(client.dispatches).toEqual([]);
  client.advance(15_000);
  delete hooks.failPrepare;
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.dispatches.flat().map(({ type }) => type)).toEqual(["page.setCover", action]);
  expect(await client.engine.readNotSent()).toEqual([]);
  if (action === "page.duplicate") {
    const source = ok(await owner.get(api(id))).page;
    const copy = ok(await owner.get(api(copyId))).page;
    expect(source.cover).toMatch(/^\/api\/attachments\//);
    expect(copy.cover).toMatch(/^\/api\/attachments\//);
  } else expect(await trash(client.engine)).toMatchObject([{ id }]);
});

it("keeps permanent delete behind a pending cover for the same page", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Delete after cover");
  const hooks = { extended: true, failPrepare: new ConnectionError("timeout") };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "cover_preparation" });
  ok(await owner.delete(api(id)));
  await client.engine.sync();
  const [entry] = await trash(client.engine);
  expect(entry).toMatchObject({ id });
  expect(await client.edits.deletePermanently(entry, false)).toBe("queued");
  await client.engine.sync();
  expect(client.dispatches).toEqual([]);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toEqual({ id });
  client.advance(15_000);
  delete hooks.failPrepare;
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.dispatches.flat().map(({ type }) => type)).toEqual(["page.deletePermanently"]);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeUndefined();
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it("lets the next sync send independent work during backoff and holds the fourth failure for Retry or Discard", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Retry cover");
  const other = await owner.createPage(space, "Other page");
  const hooks = { extended: true, failPrepare: new ConnectionError("throttled", { retryAfterMs: 90_000 }) };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  const first = await syncCovers(client);
  expect(first).toMatchObject({ phase: "retry", reason: "cover_preparation" });
  expect(await new SidebarEdits(client.engine).rename(await frame(client, other), "During backoff", false)).toBe("queued");
  expect(await client.engine.sync()).toEqual(first);
  expect(ok(await owner.get(api(other))).page.title).toBe("During backoff");
  expect(client.prepareCalls).toEqual([id]);
  client.advance(89_000);
  expect(await syncCovers(client)).toEqual(first);
  expect(client.prepareCalls).toEqual([id]);
  for (const wait of [1000, 90_000, 90_000]) {
    client.advance(wait);
    await syncCovers(client);
  }
  const [held] = await client.engine.readNotSent();
  expect(held).toMatchObject({ reason: "cover_retry_exhausted" });
  expect(await draftTitle(client)).toMatchObject([{ canRetry: true, message: t("mobilePageActions.coverRetryExhausted") }]);
  expect(client.prepareCalls).toHaveLength(4);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  await client.reopen();
  expect(await client.engine.sync()).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toHaveLength(4);
  expect(await client.engine.resubmitNotSent(held.command.id)).toBe(held.command.id);
  expect(await readCoverDrafts(client)).toMatchObject([{ attempts: 0, retry_at: 0 }]);
  delete hooks.failPrepare;
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toHaveLength(5);
  expect(client.coverUploads).toHaveLength(1);
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it.each(["non-network", "permanent connection error"])("holds one %s cover without retrying it or blocking other changes", async (kind) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Broken cover");
  const other = await owner.createPage(space, "Unrelated");
  const hooks = { extended: true, failPrepare: kind === "permanent connection error" ? new ConnectionError("outside_issuer") : undefined };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await new SidebarEdits(client.engine).rename(await frame(client, other), "Sent", false)).toBe("queued");
  if (kind === "non-network") await client.replica.write((tx) => tx.run({ table: "page_cover_drafts" }, "UPDATE page_cover_drafts SET hash = 'invalid'"));
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: kind === "non-network" ? "cover_local_missing" : "cover_refused" }]);
  expect(await readCoverDrafts(client)).toMatchObject([{ attempts: 0, retry_at: 0 }]);
  expect(ok(await owner.get(api(other))).page.title).toBe("Sent");
});

it("keeps a permanent delete uncancellable when its batch is refused before delivery", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Unsent 401");
  ok(await owner.delete(api(id)));
  const hooks = { extended: true, failCommandsOnce: true };
  const client = await open(owner, false, hooks);
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  await client.engine.sync();
  expect(client.dispatches).toEqual([]);
  expect(await client.edits.cancelPermanentDelete(id)).toBe("unavailable");
  expect((await client.engine.readPageTree()).cancellableTrash ?? []).toEqual([]);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toEqual({ id });
  hooks.beforeCommands = async () => {
    expect(await client.edits.cancelPermanentDelete(id)).toBe("sent");
  };
  expect(await client.engine.signedIn()).toEqual({ phase: "idle" });
  expect(client.dispatches).toHaveLength(1);
  expect(database.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeUndefined();
});

it("preserves a live same-ID replacement and its local files on target_deleted for the older page", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Older page");
  ok(await owner.delete(api(id)));
  const hooks = { extended: true, failPullAfterDelete: true };
  const client = await open(owner, false, hooks);
  expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  ok(await owner.post(api(id) + "/restore"));
  database.prepare("UPDATE pages SET created_at = created_at + 10000 WHERE id = ?").run(id);
  ok(await owner.patch(api(id), { title: "Replacement" }));
  const bytes = Buffer.from("file owned by the replacement");
  hooks.beforeCommands = async () => {
    expect(await frame(client, id)).toMatchObject({ title: "Replacement" });
    const stage = await client.replica.createStaging();
    await client.replica.appendStaging(stage, bytes);
    await client.replica.publishBlob(stage, { hash: coverHash(bytes), owner: id, size: bytes.length });
  };
  expect(await client.engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
  expect(client.replies.flat()).toMatchObject([{ outcome: "refused", reason: "target_deleted" }]);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(await client.replica.originalPath(coverHash(bytes))).not.toBeNull();
  expect(ok(await owner.get(api(id))).page.title).toBe("Replacement");
});

it("never previews a pending cover from a previous catalog session", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Old cover preview");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await client.engine.pendingCover(id)).toMatchObject({ uri: expect.stringMatching(/^file:\/\//) });
  await client.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET session = 'older session'"));
  expect(await client.engine.pendingCover(id)).toBeUndefined();
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
});

it.each(["inactive account", "account recovery", "catalog reset", "replica close"])("aborts cover preparation on %s and keeps the original", async (reason) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Abort the cover transfer");
  const started = Promise.withResolvers();
  const hooks = {
    extended: true,
    beforePrepare: (signal) => {
      started.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new ConnectionError("cancelled")), { once: true }));
    },
  };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  await client.engine.sync();
  const signal = await started.promise;
  const work = client.engine.drainCoverPreparation();
  hooks.coverPreparationAllowed = false;
  if (reason === "inactive account") client.engine.suspendCoverPreparation();
  else if (reason === "account recovery") client.engine.freeze();
  else if (reason === "catalog reset") await client.replica.write((tx) => markReset(tx, "grants_changed"));
  else await client.close();
  expect(signal.aborted).toBe(true);
  await work;
  await client.reopen();
  expect(await readCoverDrafts(client)).toMatchObject([{ prepared: null, attempts: 0 }]);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(client.dispatches).toEqual([]);
  if (reason === "inactive account") {
    expect(await client.engine.sync()).toEqual({ phase: "idle" });
    expect(client.prepareCalls).toEqual([id]);
    hooks.coverPreparationAllowed = true;
    delete hooks.beforePrepare;
    expect(await syncCovers(client)).toEqual({ phase: "idle" });
    expect(client.coverUploads).toEqual([{ pageId: id, hash: coverHash() }]);
  }
});

it("drops a late preparation result when a new cover replaced its draft during upload", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Switch cover during upload");
  const prepared = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hooks = { extended: true, afterPrepare: (result) => { prepared.resolve(result); return release.promise; } };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  await client.engine.sync();
  const first = await prepared.promise;
  const replacement = Buffer.concat([coverBytes, Buffer.from([8])]);
  try {
    expect(await queueCover(client, id, replacement)).toBe("queued");
    expect(await readCoverDrafts(client)).toMatchObject([{ hash: coverHash(replacement), prepared: null }]);
    expect(await client.replica.originalPath(coverHash())).toBeNull();
  } finally {
    delete hooks.afterPrepare;
    release.resolve();
  }
  await expect.poll(() => client.dispatches.flat().length).toBe(1);
  await client.engine.drain();
  expect(client.coverUploads.map(({ hash }) => hash)).toEqual([coverHash(), coverHash(replacement)]);
  expect(client.dispatches.flat()[0].payload.cover).not.toBe(first.cover);
});

it("rechecks the queued cover at plan commit if a newer pick replaces the prepared draft", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Switch cover during planning");
  const client = await open(owner, false, extended);
  const read = client.replica.read.bind(client.replica);
  const replacement = Buffer.concat([coverBytes, Buffer.from([9])]);
  let firstPrepared;
  vi.spyOn(client.replica, "read").mockImplementation(async (sql, args) => {
    const rows = await read(sql, args);
    if (!firstPrepared && sql.startsWith("SELECT hash, prepared, retry_at") && rows[0]?.prepared) {
      firstPrepared = JSON.parse(rows[0].prepared);
      expect(await queueCover(client, id, replacement)).toBe("queued");
    }
    return rows;
  });
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(firstPrepared).toBeDefined();
  expect(client.coverUploads.map(({ hash }) => hash)).toEqual([coverHash(), coverHash(replacement)]);
  expect(client.dispatches.flat()).toHaveLength(1);
  expect(client.dispatches.flat()[0].payload.cover).not.toBe(firstPrepared.cover);
});

it.each([false, true])("charges duplicate-image drafts separately and retains their file until release (both held %s)", async (bothHeld) => {
  const { owner, space, open } = await fixture();
  const a = await owner.createPage(space, "First cover");
  const b = await owner.createPage(space, "Second cover");
  const c = await owner.createPage(space, "Next cover");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, a)).toBe("queued");
  expect(await queueCover(client, b)).toBe("queued");
  await client.replica.write((tx) => tx.run({ table: "page_cover_drafts" }, "UPDATE page_cover_drafts SET size = ?", [30 * 1024 * 1024]));
  const pick = vi.fn(async () => null);
  await client.edits.pickCover(await frame(client, c), false, pick);
  expect(pick).toHaveBeenLastCalledWith(expect.any(String), 40 * 1024 * 1024);
  expect(await readdir(join(client.replica.accountDirectory, "originals"))).toEqual([coverHash()]);
  ok(await owner.patch(api(a), { locked: true }));
  if (bothHeld) ok(await owner.patch(api(b), { locked: true }));
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  const held = await client.engine.readNotSent();
  expect(held).toHaveLength(bothHeld ? 2 : 1);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(await client.engine.discardNotSent(held[0].command.id)).toBe(true);
  if (bothHeld) expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  await client.edits.pickCover(await frame(client, c), false, pick);
  expect(pick).toHaveBeenLastCalledWith(expect.any(String), 50 * 1024 * 1024);
  if (bothHeld) expect(await client.engine.discardNotSent(held[1].command.id)).toBe(true);
  expect(await client.replica.originalPath(coverHash())).toBeNull();
});

it("keeps a completed upload out of the journal after the catalog session changes", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Retire the upload session");
  const prepared = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hooks = { extended: true, coverPreparationFinished: vi.fn(), afterPrepare: () => { prepared.resolve(); return release.promise; } };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  await client.engine.sync();
  const work = client.engine.drainCoverPreparation();
  try {
    await prepared.promise;
    await client.replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET session = 'new session'"));
  } finally {
    release.resolve();
  }
  await work;
  expect(await readCoverDrafts(client)).toMatchObject([{ prepared: null, attempts: 0 }]);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  expect(client.dispatches).toEqual([]);
});

it("keeps a parent's offline Trash behind the child's cover while an unrelated Trash reaches the server", async () => {
  const { owner, space, open } = await fixture();
  const parent = await owner.createPage(space, "Parent");
  const child = await owner.createPage(space, "Child", parent);
  const other = await owner.createPage(space, "Unrelated");
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = await open(owner, false, { extended: true, beforePrepare: () => { ready.resolve(); return release.promise; } });
  client.disconnect();
  expect(await queueCover(client, child)).toBe("queued");
  expect(await client.edits.trash(parent, false)).toBe("queued");
  expect(await client.edits.trash(other, false)).toBe("queued");
  client.reconnect();
  try {
    await client.engine.sync();
    await ready.promise;
    expect(client.dispatches.flat()).toMatchObject([{ type: "page.trash", payload: { id: other } }]);
    expect(ok(await owner.get(api(parent))).page.title).toBe("Parent");
  } finally {
    release.resolve();
  }
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.dispatches.flat()).toMatchObject([
    { type: "page.trash", payload: { id: other } },
    { type: "page.setCover", payload: { id: child } },
    { type: "page.trash", payload: { id: parent } },
  ]);
  expect(await client.engine.readNotSent()).toEqual([]);
  ok(await owner.post(api(parent) + "/restore"));
  expect(ok(await owner.get(api(child))).page.cover).toEqual(expect.stringMatching(/^\/api\/attachments\//));
});

it("duplicates a grandparent after applying the grandchild's cover", async () => {
  const { owner, space, open, database } = await fixture();
  const root = await owner.createPage(space, "Grandparent");
  const parent = await owner.createPage(space, "Parent", root);
  const child = await owner.createPage(space, "Grandchild", parent);
  const client = await open(owner, false, extended);
  expect(await queueCover(client, child)).toBe("queued");
  const copy = randomUUID();
  await client.edits.duplicate(root, copy);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.dispatches.flat()).toMatchObject([{ type: "page.setCover" }, { type: "page.duplicate" }]);
  expect(database.prepare("SELECT leaf.cover FROM pages AS leaf JOIN pages AS branch ON leaf.parent_id = branch.id WHERE branch.parent_id = ?").all(copy))
    .toMatchObject([{ cover: expect.stringMatching(/^\/api\/attachments\//) }]);
});

it("waits for the row page's pending cover before duplicating the row", async () => {
  const { app, owner, space, open } = await fixture();
  ok(await owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const database = ok(await owner.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  const row = await makeFile(app, owner, space, database, "row");
  const client = await open(owner, false, extended);
  const page = ok(await owner.get(api(row.id))).page;
  expect(await client.edits.pickCover(page, true, async (path) => {
    await writeFile(path, coverBytes);
    return { filename: "cover.png", contentType: "image/png", size: coverBytes.length, hash: coverHash() };
  })).toBe("queued");
  const copy = randomUUID();
  await client.edits.duplicateRow(row.id, database, copy, "PDF row");
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.dispatches.flat()).toMatchObject([{ type: "page.setCover" }, { type: "row.duplicate" }]);
  expect(ok(await owner.get(`/api/databases/${database}/rows/${copy}`)).row.pageType).toBe("file");
});

it.each(["missing parent", "cycle"])("holds copies and removals if a pending cover's parent chain has a %s", async (fault) => {
  const { owner, space, open } = await fixture();
  const page = await owner.createPage(space, "Incomplete ancestry");
  const duplicate = await owner.createPage(space, "Copy");
  const rename = await owner.createPage(space, "Rename");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, page)).toBe("queued");
  await client.edits.duplicate(duplicate, randomUUID());
  expect(await new SidebarEdits(client.engine).rename(await frame(client, rename), "May send", false)).toBe("queued");
  await client.replica.write((tx) => tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.parentId', ?) WHERE key = ?", [fault === "cycle" ? page : "unknown", "page:" + page]));
  const { session, watermark } = await client.replica.readSnapshot(readCatalogState);
  const prepared = vi.fn();
  const batch = await planBatch(client.replica, { session, generation: watermark.incarnation }, async () => true, new Set(), {
    randomBytes, transport: { supportsPageAction: () => true, supportsSidebarCommands: () => true },
  }, async () => undefined, undefined, undefined, undefined, 0, prepared);
  expect(batch.map(({ command }) => command.type)).toEqual(["page.rename"]);
  expect(prepared).toHaveBeenCalledOnce();
});

it.each(["file", "photo"])("keeps the right missing-item message and Retry rules for a %s cover", async (kind) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Availability");
  const hooks = { extended: true, failPrepare: apiError(404, { error: "not_found" }) };
  const client = await open(owner, false, hooks);
  if (kind === "file") expect(await queueCover(client, id)).toBe("queued");
  else expect(await client.edits.galleryCover(await frame(client, id), "unsplash", "missing-photo", false)).toBe("queued");
  await syncCovers(client);
  const [held] = await client.engine.readNotSent();
  expect(held).toMatchObject({ reason: kind === "file" ? "cover_page_unavailable" : "cover_missing" });
  expect(await draftTitle(client)).toMatchObject([{
    message: t(kind === "file" ? "mobilePageActions.coverPageUnavailable" : "cover.photoNotFound"),
    canRetry: kind === "file",
  }]);
  if (kind === "file") {
    // Older builds stored a file route's 404 under the same reason as a missing gallery photo.
    await client.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET reason = 'cover_missing' WHERE id = ?", [held.command.id]));
    expect(await draftTitle(client)).toMatchObject([{ message: t("mobilePageActions.coverPageUnavailable"), canRetry: true }]);
    expect(await client.replica.originalPath(coverHash())).not.toBeNull();
    ok(await owner.delete(api(id)));
    await client.engine.sync();
    expect(await draftTitle(client)).toMatchObject([{ message: t("mobilePageActions.coverPageTrashed"), canRetry: false }]);
    ok(await owner.post(api(id) + "/restore"));
    await client.engine.sync();
    expect(await draftTitle(client)).toMatchObject([{ canRetry: true }]);
    delete hooks.failPrepare;
    await client.engine.resubmitNotSent(held.command.id);
    await syncCovers(client);
    expect(ok(await owner.get(api(id))).page.cover).toEqual(expect.stringMatching(/^\/api\/attachments\//));
  } else {
    expect(await client.engine.discardNotSent(held.command.id)).toBe(true);
  }
});

it("lets waiting Trash send after the fourth cover failure and enables Retry after restoration", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Held cover");
  const hooks = { extended: true, failPrepare: new ConnectionError("timeout") };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await client.edits.trash(id, false)).toBe("queued");
  for (const wait of [0, 15_000, 30_000, 60_000]) {
    client.advance(wait);
    await syncCovers(client);
  }
  const [held] = await client.engine.readNotSent();
  expect(held).toMatchObject({ reason: "cover_retry_exhausted" });
  expect(client.dispatches.flat()).toMatchObject([{ type: "page.trash" }]);
  expect(await draftTitle(client)).toMatchObject([{ message: t("mobilePageActions.coverPageTrashed"), canRetry: false }]);
  await expect(client.engine.resubmitNotSent(held.command.id)).rejects.toThrow("not available for editing");
  ok(await owner.post(api(id) + "/restore"));
  await client.engine.sync();
  expect(await draftTitle(client)).toMatchObject([{ message: t("mobilePageActions.coverRetryExhausted"), canRetry: true }]);
  delete hooks.failPrepare;
  expect(await client.engine.resubmitNotSent(held.command.id)).toBe(held.command.id);
  await syncCovers(client);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(ok(await owner.get(api(id))).page.cover).toEqual(expect.stringMatching(/^\/api\/attachments\//));
});

it.each(["busy", "file-io"])("retries temporary replica %s failures in the cover attempt budget", async (code) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Temporary storage fault");
  const hooks = { extended: true, failPrepare: new ReplicaError(code, "Temporary failure") };
  const client = await open(owner, false, hooks);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "cover_preparation" });
  expect(await readCoverDrafts(client)).toMatchObject([{ attempts: 1 }]);
  expect(await client.engine.readNotSent()).toEqual([]);
  delete hooks.failPrepare;
  client.advance(15_000);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toHaveLength(1);
});

it("backs off after a temporary planning read failure without holding unrelated work", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Cover read fault");
  const other = await owner.createPage(space, "Other page");
  const client = await open(owner, false, extended);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await new SidebarEdits(client.engine).rename(await frame(client, other), "Sent during storage fault", false)).toBe("queued");
  const read = client.replica.read.bind(client.replica);
  let failures = 1;
  const fault = vi.spyOn(client.replica, "read").mockImplementation(async (sql, args) => {
    if (sql.startsWith("SELECT hash, prepared, retry_at") && failures-- > 0) throw new ReplicaError("busy", "Temporary read failure");
    return read(sql, args);
  });
  try {
    expect(await syncCovers(client)).toMatchObject({ phase: "retry", reason: "cover_preparation" });
    expect(await readCoverDrafts(client)).toMatchObject([{ attempts: 1 }]);
    expect(await client.engine.readNotSent()).toEqual([]);
    expect(ok(await owner.get(api(other))).page.title).toBe("Sent during storage fault");
    expect(client.prepareCalls).toEqual([]);
    failures = 1;
    await client.engine.sync();
    await client.engine.drainCoverPreparation();
    expect(await readCoverDrafts(client)).toMatchObject([{ attempts: 1 }]);
  } finally {
    fault.mockRestore();
  }
  client.advance(15_000);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.coverUploads).toHaveLength(1);
});

it("reports queued after post-commit stage cleanup fails and collects the stage on reopen", async () => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Committed cover");
  const client = await open(owner, false, extended);
  const roots = join(client.replica.accountDirectory, "staging");
  const remove = client.files.remove.bind(client.files);
  const cleanup = vi.spyOn(client.files, "remove").mockImplementation(async (path) => {
    if (/\/staging\/[a-f0-9]{32}$/.test(path)) throw new Error("Cleanup interrupted");
    await remove(path);
  });
  const diagnostics = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await expect(queueCover(client, id)).resolves.toBe("queued");
    expect(diagnostics).toHaveBeenCalledWith("Committed cover stage cleanup deferred");
    expect(cleanup.mock.calls.filter(([path]) => /\/staging\/[a-f0-9]{32}$/.test(path))).toHaveLength(1);
    expect(await readdir(roots)).not.toEqual([]);
  } finally {
    diagnostics.mockRestore();
    cleanup.mockRestore();
  }
  await client.reopen();
  expect(await readdir(roots)).toEqual([]);
  expect(await client.replica.originalPath(coverHash())).not.toBeNull();
  await syncCovers(client);
  expect(client.coverUploads).toHaveLength(1);
});

it.each(["frozen", "restored", "missing"])("reports unavailable cancellation for a %s delete", async (condition) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Delete confirmation");
  ok(await owner.delete(api(id)));
  const client = await open(owner, false, extended);
  if (condition !== "missing") expect(await client.edits.deletePermanently((await trash(client.engine))[0], false)).toBe("queued");
  if (condition === "frozen") client.engine.freeze();
  if (condition === "restored") await client.reopen(true);
  expect(await client.edits.cancelPermanentDelete(id)).toBe("unavailable");
  expect(client.dispatches).toEqual([]);
});

it.each(["reopened", "closed", "marker removed"])("removes the picker's late copy when the replica is %s", async (condition) => {
  const { owner, space, open } = await fixture();
  const id = await owner.createPage(space, "Picker still open");
  const client = await open(owner, false, extended);
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const picking = client.edits.pickCover(await frame(client, id), false, async (path) => {
    reached.resolve(path);
    await release.promise;
    await writeFile(path, coverBytes);
    return { filename: "cover.png", contentType: "image/png", size: coverBytes.length, hash: coverHash() };
  });
  const path = await reached.promise;
  try {
    if (condition === "reopened") await client.reopen();
    else if (condition === "closed") await client.close();
    else await rm(path + ".provisional");
  } finally {
    release.resolve();
  }
  await expect(picking).resolves.toBeUndefined();
  expect(await readdir(dirname(path))).toEqual([]);
  if (condition === "closed") await client.reopen();
  expect(await readCoverDrafts(client)).toEqual([]);
});
