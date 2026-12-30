import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import { CHANGE_SOURCES } from "@nibloft/shared/row-events";
import { RETENTION_MS } from "../src/surface-store.js";
import { SURFACE_LIMITS, type SurfaceOperation } from "@nibloft/surface";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newToken } from "../src/auth/tokens.js";
import { markMobileBackupForRestore, startMobileGeneration } from "../src/mobile/changes/generation.js";
import { purgeSurfaces } from "../src/surface-maintenance.js";
import { ADMIN, Client, inviteUser, makeApp } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { catalogGuest } from "./fixtures/mobile-catalog.js";
import { baselineOf, changesPath, pull, snapshot } from "./fixtures/mobile-changes.js";
import { accountHeader, createHeaders, incarnation, json, mobileSurfaces as root, surfaceDevice } from "./fixtures/mobile-surfaces.js";
import fixture from "../../mobile/test/fixtures/page-types/surfaces.json" with { type: "json" };
import creates from "../../mobile/test/fixtures/page-types/offline-creates.json" with { type: "json" };

const fixedTime = "2026-01-02T03:04:05.000Z";
const workspaceId = creates.page.request.body.workspaceId;
const databaseId = creates.row.request.url.split("/")[3]!;
const actor = fixture.notebook.manifest.scopes[0]!.createdBy;
const notebookId = fixture.notebook.manifest.pageId;
const sheetId = fixture.notebook.manifest.scopes[0]!.id;
const boardId = fixture.board.manifest.pageId;
const manifest = (id: string) => root + "/" + id + "/manifest";
const ops = (id: string) => root + "/" + id + "/ops";
const items = (id: string, scope: string) => root + "/" + id + "/scopes/" + scope + "/items";
const notebookItems = items(notebookId, sheetId);

function portable(body: unknown) {
  return JSON.parse(
    JSON.stringify(body, (key, value: unknown) => {
      if (key === "next" && typeof value === "string") return "fixture-continuation." + "a".repeat(43);
      if (["createdAt", "updatedAt", "deletedAt"].includes(key) && typeof value === "string") return fixedTime;
      return value;
    }),
  );
}

let app: FastifyInstance;
let owner: Client;
let anon: Client;
let device: Record<string, string>;
let refreshToken: string;

beforeEach(async () => {
  vi.setSystemTime(new Date(fixedTime));
  app = await makeApp();
  owner = new Client(app);
  anon = new Client(app);
  json(await owner.post("/api/setup", { ...ADMIN, locale: "en" }));
  const realOwner = await owner.id();
  // Keep the shipped identities while using real cookies and device credentials.
  app.db.$client.prepare("INSERT INTO workspaces (id, name, kind) VALUES (?, 'Lessons', 'shared')").run(workspaceId);
  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").run(workspaceId, realOwner);
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(incarnation);
  json(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const pair = await signInDevice(anon, owner);
  device = { ...bearer(pair.access_token), [accountHeader]: realOwner };
  refreshToken = pair.refresh_token;
});

afterEach(async () => {
  vi.useRealTimers();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

const read = (url: string, headers = device) => anon.request("GET", url, undefined, headers);
const post = (url: string, body: unknown, headers = device) => anon.post(url, body, headers);
const asFixtureActor = (body: unknown) => JSON.parse(JSON.stringify(portable(body)).replaceAll(device[accountHeader]!, actor));

async function seedNotebook(id = notebookId, initialSheetId = sheetId, parentId?: string) {
  const result = await owner.post("/api/pages", { id, initialSheetId, workspaceId, parentId, pageType: "notebook" }, createHeaders(randomUUID()));
  json(result);
}

function operation(scopeId: string, overrides: Partial<SurfaceOperation> = {}): SurfaceOperation {
  return {
    opId: randomUUID(),
    incarnation,
    generation: 1,
    baseSeq: 1,
    mutations: [
      { op: "create", item: { id: randomUUID(), scopeId, order: "a0", type: "text", payload: { x: 0, y: 0, text: "Note", size: 20, color: "default" } } },
    ],
    ...overrides,
  };
}

function state() {
  return ["surface_heads", "surface_items", "surface_scopes", "surface_receipts", "surface_create_keys", "agent_activity"].map((table) =>
    app.db.$client.prepare("SELECT * FROM " + table).all(),
  );
}

it("creates and replays the shipped page and row intents through a device", async () => {
  const db = app.db.$client;
  for (const [position, [id, title, kind]] of [
    [randomUUID(), "Notes", "page"],
    [databaseId, "Lessons", "database"],
  ].entries()) {
    db.prepare("INSERT INTO pages (id, workspace_id, title, kind, position) VALUES (?, ?, ?, ?, ?)").run(id, workspaceId, title, kind, position);
  }
  const saveProperty = db.prepare("INSERT INTO database_properties (id, database_id, name, type, position) VALUES (?, ?, ?, ?, ?)");
  for (const [position, id] of Object.keys(creates.row.answer.row.values).entries())
    saveProperty.run(id, databaseId, "Fixture " + position, position === 0 ? "title" : "text", position);

  for (const kind of ["page", "row"] as const) {
    const data = creates[kind];
    const route = root + "/" + kind + "s";
    const body = kind === "row" ? { ...data.request.body, databaseId } : data.request.body;
    const headers = { ...device, ...data.request.headers };
    const before = state();
    expect(json(await post(route, body, { ...headers, [accountHeader]: randomUUID() }), 403).error).toBe("forbidden");
    expect(state()).toEqual(before);
    expect(asFixtureActor(json(await post(route, body, headers), data.status))).toEqual(data.answer);
    expect(asFixtureActor(json(await post(route, body, headers), data.status))).toEqual(data.replay);
    expect(asFixtureActor(json(await read(manifest(data.request.body.id))))).toEqual(data.manifest);
  }
  const { body, headers } = creates.page.request;
  const before = state();
  expect(json(await post(root + "/pages", body, { ...device, ...headers, "x-nibloft-sync-incarnation": "0".repeat(32) }), 409)).toEqual(
    creates.errors.staleEpoch.body,
  );
  expect(json(await post(root + "/pages", { ...body, title: "Changed after send" }, { ...device, ...headers }), 409)).toEqual(
    creates.errors.changedIntent.body,
  );
  expect(json(await post(root + "/pages", body, { ...device, ...headers, "idempotency-key": randomUUID() }), 409)).toEqual(creates.errors.reservedId.body);
  expect(state()).toEqual(before);
  expect(json(await owner.get("/api/tokens/activity")).activity).toEqual([]);
});

it("sends a device nothing of the links beside its new row, which the page in the browser gets", async () => {
  const { database } = json(await owner.post("/api/databases", { workspaceId, title: "Linked items" }));
  json(await owner.put(`/api/databases/${database.id}/structure`, { related: true }));
  const body = { id: randomUUID(), databaseId: database.id, pageType: "whiteboard", title: "Board" };
  const made = json(await post(root + "/rows", body, { ...device, ...createHeaders(randomUUID()) }));
  expect(Object.keys(made).sort()).toEqual(["people", "related", "row"]);
  expect(app.db.$client.prepare("SELECT source, actor_id FROM row_changes WHERE row_id = ?").all(body.id)).toEqual([
    { source: CHANGE_SOURCES.indexOf("ipad"), actor_id: await owner.id() },
  ]);
  expect(json(await owner.get(`/api/databases/${database.id}/rows/${body.id}`)).links).toEqual({ rows: [], editable: true });
});

it("refuses to replay an explicit row create after the row moves to another database", async () => {
  const { database: original } = json(await owner.post("/api/databases", { workspaceId, title: "Original database" }));
  const { database: destination } = json(await owner.post("/api/databases", { workspaceId, title: "Destination database" }));
  const body = { id: randomUUID(), databaseId: original.id, pageType: "whiteboard", title: "Moved board" };
  const headers = { ...device, ...createHeaders(randomUUID()) };
  expect(json(await post(root + "/rows", body, headers)).row.id).toBe(body.id);
  expect(json(await post(root + "/rows", body, headers)).row.id).toBe(body.id);

  // The browser move route only reorders rows within one database. Seed the changed parent directly.
  app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(destination.id, body.id);
  expect(json(await owner.get("/api/databases/" + destination.id + "/rows/" + body.id)).row.id).toBe(body.id);
  const before = state();
  expect(json(await post(root + "/rows", body, headers), 404).error).toBe("not_found");
  expect(state()).toEqual(before);
});

it("keeps a token's activity entry after three committed device surface edits", async () => {
  await seedNotebook();
  const { token } = json(await owner.post("/api/tokens", { name: "Surface API", workspaceIds: [workspaceId], readOnly: false, expiresInDays: null }));
  const readActivity = async () => json(await owner.get("/api/tokens/activity")).activity;
  expect(await readActivity()).toEqual([]);
  const tokenResult = json(await post("/api/pages/" + notebookId + "/surface/ops", { operations: [operation(sheetId)] }, bearer(token)));
  expect(tokenResult.results).toMatchObject([{ outcome: "applied", replayed: false }]);
  const before = await readActivity();
  expect(before).toEqual([expect.objectContaining({ action: "surface.edit", agent: "Surface API", pageId: notebookId })]);

  for (let i = 0; i < 3; i++) {
    const result = json(await post(ops(notebookId), { operations: [operation(sheetId)] }));
    expect(result.results).toMatchObject([{ outcome: "applied", replayed: false }]);
  }
  expect(await readActivity()).toEqual(before);
});

it("matches shipped Notebook and Whiteboard reads, writes, replay and retirement", async () => {
  await seedNotebook();
  json(await owner.post("/api/pages", { id: boardId, workspaceId, pageType: "whiteboard" }, createHeaders(randomUUID())));
  expect(asFixtureActor(json(await read(manifest(notebookId))))).toEqual(fixture.notebook.manifest);
  expect(asFixtureActor(json(await read(manifest(boardId))))).toEqual({
    ...fixture.board.manifest,
    seq: 1,
    lowWater: 0,
    scopes: fixture.board.manifest.scopes.map((scope) => ({ ...scope, itemSeq: 0, itemCount: 0 })),
  });
  const links = json(await read(root + "/" + notebookId + "/body"));
  expect(links).toMatchObject({
    pageType: "notebook",
    schemaVersion: 1,
    epoch: fixture.notebook.manifest.epoch,
    surface: { manifest: manifest(notebookId), items: items(notebookId, "{scopeId}"), ops: ops(notebookId) },
    assets: { pageId: notebookId, attachmentIds: [] },
  });
  const etag = (await read(links.surface.manifest)).headers.etag!;
  expect((await read(links.surface.manifest, { ...device, "if-none-match": etag })).statusCode).toBe(304);
  expect(json(await post(ops(boardId), fixture.board.write.body))).toEqual(fixture.board.write.answer);
  expect(asFixtureActor(json(await read(items(boardId, boardId))))).toEqual(fixture.board.items);
  expect(json(await read(notebookItems))).toEqual(fixture.notebook.initialItems);
  expect(json(await post(ops(notebookId), fixture.operations.first.body))).toEqual(fixture.operations.first.answer);
  const first = json(await read(notebookItems + "?limit=1"));
  expect(asFixtureActor(first)).toEqual(fixture.notebook.fullFirstPage);
  const continuation = notebookItems + "?next=" + first.next;
  const otherDevice = await surfaceDevice(app, owner);
  expect(json(await read(continuation, otherDevice), 400).error).toBe("invalid_input");
  expect(json(await owner.get("/api/pages/" + notebookId + "/surface/scopes/" + sheetId + "/items?next=" + first.next), 400).error).toBe("invalid_input");
  expect(asFixtureActor(json(await read(continuation)))).toEqual(fixture.notebook.fullLastPage);
  expect(json(await post(ops(notebookId), fixture.operations.mixedReplay.body))).toEqual(fixture.operations.mixedReplay.answer);
  expect(json(await post(ops(notebookId), fixture.operations.operationIdReused.body))).toEqual(fixture.operations.operationIdReused.answer);
  const delta = notebookItems + "?since=1&epoch=" + incarnation + ".1";
  expect(asFixtureActor(json(await read(delta)))).toEqual(fixture.notebook.delta);
  expect(asFixtureActor(json(await read(manifest(notebookId))))).toEqual(fixture.notebook.changedManifest);

  vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
  const { access_token } = json(
    await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: refreshToken,
      refresh_request_id: newToken(),
    }),
  );
  device = { ...device, ...bearer(access_token) };
  const expired = fixture.resets.expiredContinuation;
  expect(json(await read(continuation), expired.status)).toEqual(expired.body);
  vi.setSystemTime(new Date(fixedTime));
  purgeSurfaces(app.db, Date.now() + RETENTION_MS + 86_400_000);
  expect(asFixtureActor(json(await read(manifest(boardId))))).toEqual(fixture.board.manifest);
  for (const { query, status, body } of [fixture.resets.tooOld, fixture.resets.tooNew, fixture.resets.otherEpoch]) {
    expect(json(await read(notebookItems + query), status)).toEqual(body);
  }
  const before = state();
  expect(json(await post(ops(notebookId), fixture.operations.afterReceiptPurge.body))).toEqual(fixture.operations.afterReceiptPurge.answer);
  expect(state()).toEqual(before);
  expect(json(await read(notebookItems)).cursor).toBe(5);
});

it("rejects foreign scopes atomically, unrelated accounts, read-only roles, locks and trashed ancestors", async () => {
  const parent = await owner.createPage(workspaceId, "Notebook parent");
  await seedNotebook(notebookId, sheetId, parent);
  const otherSheet = randomUUID();
  await seedNotebook(randomUUID(), otherSheet);
  const user = await inviteUser(app, owner, { name: "Reader", email: "reader@surface.test", password: "surface-guest", locale: "en" });
  const other = await surfaceDevice(app, user);
  const userId = await user.id();
  const valid = operation(sheetId);
  const request = { operations: [valid] };
  const foreign = operation(otherSheet);
  const before = state();
  expect(json(await read(items(notebookId, otherSheet)), 404).error).toBe("not_found");
  expect(json(await post(ops(notebookId), { operations: [{ ...valid, mutations: [...valid.mutations, ...foreign.mutations] }] })).results[0]).toMatchObject({
    outcome: "rejected",
    status: 404,
    error: "not_found",
  });
  expect(json(await post(ops(notebookId), request, other), 404).error).toBe("not_found");
  for (const role of ["viewer", "commenter", "editor"]) {
    json(await owner.put("/api/pages/" + notebookId + "/shares", { userId, role }));
    if (role !== "editor") expect(json(await post(ops(notebookId), request, other), 403).error).toBe("forbidden");
    expect(json(await post(ops(notebookId), request, { ...other, [accountHeader]: device[accountHeader]! }), 403).error).toBe("forbidden");
  }
  const { [accountHeader]: account, ...missingAccount } = device;
  expect(account).toBeTruthy();
  expect(json(await post(ops(notebookId), request, missingAccount), 400).error).toBe("invalid_input");
  json(await owner.patch("/api/pages/" + notebookId, { locked: true }));
  expect(json(await post(ops(notebookId), request), 423).error).toBe("locked");
  expect(json(await read(manifest(notebookId))).actions).toEqual({ edit: false, reason: "locked" });
  expect(state()).toEqual(before);
  json(await owner.delete("/api/pages/" + parent));
  const trashed = state();
  expect(json(await post(ops(notebookId), request), 404).error).toBe("not_found");
  expect(state()).toEqual(trashed);
});

it("refuses version 1 streams on a newer body while exposing the stored descriptor version", async () => {
  await seedNotebook();
  app.db.$client.prepare("UPDATE surface_heads SET schema_version = 2 WHERE page_id = ?").run(notebookId);
  const before = state();
  expect(json(await read(root + "/" + notebookId + "/body"))).toMatchObject({
    schemaVersion: 2,
    actions: { read: true, edit: false, reason: "unsupported_version" },
    assets: { pageId: notebookId, attachmentIds: null },
  });
  for (const response of [await read(manifest(notebookId)), await read(notebookItems), await post(ops(notebookId), { operations: [operation(sheetId)] })]) {
    expect(json(response, 409)).toMatchObject({ error: "unsupported_surface_version", schemaVersion: 2 });
  }
  expect(state()).toEqual(before);
});

it("uses the S05 restore incarnation for the surface reset and refuses a stale receipt or fresh intent", async () => {
  await seedNotebook();
  const replica = await snapshot(anon, device);
  const accepted = operation(sheetId);
  expect(json(await post(ops(notebookId), { operations: [accepted] })).results[0].outcome).toBe("applied");
  const cursor = json(await read(notebookItems)).cursor;
  markMobileBackupForRestore(app.db.$client);
  startMobileGeneration(app.db.$client, ":memory:");
  const current = json(await read(manifest(notebookId))).epoch;
  expect(current.incarnation).not.toBe(incarnation);
  expect((await snapshot(anon, device)).watermark.incarnation).toBe(current.incarnation);
  const reset = await post(changesPath, { watermark: replica.watermark, baseline: baselineOf(replica.entries), fingerprintVersion: 1 });
  expect(json(reset, 409)).toMatchObject({ error: "catalog_changes_reset", reason: "generation_changed", generation: current.incarnation });
  expect(json(await read(notebookItems + "?since=" + cursor + "&epoch=" + incarnation + ".1"), 410)).toMatchObject({
    error: "resync_required",
    reason: "epoch_changed",
    epoch: current,
  });
  const before = state();
  for (const stale of [accepted, operation(sheetId), operation(sheetId, { incarnation: current.incarnation, generation: current.generation + 1 })]) {
    expect(json(await post(ops(notebookId), { operations: [stale] })).results[0]).toMatchObject({ error: "stale_epoch", epoch: current });
  }
  expect(state()).toEqual(before);
  expect(json(await post(ops(notebookId), { operations: [operation(sheetId, current)] })).results[0].outcome).toBe("applied");
});

it("removes a lost grant via S05 and no longer serves reads, continuations or replay", async () => {
  await seedNotebook();
  const guest = await catalogGuest(app, owner, notebookId);
  const userId = await guest.id();
  json(await owner.put("/api/pages/" + notebookId + "/shares", { userId, role: "editor" }));
  const headers = await surfaceDevice(app, guest);
  const replica = await snapshot(anon, headers);
  expect(replica.entries).toContainEqual(expect.objectContaining({ type: "page", id: notebookId }));
  expect(json(await post(ops(notebookId), fixture.operations.first.body, headers)).results[0].outcome).toBe("applied");
  const cursor = json(await read(notebookItems + "?limit=1", headers)).next;
  expect(typeof cursor).toBe("string");
  json(await owner.request("DELETE", "/api/pages/" + notebookId + "/shares/" + userId));
  const before = state();
  for (const url of [root + "/" + notebookId + "/body", manifest(notebookId), notebookItems + "?next=" + cursor]) {
    expect(json(await read(url, headers), 404).error).toBe("not_found");
  }
  expect(json(await post(ops(notebookId), fixture.operations.first.body, headers), 404).error).toBe("not_found");
  const updated = await pull(anon, headers, replica, () => 10);
  expect(updated.changes[0]?.type).toBe("remove");
  expect(updated.entries).not.toContainEqual(expect.objectContaining({ type: "page", id: notebookId }));
  expect(state()).toEqual(before);
});

it("caps payloads and spends read and write budgets per device session", async () => {
  await seedNotebook();
  const oversized = "x".repeat(SURFACE_LIMITS.requestBytes);
  expect(json(await post(ops(notebookId), { oversized }), 413).error).toBe("payload_too_large");
  expect(json(await post(root + "/pages", { oversized }), 413).error).toBe("payload_too_large");
  const limited = (response: Awaited<ReturnType<typeof read>>) => {
    expect(json(response, 429).error).toBe("too_many_requests");
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  };
  for (let i = 0; i < 120; i++) expect((await read(i % 2 ? manifest(notebookId) : notebookItems)).statusCode).toBe(200);
  limited(await read(root + "/" + notebookId + "/body"));
  for (let i = 0; i < 60; i++) expect((await post(i % 2 ? root + "/rows" : root + "/pages", {})).statusCode).toBe(400);
  limited(await post(ops(notebookId), { operations: [operation(sheetId)] }));
  const other = await surfaceDevice(app, owner);
  expect((await read(manifest(notebookId), other)).statusCode).toBe(200);
  expect(json(await post(ops(notebookId), { operations: [operation(sheetId)] }, other)).results[0].outcome).toBe("applied");
}, 30_000);
