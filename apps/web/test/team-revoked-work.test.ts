import { afterEach, expect, it, vi } from "vitest";
import { atLeast, type DatabaseData, type DatabaseRow, type FileValue, type PageDetail } from "@nibloft/shared";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import * as Y from "yjs";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { CONTENT_FIELD, readContent } from "../../server/src/collab";
import { teamMembers, teams, workspaceOwnership } from "../../server/src/db/schema";
import { patchPolicy } from "../../server/src/policy";
import { Client, inviteUser, makeApp, setupAdmin } from "../../server/test/helpers";
import type { HeldUpload, UploadJournal } from "../src/editor/upload-journal";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type TestApp = Awaited<ReturnType<typeof makeApp>>;
type ClientResponse = Awaited<ReturnType<Client["request"]>>;
const origin = "http://localhost:3000";
let app: TestApp | undefined;
let stopBrowser = () => {};
const cleanups: (() => void)[] = [];

afterEach(async () => {
  try {
    for (const clean of cleanups.splice(0).reverse()) clean();
    stopBrowser();
    if (app) {
      app.collab.flushPendingStores();
      await app.close();
      await Promise.all(app.collab.unloadingDocuments.values());
    }
  } finally {
    if (app) {
      app.db.$client.close();
      await removeTestTempDir(app.config.dataDir);
      app = undefined;
    }
    vi.unstubAllGlobals();
  }
});

function status(response: ClientResponse, expected = 200) {
  expect(response.statusCode, response.body).toBe(expected);
  return response.body ? response.json() : undefined;
}

async function fixture() {
  const server = (app = await makeApp(undefined, { BROWSER_OFFLINE_AUTHORIZATION: "true" }));
  const owner = await setupAdmin(server);
  const editor = await inviteUser(server, owner, { name: "Editor", email: "editor@example.test", password: "example-password" });
  const accountId = await editor.id();
  const workspaceId = await owner.personalWorkspace();
  const teamId = "test-team";
  server.db.insert(teams).values({ id: teamId, name: "Team" }).run();
  server.db
    .insert(teamMembers)
    .values([
      { teamId, userId: await owner.id(), role: "owner" },
      { teamId, userId: accountId, role: "member" },
    ])
    .run();
  server.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
  const grant = async (role: "viewer" | "editor") => status(await owner.put(`/api/workspaces/${workspaceId}/members`, { userId: accountId, role }));
  await grant("editor");
  const key = status(
    await owner.post("/api/admin/machine-keys", {
      name: "Membership fixture",
      scope: { kind: "team", id: teamId },
      actions: ["members:write"],
    }),
  ).secret;
  const machine = new Client(server);
  const membership = `/api/machine/v1/teams/${teamId}/members/${accountId}`;
  const headers = { authorization: `Bearer ${key}` };
  return {
    server,
    owner,
    editor,
    workspaceId,
    accountId,
    grant,
    remove: async () => status(await machine.request("DELETE", membership, undefined, headers), 204),
    rejoin: async () => status(await machine.request("PUT", membership, { role: "member" }, headers), 201),
  };
}

function browser(client: Client) {
  const storage = new Map<string, string>();
  const cached = new Map<string, ClientResponse>();
  const writes: { method: string; path: string }[] = [];
  const locale = new URL(origin);
  const clipboard = vi.fn(async (_value: string) => {});
  const network = { onLine: true, clipboard: { writeText: clipboard } };
  const afterReply = { hook: undefined as ((path: string, method: string, response: ClientResponse) => Promise<void>) | undefined };
  const mountWindow = () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
  };
  mountWindow();
  vi.stubGlobal("location", locale);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (!network.onLine) {
      const saved = method === "GET" ? cached.get(path) : undefined;
      if (!saved) throw new TypeError("Offline");
      return new Response(saved.body, { status: 200, headers: { "content-type": "application/json", "x-nibloft-offline": "1" } });
    }
    if (method !== "GET") writes.push({ method, path });
    let payload: unknown = init?.body;
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    if (payload instanceof FormData) {
      const request = new Request(new URL(path, origin), { method, body: payload });
      headers.set("content-type", request.headers.get("content-type")!);
      payload = Buffer.from(await request.arrayBuffer());
    }
    const response = await client.request(method, path, payload, Object.fromEntries(headers));
    await afterReply.hook?.(path, method, response);
    if (method === "GET" && response.statusCode === 200) cached.set(path, response);
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) if (typeof value === "string") responseHeaders.set(name, value);
    return new Response(response.body || null, { status: response.statusCode, headers: responseHeaders });
  });
  return { afterReply, clipboard, mountWindow, network, storage, writes };
}

async function boot(accountId: string, fromOffline = false) {
  const policy = await import("../src/lib/client-policy");
  const offline = await import("../src/lib/offline");
  await offline.claimOfflineData(accountId, undefined, fromOffline);
  policy.startPolicySession(accountId, false, fromOffline);
  await policy.waitForClientPolicy();
  stopBrowser = policy.endPolicySession;
  return {
    ...policy,
    ...offline,
    ...(await import("../src/lib/api")),
    ...(await import("../src/lib/draft-access")),
    ...(await import("../src/lib/offline-authorization")),
  };
}

/** Storage for the IndexedDB operations used by y-indexeddb's update log. */
function documentStorage() {
  const databases = new Map<string, Uint8Array[]>();
  const request = <T>(result: T, isNew = false) => {
    const req = { result, onupgradeneeded: (_event: unknown) => {}, onsuccess: (_event: unknown) => {} };
    queueMicrotask(() => {
      const event = { target: req };
      if (isNew) req.onupgradeneeded(event);
      req.onsuccess(event);
    });
    return req;
  };
  const open = vi.fn((name: string) => {
    const existing = databases.get(name);
    const updates = existing ?? [];
    databases.set(name, updates);
    const store = {
      add: (value: Uint8Array) => request(updates.push(value.slice())),
      getAll: (from: number) => request(updates.slice(Math.max(0, from - 1))),
      openKeyCursor: () => request(updates.length ? { key: updates.length } : null),
      count: () => request(updates.length),
    };
    return request({ createObjectStore() {}, transaction: () => ({ objectStore: () => store }), close() {} }, !existing);
  });
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal("IDBKeyRange", { lowerBound: (from: number) => from });
  return open;
}

function uploadStorage() {
  const records = new Map<string, HeldUpload>();
  const journal = {
    has: async (scope) => [...records.values()].some((entry) => entry.scope === scope),
    read: vi.fn(async (destination: string) => [...records.values()].filter((entry) => entry.destination === destination)),
    add: async (entry, durable) => {
      expect(durable).toBe(true);
      records.set(entry.id, entry);
    },
    change: async (entry, next, current) => {
      if (!current() || records.get(entry.id)?.revision !== entry.revision) return false;
      if (next) records.set(entry.id, next);
      else records.delete(entry.id);
      return true;
    },
    temporary: () => false,
  } satisfies UploadJournal;
  return { journal, records };
}

/** Fastify upgrades a pair of in-memory streams, so no listening socket is needed. */
function browserCollab(server: TestApp, client: Client) {
  server.server.prependListener("upgrade", (req) => {
    // injectWS supplies a number. The real HTTP parser supplies a string, which ws requires.
    req.headers["sec-websocket-version"] = String(req.headers["sec-websocket-version"]);
  });
  // The answer of injectWS is typed as the browser's WebSocket here, where the DOM types are loaded. It is the one of ws.
  type WebSocket = Parameters<NonNullable<NonNullable<Parameters<TestApp["injectWS"]>[2]>["onInit"]>>[0];
  const connect = vi.fn(function (url: string) {
    let socket: WebSocket | undefined;
    void server.injectWS(
      new URL(url).pathname,
      {
        headers: { origin, host: new URL(origin).host, cookie: client.cookie },
      },
      {
        onInit: (ws) => {
          socket = ws;
        },
      },
    );
    if (!socket) throw new Error("Missing injected WebSocket");
    const connection: WebSocket = socket;
    cleanups.push(() => connection.terminate());
    return connection;
  });
  vi.stubGlobal("WebSocket", connect);
}

it("keeps queued team page settings and row cells locked across restart and membership return", async () => {
  const { owner, editor, workspaceId, accountId, remove, rejoin, grant } = await fixture();
  const pageId = await owner.createPage(workspaceId, "Team document");
  const personalId = await editor.createPage(await editor.personalWorkspace(), "Personal document");
  const database = status(await owner.post("/api/databases", { workspaceId, title: "Team database" })).database as DatabaseData;
  const property = status(await owner.post(`/api/databases/${database.id}/properties`, { name: "Notes", type: "text" })).property.id as string;
  const { row } = status(await owner.post(`/api/databases/${database.id}/rows`, { values: { [property]: "Original" } })) as { row: DatabaseRow };
  const pagePath = `/pages/${pageId}`;
  const personalPath = `/pages/${personalId}`;
  const rowPath = `/databases/${database.id}/rows/${row.id}`;
  const rowPagePath = `/pages/${row.id}`;
  const client = browser(editor);
  let web = await boot(accountId);
  const { page } = await web.api<{ page: PageDetail }>(pagePath);
  const { page: rowPage } = await web.api<{ page: PageDetail }>(rowPagePath);
  await web.api(personalPath);
  await web.api(rowPath);

  client.network.onLine = false;
  web.authorizationNetwork(false);
  await web.sendOrQueue(pagePath, { title: "Pending team title" });
  await web.sendOrQueue(rowPath, { values: { [property]: "Pending team cell" } });
  await web.sendOrQueue(rowPagePath, { icon: "📝" });
  await web.sendOrQueue(personalPath, { title: "Pending personal title" });
  expect(web.withQueuedPage(page).title).toBe("Pending team title");
  expect(web.withQueuedRow(database.id, row).values[property]).toBe("Pending team cell");
  expect(web.withQueuedPage(rowPage).icon).toBe("📝");

  await remove();
  client.network.onLine = true;
  web.authorizationNetwork(true);
  await web.refreshClientPolicy();
  await web.flush(true);
  expect(client.writes).toEqual([{ method: "PATCH", path: `/api${personalPath}` }]);
  expect(status(await editor.get(`/api${personalPath}`)).page.title).toBe("Pending personal title");
  const locked = () => {
    expect(web.withQueuedPage(page)).toBe(page);
    expect(web.withQueuedRow(database.id, row)).toBe(row);
    expect(web.withQueuedPage(rowPage)).toBe(rowPage);
    const journal = client.storage.get(`nibloft-offline-queue:${accountId}`);
    expect(journal).toContain("Pending team title");
    expect(journal).toContain("Pending team cell");
    expect(journal).toContain("📝");
  };
  locked();

  stopBrowser();
  vi.resetModules();
  client.mountWindow();
  client.network.onLine = false;
  web = await boot(accountId, true);
  await expect(web.api(pagePath)).rejects.toMatchObject({ code: "offline_access_locked" });
  await expect(web.api(rowPath)).rejects.toMatchObject({ code: "offline_access_locked" });
  locked();

  await rejoin();
  client.network.onLine = true;
  web = await boot(accountId);
  await expect(web.api(pagePath)).rejects.toMatchObject({ status: 404 });
  await expect(web.api(rowPath)).rejects.toMatchObject({ status: 404 });
  await web.flush(true);
  locked();
  await grant("viewer");
  await web.refreshClientPolicy();
  expect((await web.api<{ page: PageDetail }>(pagePath)).page.role).toBe("viewer");
  await web.api(rowPath);
  await web.flush(true);
  locked();
  expect(client.writes).toHaveLength(1);
  expect(status(await owner.get(`/api${pagePath}`)).page.title).toBe("Team document");
  expect(status(await owner.get(`/api${rowPath}`)).row.values[property]).toBe("Original");
  expect(status(await owner.get(`/api${rowPagePath}`)).page.icon).toBe(rowPage.icon);

  await grant("editor");
  await web.refreshClientPolicy();
  await web.flush(true);
  await web.flush(true);
  expect(client.writes.slice(1)).toEqual([
    { method: "PATCH", path: `/api${pagePath}` },
    { method: "PATCH", path: `/api${rowPath}` },
    { method: "PATCH", path: `/api${rowPagePath}` },
  ]);
  expect(status(await editor.get(`/api${pagePath}`)).page.title).toBe("Pending team title");
  expect(status(await editor.get(`/api${rowPath}`)).row.values[property]).toBe("Pending team cell");
  expect(status(await editor.get(`/api${rowPagePath}`)).page.icon).toBe("📝");
});

it("keeps team Document text and held upload bytes private until the workspace editor grant returns", async () => {
  const { server, owner, editor, workspaceId, accountId, remove, rejoin, grant } = await fixture();
  const pageId = await owner.createPage(workspaceId, "Team document");
  const personalId = await editor.createPage(await editor.personalWorkspace(), "Personal document");
  const pagePath = `/pages/${pageId}`;
  const uploadPath = `/api${pagePath}/attachments`;
  const pendingText = "Local team paragraph";
  const pendingFile = new File(["Local attachment bytes"], "draft.txt", { type: "text/plain", lastModified: 145 });
  const client = browser(editor);
  const openStorage = documentStorage();
  const { journal, records } = uploadStorage();
  browserCollab(server, editor);
  const scope = { kind: "instance" } as const;
  patchPolicy(server.db, scope, 0, { limits: { storageBytes: 0 } });

  let web = await boot(accountId);
  let collab = await import("../src/editor/authorized-collab");
  let upload = await import("../src/editor/upload-recovery");
  const document = () => {
    const doc = new Y.Doc();
    cleanups.push(() => doc.destroy());
    return doc;
  };
  const open = (id: string, doc: Y.Doc, editable: boolean) => {
    const local = collab.openDocumentJournal(accountId, id, doc, editable);
    if (local)
      cleanups.push(() => {
        void local.destroy();
      });
    return local;
  };
  const connect = (id: string, doc: Y.Doc, editable: boolean) => {
    const connection = collab.authorizedCollab("ws://localhost/collab", id, doc, accountId, editable);
    cleanups.push(connection.destroy);
    return connection;
  };
  const apply = vi.fn();
  const uploads = () => {
    const recovery = upload.createUploadRecovery({
      pageId,
      owner: accountId,
      journal,
      ownsSession: () => web.canUseOfflineOwner(accountId) && web.mayUseDraft(pageId),
      restore: () => ({ apply }),
    });
    const stop = web.subscribeAuthorizationFence(recovery.reset);
    cleanups.push(() => {
      stop();
      recovery.reset();
    });
    return recovery;
  };
  const append = (doc: Y.Doc, value: string) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(value)]);
    const field = doc.getXmlFragment(CONTENT_FIELD);
    field.insert(field.length, [paragraph]);
  };
  const serverText = (id: string) => JSON.stringify(readContent(server.collab, server.db, id));

  await web.api(pagePath);
  await web.api(`/pages/${personalId}`);
  const original = uploads();
  await original.start([pendingFile], { apply });
  expect(original.getSnapshot()).toMatchObject({ names: [pendingFile.name], quota: true, temporary: false });
  expect(client.writes).toEqual([{ method: "POST", path: uploadPath }]);
  const doc = document();
  const local = open(pageId, doc, true);
  expect(local).not.toBeNull();
  await local!.whenSynced;
  const live = connect(pageId, doc, true);
  await vi.waitFor(() => expect(live.provider.isSynced).toBe(true));

  client.network.onLine = false;
  web.authorizationNetwork(false);
  live.provider.configuration.websocketProvider.disconnect();
  append(doc, pendingText);
  await remove();
  client.network.onLine = true;
  web.authorizationNetwork(true);
  await web.refreshClientPolicy();
  expect(web.mayUseDraft(pageId)).toBe(false);
  expect(original.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
  expect(serverText(pageId)).not.toContain(pendingText);
  live.destroy();
  await local!.destroy();

  stopBrowser();
  expect(open(pageId, document(), true)).toBeNull();
  vi.resetModules();
  client.mountWindow();
  client.network.onLine = false;
  web = await boot(accountId, true);
  collab = await import("../src/editor/authorized-collab");
  upload = await import("../src/editor/upload-recovery");
  const restored = uploads();
  const restarted = document();
  openStorage.mockClear();
  journal.read.mockClear();
  const locked = async () => {
    expect(open(pageId, restarted, true)).toBeNull();
    expect(openStorage).not.toHaveBeenCalled();
    expect(restarted.getXmlFragment(CONTENT_FIELD).toString()).not.toContain(pendingText);
    await restored.recheck();
    await restored.retry();
    await restored.discard();
    expect(restored.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
    expect(journal.read).not.toHaveBeenCalled();
    expect(records.size).toBe(1);
    expect(client.writes).toHaveLength(1);
  };
  await locked();

  await rejoin();
  client.network.onLine = true;
  web = await boot(accountId);
  await expect(web.api(pagePath)).rejects.toMatchObject({ status: 404 });
  await locked();
  await grant("viewer");
  await web.refreshClientPolicy();
  expect((await web.api<{ page: PageDetail }>(pagePath)).page.role).toBe("viewer");
  await locked();
  const readOnly = connect(pageId, restarted, false);
  await vi.waitFor(() => expect(readOnly.provider.isSynced).toBe(true));
  expect(restarted.getXmlFragment(CONTENT_FIELD).toString()).not.toContain(pendingText);
  expect(serverText(pageId)).not.toContain(pendingText);

  await web.api(`/pages/${personalId}`);
  const personal = document();
  const personalLive = connect(personalId, personal, true);
  await vi.waitFor(() => expect(personalLive.provider.isSynced).toBe(true));
  append(personal, "Personal paragraph");
  await vi.waitFor(() => expect(serverText(personalId)).toContain("Personal paragraph"));

  await grant("editor");
  await web.refreshClientPolicy();
  await web.api(pagePath);
  expect(web.mayUseDraft(pageId)).toBe(true);
  const resumed = document();
  const resumedLocal = open(pageId, resumed, true);
  expect(resumedLocal).not.toBeNull();
  await resumedLocal!.whenSynced;
  expect(resumed.getXmlFragment(CONTENT_FIELD).toString()).toContain(pendingText);
  const resumedLive = connect(pageId, resumed, true);
  await vi.waitFor(() => expect(resumedLive.provider.isSynced).toBe(true));
  await vi.waitFor(() => expect(serverText(pageId)).toContain(pendingText));

  patchPolicy(server.db, scope, 1, { limits: { storageBytes: null } });
  await restored.recheck();
  expect(restored.getSnapshot()).toMatchObject({ names: [pendingFile.name], canRetry: true, canDiscard: true });
  expect(client.writes).toHaveLength(1);
  await restored.retry();
  expect(apply).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ filename: pendingFile.name, size: pendingFile.size })]);
  const [files] = apply.mock.calls[0]!;
  const saved = await editor.get(files[0].url);
  expect(saved.statusCode).toBe(200);
  expect(saved.body).toBe(await pendingFile.text());
  expect(records.size).toBe(0);
  expect(client.writes).toEqual([
    { method: "POST", path: uploadPath },
    { method: "POST", path: uploadPath },
  ]);
});

it("sends nothing when an explicit retry is the first to find that the team membership ended", async () => {
  const { server, owner, editor, workspaceId, accountId, remove } = await fixture();
  const pageId = await owner.createPage(workspaceId, "Team document");
  const client = browser(editor);
  const { journal, records } = uploadStorage();
  patchPolicy(server.db, { kind: "instance" }, 0, { limits: { storageBytes: 0 } });
  const web = await boot(accountId);
  const { createUploadRecovery } = await import("../src/editor/upload-recovery");
  await web.api(`/pages/${pageId}`);
  const recovery = createUploadRecovery({
    pageId,
    owner: accountId,
    journal,
    ownsSession: () => web.canUseOfflineOwner(accountId) && web.mayUseDraft(pageId),
    restore: () => ({ apply: vi.fn() }),
  });
  cleanups.push(web.subscribeAuthorizationFence(recovery.reset), recovery.reset);
  await recovery.start([new File(["Team bytes"], "team.txt")], { apply: vi.fn() });
  expect(recovery.getSnapshot()).toMatchObject({ names: ["team.txt"], quota: true, canRetry: true });
  expect(client.writes).toHaveLength(1);

  await remove();
  await recovery.retry();
  await recovery.recheck();
  await recovery.discard();
  expect(client.writes).toHaveLength(1);
  expect(recovery.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false, quotaReason: undefined });
  expect(records.size).toBe(1);
});

it("lets a refused PDF be sent again only with current access to its page, its database or the space", async () => {
  const { owner, editor, workspaceId, accountId, remove, grant } = await fixture();
  const parentId = await owner.createPage(workspaceId, "Team document");
  const { database } = await fileDatabase(owner, workspaceId);
  // Another space of the owner, of which the person only has one page and one database.
  const other = status(await owner.post("/api/workspaces", { name: "Other space" })).workspace.id as string;
  const sharedPage = await owner.createPage(other, "Shared page");
  const shared = await fileDatabase(owner, other);
  const share = async (id: string, role: "viewer" | "editor") => status(await owner.put(`/api/pages/${id}/shares`, { userId: accountId, role }));
  for (const id of [sharedPage, shared.database.id]) await share(id, "editor");
  const client = browser(editor);
  const web = await boot(accountId);
  const refused = (destination: Parameters<typeof web.checkFilePageRetry>[0]) =>
    expect(web.checkFilePageRetry(destination)).rejects.toBeInstanceOf(web.ApiError);

  const inTeam = [{ workspaceId }, { workspaceId, parentId }, { databaseId: database.id }];
  const byShare = [{ workspaceId: other, parentId: sharedPage }, { databaseId: shared.database.id }];
  for (const destination of [...inTeam, ...byShare]) await web.checkFilePageRetry(destination);
  // A share of one page gives nothing in the rest of its space.
  await refused({ workspaceId: other });
  // The page has to be in the space it was chosen in.
  await refused({ workspaceId, parentId: sharedPage });

  await share(sharedPage, "viewer");
  status(await owner.delete(`/api/pages/${shared.database.id}/shares/${accountId}`));
  for (const destination of byShare) await refused(destination);
  await share(sharedPage, "editor");
  await web.checkFilePageRetry(byShare[0]!);

  await grant("viewer");
  for (const destination of inTeam.slice(1)) await refused(destination);
  await grant("editor");
  await remove();
  for (const destination of inTeam) await refused(destination);
  await web.checkFilePageRetry(byShare[0]!);

  client.network.onLine = false;
  await refused(byShare[0]!);
  expect(client.writes).toEqual([]);
});

async function fileDatabase(client: Client, workspaceId: string) {
  const { database } = status(await client.post("/api/databases", { workspaceId, title: "Evidence" })) as { database: DatabaseData };
  const { property } = status(await client.post(`/api/databases/${database.id}/properties`, { name: "Files", type: "file" }));
  const { row } = status(await client.post(`/api/databases/${database.id}/rows`, { values: {} })) as { row: DatabaseRow };
  return {
    database,
    propertyId: property.id as string,
    rowId: row.id,
    rowPath: `/databases/${database.id}/rows/${row.id}`,
    pagePath: `/pages/${row.id}`,
  };
}

async function fileCellRecovery(web: Awaited<ReturnType<typeof boot>>, accountId: string, dest: Awaited<ReturnType<typeof fileDatabase>>, journal: UploadJournal) {
  const { createUploadRecovery } = await import("../src/editor/upload-recovery");
  const { fileCellUploadTarget } = await import("../src/database/file-cell-upload");
  const target = () => fileCellUploadTarget(dest.database.id, dest.rowId, dest.propertyId, () => true, () => {});
  const recovery = createUploadRecovery({
    pageId: dest.rowId,
    owner: accountId,
    cell: { databaseId: dest.database.id, propertyId: dest.propertyId },
    journal,
    ownsSession: () => web.canUseOfflineOwner(accountId) && web.mayUseDraft(dest.rowId, true, dest.database.id),
    restore: target,
  });
  const stop = web.subscribeAuthorizationFence(recovery.reset);
  cleanups.push(() => {
    stop();
    recovery.reset();
  });
  return { recovery, target };
}

async function pageActions(page: PageDetail) {
  const { usePageActions } = await import("../src/lib/pageActions");
  let actions!: ReturnType<typeof usePageActions>;
  function Probe(): ReactNode {
    actions = usePageActions(page);
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(Probe))));
  return actions;
}

it("fences file-cell drafts and browser release actions at offline expiry and through removal, restart and viewer access", async () => {
  const { server, owner, editor, workspaceId, accountId, remove, rejoin, grant } = await fixture();
  const team = await fileDatabase(owner, workspaceId);
  const personal = await fileDatabase(editor, await editor.personalWorkspace());
  const client = browser(editor);
  const { journal, records } = uploadStorage();
  const pending = new File(["Pending file bytes"], "pending-team-file.txt", { type: "text/plain", lastModified: 145 });
  const storageScope = { kind: "instance" } as const;
  let web = await boot(accountId);
  const { page } = await web.api<{ page: PageDetail }>(team.pagePath);
  await web.api(personal.pagePath);
  let cell = await fileCellRecovery(web, accountId, team, journal);
  const savedInput = new File(["Saved team file"], "saved.txt", { type: "text/plain" });
  await cell.recovery.start([savedInput], cell.target());
  const readFiles = async (dest: typeof team, account = editor) => {
    const { row } = status(await account.get(`/api${dest.rowPath}`));
    return (row.values[dest.propertyId] ?? []) as FileValue[];
  };
  const [saved] = await readFiles(team);
  expect(saved?.name).toBe(savedInput.name);
  const sourceTarget = cell.target();

  patchPolicy(server.db, storageScope, 0, { limits: { storageBytes: 0 } });
  await cell.recovery.start([pending], cell.target());
  expect(cell.recovery.getSnapshot()).toMatchObject({ names: [pending.name], quota: true, canRetry: true, canDiscard: true });
  const held = [...records.values()][0]!;
  expect(held).toMatchObject({ name: pending.name, lastModified: 145 });
  expect(await held.blob.text()).toBe(await pending.text());
  journal.read.mockClear();

  const { captureContentAccess, contentLinkEvents } = await import("../src/lib/content-access");
  const links = contentLinkEvents(captureContentAccess(team.rowId, workspaceId));
  const actions = await pageActions(page);
  const clicks = vi.fn();
  vi.stubGlobal("document", { createElement: () => ({ click: clicks, remove() {} }), body: { append() {} } });
  const event = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
  const expectFenced = async () => {
    for (const handle of [links.onClick, links.onAuxClick, links.onContextMenu, links.onDragStart]) {
      const e = event();
      handle(e);
      expect(e.preventDefault).toHaveBeenCalledOnce();
    }
    expect(await actions.copyLink()).toBe(false);
    actions.exportMarkdown();
  };
  expect(await actions.copyLink()).toBe(true);
  actions.exportMarkdown();
  expect(client.clipboard).toHaveBeenCalledOnce();
  expect(clicks).toHaveBeenCalledOnce();

  client.network.onLine = false;
  web.authorizationNetwork(false);
  const clock = web.authorizationClock();
  web.acceptAuthorization(workspaceId, {
    sent: clock,
    received: clock,
    headers: new Headers({
      "Nibloft-Server-Time": String(clock.wall),
      "Nibloft-Offline-Authorized-Until": String(clock.wall + 1000),
    }),
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(clock.wall + 1000);
  try {
    await expectFenced();
    expect(web.mayUseDraft(team.rowId)).toBe(false);
    expect(web.mayUseDraft(personal.rowId)).toBe(true);
    expect(cell.recovery.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
    await expect(sourceTarget.applyFileCell(["late-source"], new AbortController().signal)).resolves.toBe(false);
  } finally {
    now.mockRestore();
  }

  await remove();
  client.network.onLine = true;
  web.authorizationNetwork(true);
  await web.refreshClientPolicy();
  const exports = [
    `/api${team.pagePath}/export`,
    `/api/workspaces/${workspaceId}/export`,
    `/api/databases/${team.database.id}/export?viewId=${team.database.views[0]!.id}`,
    `/api/databases/${team.database.id}/export?format=json`,
    `/api/attachments/${saved!.id}?download`,
  ];
  for (const path of exports) expect((await editor.get(path)).statusCode).toBe(404);
  const writes = client.writes.length;

  stopBrowser();
  vi.resetModules();
  client.mountWindow();
  client.network.onLine = false;
  web = await boot(accountId, true);
  cell = await fileCellRecovery(web, accountId, team, journal);
  const locked = async () => {
    await cell.recovery.recheck();
    await cell.recovery.retry();
    await cell.recovery.discard();
    expect(cell.recovery.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
    expect(journal.read).not.toHaveBeenCalled();
    expect(records.get(held.id)).toBe(held);
    expect(client.writes).toHaveLength(writes);
  };
  await locked();
  await rejoin();
  client.network.onLine = true;
  web = await boot(accountId);
  await expect(web.api(team.pagePath)).rejects.toMatchObject({ status: 404 });
  for (const path of exports) expect((await editor.get(path)).statusCode).toBe(404);
  await locked();

  await grant("viewer");
  await web.refreshClientPolicy();
  const viewer = (await web.api<{ page: PageDetail }>(team.pagePath)).page;
  expect(viewer.role).toBe("viewer");
  await locked();
  await expectFenced();
  expect(client.clipboard).toHaveBeenCalledOnce();
  expect(clicks).toHaveBeenCalledOnce();
  const viewerActions = await pageActions(viewer);
  expect(await viewerActions.copyLink()).toBe(true);
  for (const path of exports) {
    const result = await editor.get(path);
    expect(result.statusCode, path).toBe(200);
    expect(result.rawPayload.includes(Buffer.from(pending.name))).toBe(false);
  }
  expect(await readFiles(team)).toEqual([saved]);

  patchPolicy(server.db, storageScope, 1, { limits: { storageBytes: null } });
  await web.api(personal.pagePath);
  const personalCell = await fileCellRecovery(web, accountId, personal, journal);
  await personalCell.recovery.start([new File(["Personal file"], "personal.txt")], personalCell.target());
  expect(await readFiles(personal)).toEqual([expect.objectContaining({ name: "personal.txt" })]);
  expect(records.get(held.id)).toBe(held);

  await grant("editor");
  await web.refreshClientPolicy();
  const restored = (await web.api<{ page: PageDetail }>(team.pagePath)).page;
  expect(atLeast(restored.role, "editor")).toBe(true);
  await cell.recovery.recheck();
  expect(cell.recovery.getSnapshot()).toMatchObject({ names: [pending.name], canRetry: true });
  expect(await readFiles(team)).toEqual([saved]);
  await cell.recovery.retry();
  const files = await readFiles(team);
  expect(files).toEqual([saved, expect.objectContaining({ name: pending.name })]);
  expect((await editor.get(`/api/attachments/${files[1]!.id}`)).body).toBe(await pending.text());
  expect(records.size).toBe(0);
});

it("keeps staged file cells out of viewer exports until an authorized explicit retry", async () => {
  const { server, owner, editor, workspaceId, accountId, remove, rejoin, grant } = await fixture();
  const team = await fileDatabase(owner, workspaceId);
  const client = browser(editor);
  const web = await boot(accountId);
  await web.api(team.pagePath);
  const { journal, records } = uploadStorage();
  const cell = await fileCellRecovery(web, accountId, team, journal);
  const file = new File(["Accepted before removal"], "unlinked.txt");
  const rowPath = `/api${team.rowPath}`;
  let preparePath = "";
  client.afterReply.hook = async (path, method, response) => {
    if (path.startsWith(`${rowPath}?propertyId=`) && method === "PATCH") {
      expect(response.statusCode).toBe(200);
      preparePath = path;
      client.afterReply.hook = undefined;
      await remove();
    }
  };
  await cell.recovery.start([file], cell.target());
  const [held] = records.values();
  expect(held?.fileCellUpload).toMatchObject({ prepared: true });
  expect(await held?.blob.text()).toBe(await file.text());
  const stage = server.db.$client.prepare("SELECT attachment_id AS id FROM file_cell_uploads WHERE request_id = ?").get(held!.fileCellUpload!.id) as { id: string };
  expect((await editor.get(`/api/attachments/${stage.id}`)).statusCode).toBe(404);
  expect(cell.recovery.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
  expect(client.writes).toEqual([{ method: "PATCH", path: preparePath }]);

  await rejoin();
  await grant("viewer");
  await web.refreshClientPolicy();
  await web.api(team.pagePath);
  await cell.recovery.recheck();
  expect(journal.read).not.toHaveBeenCalled();
  expect(records.size).toBe(1);
  expect(status(await editor.get(rowPath)).row.values[team.propertyId]).toBeNull();
  expect((await editor.get(`/api/attachments/${stage.id}`)).statusCode).toBe(404);
  const zip = await editor.get(`/api${team.pagePath}/export?format=zip`);
  expect(zip.statusCode).toBe(200);
  expect(zip.rawPayload.includes(Buffer.from(file.name))).toBe(false);
  await grant("editor");
  await web.refreshClientPolicy();
  await web.api(team.pagePath);
  await cell.recovery.recheck();
  expect(client.writes).toHaveLength(1);
  await cell.recovery.retry();
  expect(client.writes).toEqual([{ method: "PATCH", path: preparePath }, { method: "PATCH", path: rowPath }]);
  expect(status(await editor.get(rowPath)).row.values[team.propertyId]).toEqual([{ id: stage.id, name: file.name }]);
  expect((await editor.get(`/api/attachments/${stage.id}`)).body).toBe(await file.text());
  expect(records.size).toBe(0);
});

it("keeps the same preparation and commit across two lost replies", async () => {
  const { server, owner, editor, workspaceId, accountId } = await fixture();
  const team = await fileDatabase(owner, workspaceId);
  const browserClient = browser(editor);
  const web = await boot(accountId);
  await web.api(team.pagePath);
  const { journal, records } = uploadStorage();
  const cell = await fileCellRecovery(web, accountId, team, journal);
  const file = new File(["Reply lost"], "lost-reply.txt");
  const rowPath = `/api${team.rowPath}`;
  const loseReply = (match: (url: string) => boolean) => {
    browserClient.afterReply.hook = async (url, method, response) => {
      if (method !== "PATCH" || !match(url)) return;
      expect(response.statusCode).toBe(200);
      browserClient.afterReply.hook = undefined;
      throw new TypeError("Connection lost");
    };
  };
  loseReply((url) => url.startsWith(`${rowPath}?propertyId=`));
  await cell.recovery.start([file], cell.target());
  expect(cell.recovery.getSnapshot().canRetry).toBe(true);
  const [held] = records.values();
  expect(held?.fileCellUpload).toMatchObject({ prepared: false });
  expect(status(await editor.get(rowPath)).row.values[team.propertyId]).toBeNull();

  loseReply((url) => url === rowPath);
  await cell.recovery.retry();
  expect([...records.values()][0]?.fileCellUpload).toEqual({ id: held!.fileCellUpload!.id, prepared: true });
  const files = status(await editor.get(rowPath)).row.values[team.propertyId];
  expect(files).toEqual([expect.objectContaining({ name: file.name })]);
  await cell.recovery.recheck();
  await cell.recovery.retry();
  expect(status(await editor.get(rowPath)).row.values[team.propertyId]).toEqual(files);
  expect(server.db.$client.prepare("SELECT count(*) FROM attachments WHERE page_id = ?").pluck().get(team.rowId)).toBe(1);
  expect(browserClient.writes).toEqual([
    browserClient.writes[0], browserClient.writes[0], { method: "PATCH", path: rowPath }, { method: "PATCH", path: rowPath },
  ]);
  expect(records.size).toBe(0);
});
