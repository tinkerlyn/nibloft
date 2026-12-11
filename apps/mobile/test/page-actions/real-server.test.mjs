import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { appendDocumentUpdate } from "../../src/storage";
import { PageActions } from "../../src/page-actions/edits";
import { headerMenu, lifecycleMenu } from "../../src/page-actions/model";
import { mobileCatalogRevisionsSchema, mobileDeviceCommandBatchSchema } from "../../src/reuse/contracts";
import { tIn } from "../../src/reuse/i18n";
import { canOrganise, sidebarPageMenuActions } from "../../src/reuse/sidebar";
import { SidebarEdits } from "../../src/sidebar/edits";
import { buildSidebar, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { ReplicaManager } from "../../src/storage/manager";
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
    const headers = bearer((await signInDevice(anon, browser)).access_token);
    const identity = { canonicalOrigin: "https://localhost:3000", instanceId: "0".repeat(32), accountId: await browser.id() };
    let online = true;
    let loseReply = false;
    let sidebarAvailable = true;
    const dispatches = [];
    const replies = [];
    const revisionRequests = [];
    const bulkRequests = [];
    const statuses = [];
    async function request(method, path, body) {
      if (!online) throw new ConnectionError("offline");
      const response = await anon.request(method, "/api/mobile/v1" + path, body, headers);
      statuses.push(response.statusCode);
      if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
      return response.json();
    }
    const services = {
      transport: {
        session: async () => (await request("GET", "/sessions/current")).session.id,
        sidebarProjection: () => true,
        supportsSidebarCommands: () => sidebarAvailable,
        snapshot: (cursor, _session, version) =>
          request("GET", "/catalog/snapshot?sidebarVersion=" + version + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")),
        changes: (body) => request("POST", "/catalog/changes", body),
        catalogRevisions: async (ids) => {
          bulkRequests.push(ids);
          const reply = await request("POST", "/catalog/revisions", { ids });
          return mobileCatalogRevisionsSchema.parse(hooks.bulk ? hooks.bulk(reply) : reply);
        },
        trash: async (cursor) => {
          const reply = await request("GET", "/catalog/trash" + (cursor ? "?cursor=" + encodeURIComponent(JSON.stringify(cursor)) : ""));
          return hooks.trash ? hooks.trash(reply) : reply;
        },
        personal: hooks.personal ? { support: () => ({ stream: false }) } : undefined,
        commands: async (body) => {
          dispatches.push(body.commands);
          const result = await request("POST", "/commands", body);
          replies.push(result.outcomes);
          if (loseReply) {
            loseReply = false;
            throw new ConnectionError("timeout");
          }
          return result;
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
      replies,
      revisionRequests,
      bulkRequests,
      statuses,
      advance(ms) {
        time += ms;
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
    const move = page.role === "full";
    if (browser === directFull) expect({ editable, move }).toEqual({ editable: false, move: true });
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
