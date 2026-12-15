import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { pages, syncLinks } from "../src/db/schema.js";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { applyChanges, changesSince } from "../src/sync.js";
import { writeLegacyPageIdMigrations } from "./fixtures/page-id-migrations.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const TOKEN = "desktop-token-0123456789-0123456789";

// A real Nibloft server listening on a port, and the desktop app's local Nibloft talking to it.
let server: FastifyInstance;
let serverUrl: string;
let local: FastifyInstance;
let onServer: Client;
let onLocal: Client;
let oldSyncResponse: boolean;
let beforePush: (() => Promise<void>) | undefined;

beforeEach(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sync-server-"));
  const probe = await makeApp();
  await probe.close();
  server = await buildApp({
    db: openDb(":memory:"),
    config: loadConfig({ APP_SECRET: "server-secret-0123456789", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false", APP_URL: "http://127.0.0.1:1" }),
  });
  oldSyncResponse = false;
  beforePush = undefined;
  server.addHook("preHandler", async (req) => {
    if (req.routeOptions.url !== "/api/sync/:workspaceId/push" || !beforePush) return;
    const run = beforePush;
    beforePush = undefined;
    await run();
  });
  server.addHook("preSerialization", async (req, _reply, payload) => {
    if (!oldSyncResponse || req.routeOptions.url !== "/api/sync/:workspaceId/changes") return payload;
    const result = payload as ReturnType<typeof changesSince>;
    const changes = result.changes.map((change) =>
      change.entity === "page" && change.deleted && change.removedFromSpace ? { entity: change.entity, id: change.id, deleted: true } : change,
    );
    return { ...result, changes };
  });
  serverUrl = await server.listen({ port: 0, host: "127.0.0.1" });
  onServer = await setupAdmin(server);

  local = await makeApp(undefined, { NIBLOFT_DESKTOP_TOKEN: TOKEN, APP_URL: "http://127.0.0.1:45678" });
  await signInLocal();
});

async function signInLocal() {
  onLocal = new Client(local);
  const ticket = (await local.inject({ method: "POST", url: "/api/desktop/ticket", headers: { "x-nibloft-desktop-token": TOKEN } })).json().ticket;
  await onLocal.get(`/api/desktop/session?ticket=${ticket}`);
}

afterEach(async () => {
  await server.close();
  await local.close();
  server.db.$client.close();
  local.db.$client.close();
});

/** Links a server space as the user would: consent page on the server, back to the app with a code. */
async function link(workspaceId: string) {
  const start = await onLocal.post("/api/desktop/sync/link", { serverUrl });
  expect(start.statusCode, start.body).toBe(200);
  const url = new URL(start.json().authorizeUrl);
  expect(url.origin + url.pathname).toBe(`${serverUrl}/oauth/authorize`);
  const consent = await onServer.post("/api/oauth/authorize", {
    clientId: url.searchParams.get("client_id"),
    redirectUri: url.searchParams.get("redirect_uri"),
    codeChallenge: url.searchParams.get("code_challenge"),
    state: url.searchParams.get("state"),
    workspaceIds: [workspaceId],
    readOnly: false,
  });
  expect(consent.statusCode, consent.body).toBe(200);
  const back = new URL(consent.json().redirectUrl);
  expect(back.pathname).toBe("/api/desktop/sync/callback");
  const done = await onLocal.get(back.pathname + back.search);
  expect(done.headers.location).toBe("/sync?linked=1");
}

const upload = async (c: Client, pageId: string, bytes: string) => {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await c.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().attachment.id as string;
};
async function syncNow(ws: string) {
  const res = await onLocal.post(`/api/desktop/sync/${ws}/now`);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().links.find((entry: { workspaceId: string }) => entry.workspaceId === ws)).toMatchObject({ lastError: null });
}

function isRetired(app: FastifyInstance, id: string) {
  return !!app.db.$client.prepare("SELECT 1 FROM surface_retired_pages WHERE id = ?").get(id);
}

async function expectPage(client: Client, ws: string, id: string, state: "live" | "trashed" | "absent") {
  const page = await client.get(`/api/pages/${id}`);
  expect(page.statusCode).toBe(state === "live" ? 200 : 404);
  if (state === "live") expect(page.json().page.workspaceId).toBe(ws);
  const trash = await client.get(`/api/workspaces/${ws}/trash`);
  expect(trash.statusCode, trash.body).toBe(200);
  expect(trash.json().pages.some((entry: { id: string }) => entry.id === id)).toBe(state === "trashed");
}
type Thread = { id: string; resolvedAt: string | null; comments: { authorId: string; authorName: string; body: string }[] };
const threads = async (c: Client, page: string) => (await c.get(`/api/pages/${page}/comments`)).json().threads as Thread[];

describe("desktop app: linking a space of a server", () => {
  it.each([false, true])("S1 accepts the destination copy after a cross-space move (legacy server: %s)", async (legacyServer) => {
    oldSyncResponse = legacyServer;
    const from = (await onServer.post("/api/workspaces", { name: "Before" })).json().workspace.id as string;
    const to = (await onServer.post("/api/workspaces", { name: "After" })).json().workspace.id as string;
    const id = await onServer.createPage(from, "Moving page");
    const child = await onServer.createPage(from, "Moving child", id);
    await link(from);
    await expectPage(onLocal, from, id, "live");
    expect((await onServer.post(`/api/pages/${id}/move`, { workspaceId: to, parentId: null })).statusCode).toBe(200);
    await syncNow(from);
    await expectPage(onLocal, from, id, "absent");
    expect(isRetired(local, id)).toBe(legacyServer);
    expect(isRetired(local, child)).toBe(legacyServer);
    await link(to);
    await expectPage(onLocal, to, id, "live");
    await expectPage(onServer, to, id, "live");
    expect((await onServer.get(`/api/pages/${child}`)).json().page.parentId).toBe(id);
    expect((await onLocal.get(`/api/pages/${child}`)).json().page.parentId).toBe(id);
    expect(isRetired(local, id)).toBe(false);
    expect(isRetired(local, child)).toBe(false);
  });

  it("S2 accepts a server restore after the desktop cleared a linked space", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Clear here" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Temporary local deletion");
    await link(ws);
    expect((await onLocal.delete(`/api/workspaces/${ws}/content`)).statusCode).toBe(200);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "absent");
    await expectPage(onServer, ws, id, "trashed");
    expect((await onServer.post(`/api/pages/${id}/restore`)).statusCode).toBe(200);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "live");
    await expectPage(onServer, ws, id, "live");
    expect(isRetired(local, id)).toBe(false);
  });

  it.each([false, true])("S3 relinks a locally deleted space without trashing remote content (upgrade: %s)", async (upgraded) => {
    const config = local.config;
    const file = path.join(config.dataDir, "upgrade.db");
    async function restartLocal(open: () => ReturnType<typeof openDb>) {
      await local.close();
      local.db.$client.close();
      local = await buildApp({ db: open(), config });
      await signInLocal();
    }

    if (upgraded) {
      const migrations = path.join(config.dataDir, "legacy-migrations");
      writeLegacyPageIdMigrations(migrations);
      await restartLocal(() => {
        vi.stubEnv("MIGRATIONS_DIR", migrations);
        try {
          return openDb(file);
        } finally {
          vi.unstubAllEnvs();
        }
      });
    }
    const ws = (await onServer.post("/api/workspaces", { name: "Relink here" })).json().workspace.id as string;
    const localOnly = await onLocal.createPage(await onLocal.personalWorkspace(), "Local-only page");
    expect((await onLocal.delete(`/api/pages/${localOnly}`)).statusCode).toBe(200);
    expect((await onLocal.delete(`/api/pages/${localOnly}/permanent`)).statusCode).toBe(200);
    const parent = await onServer.createPage(ws, "Server page");
    const child = await onServer.createPage(ws, "Server child", parent);
    await link(ws);
    expect((await onLocal.delete(`/api/workspaces/${ws}`)).statusCode).toBe(200);
    if (upgraded) {
      expect(isRetired(local, parent)).toBe(false);
      await restartLocal(() => openDb(file));
    }
    expect(isRetired(local, parent)).toBe(true);
    expect(isRetired(local, child)).toBe(true);
    await link(ws);
    await syncNow(ws);
    for (const id of [parent, child]) {
      await expectPage(onLocal, ws, id, "live");
      await expectPage(onServer, ws, id, "live");
      expect(isRetired(local, id)).toBe(false);
    }
    expect(isRetired(local, localOnly)).toBe(true);
  });

  it("S4 keeps a server restore when the desktop permanently deletes its trashed copy", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Restore on server" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Keep on both");
    await link(ws);
    expect((await onLocal.delete(`/api/pages/${id}`)).statusCode).toBe(200);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "trashed");
    await expectPage(onServer, ws, id, "trashed");
    expect((await onServer.post(`/api/pages/${id}/restore`)).statusCode).toBe(200);
    expect((await onLocal.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    await syncNow(ws);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "live");
    await expectPage(onServer, ws, id, "live");
    expect(isRetired(local, id)).toBe(false);
  });

  it.each(["before pull", "before push", "during mixed push"])("recovers an offline desktop page privately when deleted %s", async (when) => {
    const ws = (await onServer.post("/api/workspaces", { name: "Delete on server" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Original");
    await link(ws);
    expect((await onLocal.patch(`/api/pages/${id}`, { title: "Offline edit" })).statusCode).toBe(200);
    const file = when === "before pull" ? await upload(onLocal, id, "Offline attachment") : null;
    if (file) {
      await onLocal.put(`/api/pages/${id}/content`, { markdown: "Offline body" });
      await onLocal.post(`/api/pages/${id}/comments`, { body: "Offline comment" });
    }
    const other = when === "during mixed push" ? await onLocal.createPage(ws, "Should still sync") : null;
    const remove = async () => {
      expect((await onServer.delete(`/api/pages/${id}`)).statusCode).toBe(200);
      expect((await onServer.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    };
    if (when !== "before pull") beforePush = remove;
    else await remove();
    await syncNow(ws);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "absent");
    await expectPage(onServer, ws, id, "absent");
    expect(isRetired(local, id)).toBe(true);
    expect(isRetired(server, id)).toBe(true);
    const copies = local.db.select().from(pages).where(eq(pages.title, "Offline edit")).all();
    expect(copies).toHaveLength(1);
    expect(copies[0].id).not.toBe(id);
    await expectPage(onLocal, await onLocal.personalWorkspace(), copies[0].id, "live");
    if (file) {
      expect((await onLocal.get(`/api/attachments/${file}?download=1`)).body).toBe("Offline attachment");
      expect(copies[0].contentText).toContain("Offline body");
      expect((await threads(onLocal, copies[0].id))[0].comments[0].body).toBe("Offline comment");
    }
    if (other) await expectPage(onServer, ws, other, "live");
    expect(server.db.select().from(pages).where(eq(pages.id, copies[0].id)).get()).toBeUndefined();
  });

  it("does not copy a page whose last edit was already pushed", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "No unsent edits" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Original");
    await link(ws);
    expect((await onLocal.patch(`/api/pages/${id}`, { title: "Sent" })).statusCode).toBe(200);
    await syncNow(ws);
    expect((await onServer.get(`/api/pages/${id}`)).json().page.title).toBe("Sent");
    expect((await onServer.delete(`/api/pages/${id}`)).statusCode).toBe(200);
    expect((await onServer.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    await syncNow(ws);
    expect(local.db.select().from(pages).where(eq(pages.title, "Sent")).all()).toEqual([]);
  });

  it("keeps the original and reports how to recover when no private destination is available", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Old link" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Original");
    await link(ws);
    local.db.update(syncLinks).set({ userId: null }).where(eq(syncLinks.workspaceId, ws)).run();
    expect((await onLocal.patch(`/api/pages/${id}`, { title: "My offline title" })).statusCode).toBe(200);
    expect((await onServer.delete(`/api/pages/${id}`)).statusCode).toBe(200);
    expect((await onServer.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    const status = (await onLocal.post(`/api/desktop/sync/${ws}/now`)).json().links[0];
    expect(status.lastError).toContain("My offline title");
    expect(status.lastError).toContain("Save your offline edits");
    expect(status.pending).toBeGreaterThan(0);
    expect((await onLocal.get(`/api/pages/${id}`)).json().page.title).toBe("My offline title");
    expect(isRetired(server, id)).toBe(true);
  });

  it("protects reservations in purely local spaces from non-authoritative sync writes", async () => {
    const ws = await onLocal.personalWorkspace();
    const id = await onLocal.createPage(ws, "Purely local");
    const stale = changesSince(local.db, ws, 0, null).changes.filter((change) => change.id === id);
    expect(stale).toHaveLength(1);
    expect((await onLocal.delete(`/api/pages/${id}`)).statusCode).toBe(200);
    expect((await onLocal.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    expect(await applyChanges(local.db, local.collab, ws, "test-peer", stale)).toBe(0);
    expect(await applyChanges(local.db, local.collab, ws, "test-peer", stale, { followMoves: true })).toBe(0);
    expect(await applyChanges(local.db, local.collab, ws, "test-peer", stale, { followMoves: true, pusher: await onLocal.id() })).toBe(0);
    expect(isRetired(local, id)).toBe(true);
    await expectPage(onLocal, ws, id, "absent");
  });

  it("keeps a local reservation when a linked pull cannot insert the page", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Retry the pull" })).json().workspace.id as string;
    const id = await onServer.createPage(ws, "Server page");
    await link(ws);
    expect((await onLocal.delete(`/api/pages/${id}`)).statusCode).toBe(200);
    expect((await onLocal.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    const change = changesSince(server.db, ws, 0, null).changes.find((entry) => entry.id === id);
    if (!change || change.entity !== "page" || change.deleted) throw new Error("Missing live fixture");
    const pull = (parentId: string | null) =>
      applyChanges(local.db, local.collab, ws, "server", [{ ...change, data: { ...change.data, parentId } }], { followMoves: true });

    expect(await pull(randomUUID())).toBe(0);
    expect(isRetired(local, id)).toBe(true);
    local.db.$client.exec("CREATE TEMP TRIGGER fail_page_insert BEFORE INSERT ON pages BEGIN SELECT RAISE(ABORT, 'test insert failure'); END");
    await expect(pull(null)).rejects.toThrow("test insert failure");
    expect(isRetired(local, id)).toBe(true);
    local.db.$client.exec("DROP TRIGGER fail_page_insert");
    expect((await onServer.patch(`/api/pages/${id}`, { title: "Retry the server page" })).statusCode).toBe(200);
    await syncNow(ws);
    await expectPage(onLocal, ws, id, "live");
    await expectPage(onServer, ws, id, "live");
  });

  it("brings the space, then keeps both sides in sync", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Famille" })).json().workspace.id;
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Vacances", parentId: null })).json().page.id;

    await link(ws);

    const links = (await onLocal.get("/api/desktop/sync")).json().links;
    expect(links).toEqual([expect.objectContaining({ workspaceId: ws, name: "Famille", serverUrl, lastError: null })]);
    expect((await onLocal.get(`/api/pages/${page}`)).json().page.title).toBe("Vacances");

    // Written on the computer, then synced.
    const mine = (await onLocal.post("/api/pages", { workspaceId: ws, title: "Valises", parentId: null })).json().page.id;
    expect((await onLocal.get("/api/desktop/sync")).json().links[0].pending).toBeGreaterThan(0);
    await onLocal.post(`/api/desktop/sync/${ws}/now`);
    expect((await onServer.get(`/api/pages/${mine}`)).json().page.title).toBe("Valises");
    expect((await onLocal.get("/api/desktop/sync")).json().links[0].pending).toBe(0);

    // And the other way.
    await onServer.patch(`/api/pages/${page}`, { title: "Vacances d'été" });
    await onLocal.post(`/api/desktop/sync/${ws}/now`);
    expect((await onLocal.get(`/api/pages/${page}`)).json().page.title).toBe("Vacances d'été");
  });

  it("keeps local edits and both cursors when the server requires typed-page support", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Study" })).json().workspace.id;
    await link(ws);
    const pending = await onLocal.createPage(ws, "Offline notes");
    const id = randomUUID();
    server.db.insert(pages).values({ id, workspaceId: ws, pageType: "notebook", title: "Typed notes" }).run();
    const cursors = () =>
      local.db.select({ pulledSeq: syncLinks.pulledSeq, pushedSeq: syncLinks.pushedSeq }).from(syncLinks).where(eq(syncLinks.workspaceId, ws)).get();
    const before = cursors();
    const response = await onLocal.post(`/api/desktop/sync/${ws}/now`);
    expect(response.json().links[0]).toMatchObject({ lastError: "sync_page_types_unsupported", pending: expect.any(Number) });
    expect(response.json().links[0].pending).toBeGreaterThan(0);
    expect(cursors()).toEqual(before);
    expect((await onLocal.get(`/api/pages/${pending}`)).statusCode).toBe(200);
    expect((await onServer.get(`/api/pages/${pending}`)).statusCode).toBe(404);
    expect((await onLocal.get(`/api/pages/${id}`)).statusCode).toBe(404);
  });

  it("brings the server's personal space as a space of its own", async () => {
    const personal = (await onServer.get("/api/workspaces")).json().workspaces.find((w: { kind: string }) => w.kind === "personal").id;
    await link(personal);
    const here = (await onLocal.get("/api/workspaces")).json().workspaces.find((w: { id: string }) => w.id === personal);
    expect(here).toMatchObject({ kind: "shared", name: `Personal space · ${new URL(serverUrl).host}` });
  });

  it("brings attached files both ways, and their deletion", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Famille" })).json().workspace.id;
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Photos", parentId: null })).json().page.id;
    const theirs = await upload(onServer, page, "photo du serveur");
    await link(ws);
    const here = await onLocal.get(`/api/attachments/${theirs}`);
    expect(here.statusCode).toBe(200);
    expect(here.body).toBe("photo du serveur");

    const mine = await upload(onLocal, page, "photo de l'ordinateur");
    await syncNow(ws);
    expect((await onServer.get(`/api/attachments/${mine}`)).body).toBe("photo de l'ordinateur");

    // Deleted with its page on the server: gone here too (files without an attachment are cleaned at start).
    await onServer.delete(`/api/pages/${page}`);
    await onServer.delete(`/api/pages/${page}/permanent`);
    await syncNow(ws);
    expect((await onLocal.get(`/api/attachments/${mine}`)).statusCode).toBe(404);
    expect((await onLocal.get(`/api/attachments/${theirs}`)).statusCode).toBe(404);
  });

  it("keeps comments with their authors, the computer's account being the server's one", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Famille" })).json().workspace.id;
    const alice = await inviteUser(server, onServer, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const aliceId = await alice.id();
    await onServer.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "editor" });
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Menu", parentId: null })).json().page.id;
    await alice.post(`/api/pages/${page}/comments`, { body: "On fait des crêpes ?" });
    await onServer.post(`/api/pages/${page}/comments`, { body: "Écrit sur le serveur" });
    await link(ws);

    const me = await onLocal.id();
    const here = await threads(onLocal, page);
    expect(here.map((t) => t.comments[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ authorId: aliceId, authorName: "Alice", body: "On fait des crêpes ?" }),
        expect.objectContaining({ authorId: me, body: "Écrit sur le serveur" }),
      ]),
    );
    // Alice's account here can't be used to sign in.
    expect((await new Client(local).post("/api/auth/login", { email: `${aliceId}@sync.invalid`, password: "x" })).statusCode).not.toBe(200);

    // Answered and resolved on the computer.
    const crepes = here.find((t) => t.comments[0].authorId === aliceId)!;
    await onLocal.post(`/api/comments/threads/${crepes.id}/replies`, { body: "Oui, avec <@" + me + ">" });
    await onLocal.post(`/api/comments/threads/${crepes.id}/resolve`, { resolved: true });
    await syncNow(ws);
    const serverMe = await onServer.id();
    const there = (await threads(onServer, page)).find((t) => t.id === crepes.id)!;
    expect(there.resolvedAt).not.toBeNull();
    expect(there.comments[1]).toMatchObject({ authorId: serverMe, body: `Oui, avec <@${serverMe}>` });
  });

  it("says when the address isn't a Nibloft server", async () => {
    const res = await onLocal.post("/api/desktop/sync/link", { serverUrl: "http://127.0.0.1:9" });
    expect(res.statusCode).toBe(400);
  });

  it("unlinks: the server forgets the app, the space stays here", async () => {
    const ws = (await onServer.post("/api/workspaces", { name: "Travail" })).json().workspace.id;
    await link(ws);
    expect((await onLocal.delete(`/api/desktop/sync/${ws}`)).statusCode).toBe(200);
    expect((await onLocal.get("/api/desktop/sync")).json().links).toEqual([]);
    expect((await onLocal.get(`/api/workspaces`)).json().workspaces.some((w: { id: string }) => w.id === ws)).toBe(true);
    const tokens = (await onServer.get("/api/tokens")).json();
    expect(JSON.stringify(tokens)).not.toContain("Nibloft pour ordinateur");
  });

  it("doesn't exist on a server", async () => {
    const res = await onServer.get("/api/desktop/sync");
    expect(res.statusCode).toBe(404);
  });
});
