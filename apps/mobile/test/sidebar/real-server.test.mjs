import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { catalogFixture, catalogMember, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { buildTree } from "../../../web/src/lib/tree.ts";
import { SqlitePreferences } from "../../src/account/preferences/queue";
import { preferenceApi, preferenceCommandId, PreferenceSync } from "../../src/account/preferences/sync";
import { mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { tIn } from "../../src/reuse/i18n";
import { hasDocumentBody } from "../../src/reuse/sidebar";
import { mobileCommandSchema, MOBILE_CATALOG_FINGERPRINT_VERSION } from "../../src/reuse/contracts";
import { sidebarOffline } from "../../src/sidebar/connectivity";
import { SidebarEdits } from "../../src/sidebar/edits";
import { buildSidebar, dropPlacement, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { projectSidebarTree } from "../../src/sidebar/projection";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { follow, makePane, shownEntry } from "../../src/tabs/model";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const stop = [];
afterEach(async () => {
  for (const close of stop.splice(0).reverse()) await close();
});
const t = (key, vars) => tIn("en", key, vars);

async function fixture() {
  const app = await makeApp();
  stop.push(async () => {
    await app.close();
    app.db.$client.close();
  });
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const root = await mkdtemp(join(tmpdir(), "nibloft-sidebar-"));
  stop.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  let time = Date.now();

  async function open(browser) {
    const headers = bearer((await signInDevice(anon, browser)).access_token);
    let online = true;
    const replies = [];
    async function request(method, path, body) {
      if (!online) throw new ConnectionError("offline");
      const result = await anon.request(method, "/api/mobile/v1" + path, body, headers);
      if (result.statusCode !== 200) throw apiError(result.statusCode, result.json());
      return result.json();
    }
    const identity = { canonicalOrigin: "https://localhost:3000", instanceId: "0".repeat(32), accountId: await browser.id() };
    const storage = await manager.open(identity);
    stop.push(() => storage.close());
    const services = {
      transport: {
        session: async () => (await request("GET", "/sessions/current")).session.id,
        snapshot: (cursor) => request("GET", "/catalog/snapshot" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")),
        changes: (body) => request("POST", "/catalog/changes", { ...body, fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION }),
        commands: async (body) => {
          const result = await request("POST", "/commands", body);
          replies.push(...result.outcomes);
          return result;
        },
        revisions: (id) => request("GET", "/commands/revisions?id=" + encodeURIComponent(id)),
      },
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
      now: () => time,
      jitter: () => 0.5,
    };
    const engine = SyncEngine.open(storage, services);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    return {
      engine,
      storage,
      preferences: preferenceApi(async (path, options) => ({
        data: await request(options?.method ?? "GET", path.slice(mobileApiPrefix.length), options?.body),
        status: 200,
        notModified: false,
      })),
      async reopenOffline() {
        online = false;
        await storage.close();
        const reopened = await manager.open(identity);
        stop.push(() => reopened.close());
        return { engine: SyncEngine.open(reopened, services), storage: reopened };
      },
      replies,
      disconnect: () => {
        online = false;
      },
      reconnect: () => {
        online = true;
        time += 60_000;
      },
    };
  }
  return { app, owner, open };
}

function options(tree, profile, open = new Set()) {
  return {
    tree,
    t,
    open,
    closed: new Set(),
    guest: profile.role === "guest",
    admin: profile.role === "admin",
    account: profile.name,
    commands: true,
    creatable: ["document", "file", "notebook", "whiteboard"],
  };
}

it("keeps the sidebar offline while a connection probe is in flight", () => {
  const states = ["offline", "connecting", "offline", "connecting", "online"];
  expect(states.map((state) => sidebarOffline(state, true))).toEqual([true, true, true, true, false]);
  expect(sidebarOffline("online", false)).toBe(true);
});

it("keeps a later browser sidebar edit when the iPad clock is ten seconds ahead", async () => {
  const { owner, open } = await fixture();
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now() + 10_000, randomBytes(16));
  const store = new SqlitePreferences(device.storage, nextId);
  const sync = new PreferenceSync(store, device.preferences);
  await sync.run();
  await store.setSidebar(nextId(), "inbox", false);
  await sync.run();
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(["inbox"]);

  ok(await owner.put("/api/auth/me/sidebar", { hidden: ["graph"] }));
  await sync.run();
  expect((await store.snapshot()).values.sidebarHidden).toEqual(["graph"]);
  await store.setSidebar(nextId(), "trash", false);
  await sync.run();
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(["graph", "trash"]);
  expect(await store.snapshot()).toMatchObject({ pending: 0, values: { sidebarHidden: ["graph", "trash"] } });
}, 30_000);

it("replays the dependent Inbox tap over a browser Trash change after an offline restart and conflict", async () => {
  const { owner, open } = await fixture();
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now(), randomBytes(16));
  const store = new SqlitePreferences(device.storage, nextId);
  const sync = new PreferenceSync(store, device.preferences);
  await sync.run();
  device.disconnect();
  await store.setSidebar(nextId(), "inbox", false);
  await store.setSidebar(nextId(), "inbox", true);
  await expect(sync.run()).rejects.toMatchObject({ code: "offline" });
  const { storage } = await device.reopenOffline();
  const restored = new SqlitePreferences(storage, nextId);
  expect(await restored.snapshot()).toMatchObject({ pending: 2, values: { sidebarHidden: [] } });
  ok(await owner.put("/api/auth/me/sidebar", { hidden: ["trash"] }));
  device.reconnect();
  await new PreferenceSync(restored, device.preferences).run();
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(["trash"]);
  expect(await restored.snapshot()).toMatchObject({ pending: 0, notices: { sidebarHidden: "conflict" }, values: { sidebarHidden: ["trash"] } });
}, 30_000);

it("discards a delayed preference read from a second window even when its revision clock is higher", async () => {
  const { owner, open } = await fixture();
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now() + 10_000, randomBytes(16));
  const first = new SqlitePreferences(device.storage, nextId);
  const second = new SqlitePreferences(device.storage, nextId);
  const sync = new PreferenceSync(first, device.preferences);
  await sync.run();
  await first.setSidebar(nextId(), "inbox", false);
  await sync.run();

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delayed = new PreferenceSync(second, {
    ...device.preferences,
    async read() {
      const observed = await device.preferences.read();
      started.resolve();
      await release.promise;
      return observed;
    },
  }).run();
  await started.promise;
  try {
    ok(await owner.put("/api/auth/me/sidebar", { hidden: ["graph"] }));
    await sync.run();
  } finally {
    release.resolve();
    await delayed;
  }
  expect((await second.snapshot()).values.sidebarHidden).toEqual(["graph"]);
  await second.setSidebar(nextId(), "trash", false);
  expect((await first.snapshot()).values.sidebarHidden).toEqual(["graph", "trash"]);
}, 30_000);

it("checks a conflict against the live list when the browser edits again between read and replay", async () => {
  const { owner, open } = await fixture();
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now(), randomBytes(16));
  const store = new SqlitePreferences(device.storage, nextId);
  await new PreferenceSync(store, device.preferences).run();
  await store.setSidebar(nextId(), "inbox", false);
  await store.setSidebar(nextId(), "inbox", true);
  ok(await owner.put("/api/auth/me/sidebar", { hidden: ["graph"] }));
  let first = true;
  const sync = new PreferenceSync(store, {
    ...device.preferences,
    async sendBatch(batch) {
      if (first) {
        first = false;
        ok(await owner.put("/api/auth/me/sidebar", { hidden: ["graph", "trash"] }));
      }
      return device.preferences.sendBatch(batch);
    },
  });
  await sync.run();
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(["graph", "trash"]);
  expect(await store.snapshot()).toMatchObject({ pending: 0, values: { sidebarHidden: ["graph", "trash"] } });
}, 30_000);

it("retries the exact signed Inbox command but keeps a later web edit when its old receipt returns", async () => {
  const { owner, open } = await fixture();
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now() + 10_000, randomBytes(16));
  const store = new SqlitePreferences(device.storage, nextId);
  await new PreferenceSync(store, device.preferences).run();
  await store.setSidebar(nextId(), "inbox", false);
  const posted = [];
  const api = {
    ...device.preferences,
    async sendBatch(batch) {
      posted.push(batch.map(({ command }) => command));
      const result = await device.preferences.sendBatch(batch);
      if (posted.length === 1) throw new ConnectionError("timeout", { delivery: "unknown" });
      return result;
    },
  };
  await expect(new PreferenceSync(store, api).run()).rejects.toMatchObject({ code: "timeout" });
  const { storage } = await device.reopenOffline();
  const restored = new SqlitePreferences(storage, nextId);
  await restored.setSidebar(nextId(), "trash", false);
  ok(await owner.put("/api/auth/me/sidebar", { hidden: ["graph"] }));
  device.reconnect();
  await new PreferenceSync(restored, api).run();
  expect(posted).toHaveLength(3);
  expect(posted[1]).toEqual(posted[0]);
  expect(posted[2][0].payload.sidebarHidden).toEqual(["graph", "trash"]);
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(["graph", "trash"]);
  expect(await restored.snapshot()).toMatchObject({ pending: 0, values: { sidebarHidden: ["graph", "trash"] } });
}, 30_000);

it("reopens the original account Inbox after showing it offline, even with a stale hidden catalog", async () => {
  const { owner, open } = await fixture();
  const { pageId } = ok(await owner.get("/api/inbox"));
  const accountSpace = ok(await owner.get("/api/account-space")).id;
  const hidden = ["graph", "trash", "newSpace", "plugin:timer"];
  ok(await owner.put("/api/auth/me/sidebar", { hidden }));
  const { user } = ok(await owner.get("/api/auth/me"));
  const device = await open(owner);
  const nextId = () => preferenceCommandId(Date.now(), randomBytes(16));
  const store = new SqlitePreferences(device.storage, nextId);
  // The catalog can arrive before the first signed account read.
  expect((await store.snapshot()).values.sidebarHidden).toEqual(hidden);
  const sync = new PreferenceSync(store, device.preferences);
  await store.setSidebar(nextId(), "inbox", false);
  expect((await store.snapshot()).values.sidebarHidden).toEqual([...hidden, "inbox"]);
  await sync.run();
  expect(await device.engine.sync()).toEqual({ phase: "idle" });
  const tree = await device.engine.readPageTree();
  expect(tree.sidebar.hidden).toEqual([...hidden, "inbox"]);
  expect(buildSidebar(options(tree, user)).rows.some((row) => row.id === "inbox")).toBe(false);

  device.disconnect();
  await store.moveShortcut({ id: "capture", target: "home", before: true, visible: ["home", "tasks", "reminders", "library", "search", "capture"] });
  await store.setSidebar(nextId(), "inbox", true);
  await store.setSidebar(nextId(), "plugin:timer", true);
  await store.setSidebar(nextId(), "plugin:timer", false);
  await expect(sync.run()).rejects.toMatchObject({ code: "offline" });
  const { engine, storage } = await device.reopenOffline();
  const restored = new SqlitePreferences(storage, nextId);
  async function checkInbox() {
    const catalog = await engine.readPageTree();
    const preferences = await restored.snapshot();
    expect(preferences.values.sidebarHidden).toEqual(hidden);
    expect(preferences.hasInbox).toBe(true);
    const input = { ...options(catalog, user), hidden: preferences.values.sidebarHidden, timer: true, shortcutOrder: preferences.shortcutOrder };
    const rows = buildSidebar(input).rows;
    expect(rows.slice(0, 3).map(({ id }) => id)).toEqual(["capture", "inbox", "home"]);
    expect(rows.find(({ id }) => id === "profile").actions.map(({ id }) => id)).toContain("newSpace");
    expect(rows.some(({ id }) => ["timer", "graph", "trash"].includes(id))).toBe(false);
    expect(buildSidebar({ ...input, guest: true }).rows.some(({ id }) => id === "inbox")).toBe(false);
    const { target } = rows.find(({ id }) => id === "inbox");
    const opened = shownEntry(follow(makePane(), target)).target;
    expect(opened).toEqual({ type: "page", id: pageId });
    expect(indexCatalog(catalog).pages.get(opened.id)).toMatchObject({ workspaceId: accountSpace });
  }
  await checkInbox();
  device.reconnect();
  await new PreferenceSync(restored, device.preferences).run();
  expect(await restored.pending()).toEqual([]);
  expect(ok(await owner.get("/api/auth/me")).user.sidebarHidden).toEqual(hidden);
  await checkInbox();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await checkInbox();
}, 30_000);

it("invalidates sidebar rows for edits and recovery but skips checks and unchanged pulls", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "Saved page");
  const { engine, disconnect, reconnect } = await open(owner);
  const edits = new SidebarEdits(engine);
  await edits.prime(id);
  const render = async () => buildSidebar(options(await engine.readPageTree(), { role: "admin", name: "Owner" }));
  let latest = render();
  const invalidate = vi.fn(() => {
    latest = render();
  });
  const detach = engine.subscribeSidebar(invalidate);
  stop.push(detach);

  const initial = await latest;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  disconnect();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
  expect(await latest).toBe(initial);
  expect(invalidate).not.toHaveBeenCalled();

  const page = indexCatalog(await engine.readPageTree()).pages.get(id);
  expect(await edits.rename(page, "Offline edit", false)).toBe("queued");
  expect((await latest).rows.find((row) => row.id === "page:" + id).title).toBe("Offline edit");
  expect(invalidate).toHaveBeenCalledTimes(1);

  reconnect();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await latest).rows.find((row) => row.id === "page:" + id).title).toBe("Offline edit");
  engine.freeze();
  expect((await latest).rows.some((row) => row.id === "page:" + id)).toBe(false);
}, 20_000);

it("keeps revisions after an offline relaunch and removes them when the session changes", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "Reopen me");
  const unobserved = await owner.createPage(space, "Never opened");
  const { engine, reopenOffline } = await open(owner);
  const edits = new SidebarEdits(engine);
  await edits.prime(id);
  const { engine: reopened, storage } = await reopenOffline();
  const offline = new SidebarEdits(reopened);
  const pages = indexCatalog(await reopened.readPageTree()).pages;
  expect(await offline.rename(pages.get(id), "Renamed after launch", false)).toBe("queued");
  expect(await offline.move(pages.get(id), { workspaceId: space, parentId: unobserved, index: 0 }, false)).toBe("queued");
  expect(await offline.rename(pages.get(unobserved), "Missing observation", false)).toBe("needsRevision");
  await storage.close();
  const session = await open(owner);
  expect(await session.engine.readSidebarRevision(id)).toBeUndefined();
  expect(await session.storage.read("SELECT * FROM sidebar_revisions")).toHaveLength(0);
});

it("chains an edit to a pending same-field edit and to an offline move destination", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "Original");
  const { engine, storage, disconnect, reconnect } = await open(owner);
  const edits = new SidebarEdits(engine);
  await edits.prime(id);
  const page = indexCatalog(await engine.readPageTree()).pages.get(id);
  disconnect();
  await edits.rename(page, "First", false);
  await edits.rename(page, "Second", false);
  const parentId = randomUUID();
  await edits.create({ id: parentId, workspaceId: space, parentId: null, title: "Offline parent", pageType: "document", linkInParent: false });
  await edits.move(page, { workspaceId: space, parentId, index: 0 }, false);
  const commands = (await storage.read("SELECT command FROM sync_outbox ORDER BY sequence")).map(({ command }) => JSON.parse(command));
  expect(commands[1]).toMatchObject({ dependsOn: [commands[0].id], base: { title: { commandId: commands[0].id } } });
  expect(commands[3]).toMatchObject({ dependsOn: [commands[2].id], payload: { parentId } });
  reconnect();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(`/api/pages/${id}`)).page).toMatchObject({ title: "Second", parentId });
});

it("backs off repeated failed revision probes", async () => {
  const revisions = vi.fn(async () => {
    throw new ConnectionError("offline");
  });
  const journal = new SidebarEdits({ revisions, readSidebarRevision: async () => undefined });
  await expect(journal.prime("page")).rejects.toMatchObject({ code: "offline" });
  await journal.prime("page");
  expect(revisions).toHaveBeenCalledTimes(1);
});

it("clears saved revisions when the replica observes a new generation", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "Saved in this generation");
  const { engine, storage } = await open(owner);
  await new SidebarEdits(engine).prime(id);
  expect(await engine.readSidebarRevision(id)).toBeDefined();
  await storage.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET watermark = json_set(watermark, '$.incarnation', ?)", [randomUUID()]));
  expect(await engine.readSidebarRevision(id)).toBeUndefined();
  expect(await storage.read("SELECT * FROM sidebar_revisions")).toHaveLength(0);
});

it("refreshes the saved base when a revisited page changes before an offline relaunch", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "First title");
  const { engine, reopenOffline, reconnect } = await open(owner);
  const edits = new SidebarEdits(engine);
  const page = async (engine) => indexCatalog(await engine.readPageTree()).pages.get(id);
  await edits.prime(await page(engine));
  expect(await edits.rename(await page(engine), "Second title", true)).toBe("queued");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await page(engine)).title).toBe("Second title");
  await edits.prime(await page(engine));
  expect((await engine.readSidebarRevision(id)).target.fields.title.value).toBe("Second title");

  const { engine: reopened } = await reopenOffline();
  expect(await new SidebarEdits(reopened).rename(await page(reopened), "Third title", false)).toBe("queued");
  reconnect();
  expect(await reopened.sync()).toEqual({ phase: "idle" });
  expect(await reopened.readNotSent()).toEqual([]);
  expect(ok(await owner.get(`/api/pages/${id}`)).page.title).toBe("Third title");
});

function references(model) {
  return (
    model.rows
      // Shortcuts such as Inbox open a page too, but they mirror the web toolbar, not its page tree.
      .filter((row) => row.target?.type === "page" && row.kind !== "destination")
      .map((row) => ({
        row: row.id,
        id: row.target.id,
        depth: row.depth,
        actions: row.actions.map(({ id, group }) => [id, group ?? 0]),
      }))
  );
}

function webRows({ spaces, shared, favorites, hidden, expanded, collapsed }) {
  // AppShell and PageTree use buildTree and the workspace's access role. SharedSection passes editable=false.
  // Share is the native addition for readable pages. Other action names mirror the web menus.
  const result = [];
  if (!hidden.has("favorites") && !collapsed.has("favorites")) {
    for (const page of favorites)
      result.push({
        row: "favorite:" + page.id,
        id: page.id,
        depth: 0,
        actions: [
          ["open", 0],
          ["newTab", 0],
          ["side", 0],
          ["copy", 1],
          ["share", 1],
        ],
      });
  }
  function walk(nodes, editable, depth = 0) {
    for (const { page, children } of nodes) {
      const row = "page:" + page.id;
      const actions = [
        ["open", 0],
        ["newTab", 0],
        ["side", 0],
        ["copy", 1],
        ["share", 1],
      ];
      if (editable) {
        actions.push(["rename", 1], ["move", 1]);
        if (hasDocumentBody(page) || page.kind === "database") actions.push(["new", 1]);
      }
      result.push({ id: page.id, row, depth, actions });
      if (expanded.has(row)) walk(children, editable, depth + 1);
    }
  }
  for (const { space, nodes } of spaces) {
    if (!collapsed.has("space:" + space.id)) walk(nodes, ["owner", "editor"].includes(space.role));
  }
  if (!hidden.has("shared") && !collapsed.has("shared")) walk(shared, false);
  return result;
}

it("matches the browser's visible row order and offers native sharing to each reader", async () => {
  const { app, owner, open } = await fixture();
  const data = await catalogFixture(app, owner);
  const member = await catalogMember(app, owner, "Member");
  const memberSpace = await member.personalWorkspace();
  await member.createPage(memberSpace, "Member page");
  const viewer = await catalogMember(app, owner, "Viewer");
  ok(await owner.put(`/api/workspaces/${data.team}/members`, { userId: await viewer.id(), role: "viewer" }));
  ok(await data.editor.put("/api/auth/me/sidebar", { hidden: ["favorites", "capture"] }));
  ok(await data.editor.put(`/api/favorites/${data.first}`, {}));
  for (const [name, browser] of Object.entries({ member, editor: data.editor, viewer, grouped: data.grouped, guest: data.guest, owner })) {
    const { user } = ok(await browser.get("/api/auth/me"));
    const { workspaces } = ok(await browser.get("/api/workspaces"));
    const spaces = [];
    for (const space of workspaces) {
      const { pages } = ok(await browser.get(`/api/workspaces/${space.id}/pages`));
      spaces.push({ space, nodes: buildTree(pages) });
    }
    const shared = buildTree(ok(await browser.get("/api/pages/shared")).pages);
    const favorites = ok(await browser.get("/api/favorites")).pages;
    const { engine, storage } = await open(browser);
    const preferences = new SqlitePreferences(storage, () => preferenceCommandId(Date.now(), randomBytes(16)));
    expect((await preferences.snapshot()).catalogGuest).toBe(user.role === "guest");
    const replica = await engine.readPageTree();
    const hidden = new Set(user.sidebarHidden);
    const expanded = new Set([...indexCatalog(replica).pages.keys()].map((id) => "page:" + id));
    for (const [open, closed] of [
      [new Set(), new Set()],
      [expanded, new Set()],
      [expanded, new Set(["favorites", "shared", "space:" + data.team])],
    ]) {
      const model = buildSidebar({ ...options(replica, user, open), closed });
      expect(references(model), name).toEqual(webRows({ spaces, shared, favorites, hidden, expanded: open, collapsed: closed }));
      expect(
        model.rows.map(({ id }) => id),
        name,
      ).not.toContain("page:" + data.trashed);
      expect(
        model.rows.map(({ id }) => id),
        name,
      ).not.toContain("page:" + data.underTrash);
    }
  }
}, 30_000);

it("queues offline rename, move and reorder and keeps a refused rename in Not Sent after replay", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const parent = await owner.createPage(space, "Courses");
  const first = await owner.createPage(space, "First", parent);
  const second = await owner.createPage(space, "Second", parent);
  const move = await owner.createPage(space, "Move to Courses");
  const locked = await owner.createPage(space, "Locked later");
  const { engine, replies, reconnect, disconnect } = await open(owner);
  const editor = new SidebarEdits(engine);
  await Promise.all([first, second, move, locked].map((id) => editor.prime(id)));
  const before = indexCatalog(await engine.readPageTree());
  const get = (id) => before.pages.get(id);
  disconnect();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
  expect(await editor.rename(get(first), "Renamed offline", false)).toBe("queued");
  const pending = await engine.readPageTree();
  const index = indexCatalog(pending);
  const sidebar = buildSidebar(options(pending, { role: "admin", name: "Owner" }, new Set(["page:" + parent])));
  const beforeFirst = sidebar.rows.find(({ id }) => id === "page:" + first);
  const placement = dropPlacement(index, second, beforeFirst, "before");
  expect(placement).toEqual({ workspaceId: space, parentId: parent, index: 0 });
  expect(await editor.move(get(second), placement, false)).toBe("queued");
  expect(await editor.move(get(move), { workspaceId: space, parentId: parent, index: 2 }, false)).toBe("queued");
  expect(await editor.rename(get(locked), "Refused offline rename", false)).toBe("queued");
  const local = indexCatalog(await engine.readPageTree());
  expect(local.pages.get(first).title).toBe("Renamed offline");
  expect(local.pages.get(move).parentId).toBe(parent);
  expect(local.siblings.get(JSON.stringify([space, parent])).map(({ id }) => id)).toEqual([second, first, move]);
  expect(local.pages.get(locked).title).toBe("Refused offline rename");
  expect(await engine.readPendingPageCommands()).toHaveLength(4);
  expect(replies).toHaveLength(0);
  ok(await owner.patch(`/api/pages/${locked}`, { locked: true }));
  reconnect();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await owner.get(`/api/pages/${first}`)).page.title).toBe("Renamed offline");
  expect(ok(await owner.get(`/api/pages/${move}`)).page.parentId).toBe(parent);
  const { pages } = ok(await owner.get(`/api/workspaces/${space}/pages`));
  expect(pages.filter((page) => page.parentId === parent).map(({ id }) => id)).toEqual([second, first, move]);
  const held = await engine.readNotSent();
  expect(held).toMatchObject([{ reason: "locked", command: { payload: { id: locked, title: "Refused offline rename" } } }]);
  const latest = indexCatalog(await engine.readPageTree());
  expect(latest.pages.get(locked).title).toBe("Locked later");
  expect(describeNotSent(held[0], latest, t)).toMatchObject({
    title: "Locked later",
    label: t("common.rename"),
    intent: "Refused offline rename",
    message: t("error.pageLocked"),
  });
  expect(await engine.readPendingPageCommands()).toHaveLength(0);
}, 20_000);

it("hides commands unavailable on iPad and refuses unsupported mutation drafts before journaling", async () => {
  const { owner, open } = await fixture();
  const space = await owner.personalWorkspace();
  const id = await owner.createPage(space, "Can't mutate outside the device contract");
  const { engine } = await open(owner);
  const sidebar = options(await engine.readPageTree(), { role: "admin", name: "Owner" });
  const model = buildSidebar(sidebar);
  const row = model.rows.find((row) => row.id === "page:" + id);
  expect(row.actions.map(({ id }) => id)).toEqual(["open", "newTab", "side", "copy", "share", "rename", "move", "new"]);
  const lifecycleModel = buildSidebar({ ...sidebar, sidebarCommands: true });
  const lifecycleRow = lifecycleModel.rows.find((row) => row.id === "page:" + id);
  expect(lifecycleRow.actions.map(({ id }) => id)).toContain("newTab");
  for (const type of ["page.favorite", "page.trash", "page.restore"]) {
    const draft = { type, payload: { id }, base: {}, dependsOn: [] };
    expect(mobileCommandSchema.safeParse({ ...draft, id: "01956d2c-6ba0-7bc6-8abd-0d48dc0b44fb" }).success).toBe(false);
    await expect(engine.enqueue(draft)).rejects.toThrow();
  }
  expect(await engine.readPendingPageCommands()).toHaveLength(0);
});

it("keeps a moved subtree together while a cross-space command is offline", async () => {
  const { owner, open } = await fixture();
  const originalSpace = await owner.personalWorkspace();
  const { workspace } = ok(await owner.post("/api/workspaces", { name: "Study team" }));
  const root = await owner.createPage(originalSpace, "Moved root");
  const child = await owner.createPage(originalSpace, "Its child", root);
  const grandchild = await owner.createPage(originalSpace, "Its grandchild", child);
  const { engine, disconnect, reconnect } = await open(owner);
  const journal = new SidebarEdits(engine);
  await journal.prime(root);
  const frames = indexCatalog(await engine.readPageTree()).pages;
  disconnect();
  expect(await journal.move(frames.get(root), { workspaceId: workspace.id, parentId: null, index: 0 }, false)).toBe("queued");
  function check(tree) {
    const index = indexCatalog(tree);
    expect(index.pages.get(root).workspaceId).toBe(workspace.id);
    expect(index.pages.get(child)).toMatchObject({ workspaceId: workspace.id, parentId: root });
    expect(index.pages.get(grandchild)).toMatchObject({ workspaceId: workspace.id, parentId: child });
    expect(index.siblings.get(JSON.stringify([workspace.id, root])).map(({ id }) => id)).toEqual([child]);
  }
  check(projectSidebarTree(await engine.readPageTree()));
  reconnect();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  check(await engine.readPageTree());
}, 20_000);

it("creates linked ink subpages offline and gets their empty scopes after replay", async () => {
  const { owner, open } = await fixture();
  ok(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = await owner.personalWorkspace();
  const parentId = await owner.createPage(workspaceId, "Contents");
  const { engine, disconnect, reconnect } = await open(owner);
  const edits = new SidebarEdits(engine);
  const pages = [
    { id: randomUUID(), pageType: "notebook", kind: "sheet" },
    { id: randomUUID(), pageType: "whiteboard", kind: "board" },
  ];
  disconnect();
  for (const { id, pageType } of pages) {
    await edits.create({ id, workspaceId, parentId, title: "", pageType, linkInParent: true });
  }
  const catalog = indexCatalog(await engine.readPageTree());
  const pending = await engine.readPendingPageCommands();
  for (const { id, pageType } of pages) {
    expect(catalog.pages.get(id)).toMatchObject({ pageType, parentId, title: "" });
    expect(pending).toContainEqual(expect.objectContaining({ type: "page.create", target: id }));
    expect((await owner.get(`/api/pages/${id}/surface`)).statusCode).toBe(404);
  }

  reconnect();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readPendingPageCommands()).toEqual([]);
  const parent = ok(await owner.get(`/api/pages/${parentId}/content`));
  for (const { id, kind } of pages) {
    expect(ok(await owner.get(`/api/pages/${id}/surface`)).scopes).toMatchObject([{ kind, itemCount: 0 }]);
    expect(parent.content.content.flatMap((block) => block.content ?? [])).toContainEqual(
      expect.objectContaining({ type: "pageLink", attrs: expect.objectContaining({ pageId: id, title: "" }) }),
    );
  }
}, 30_000);
