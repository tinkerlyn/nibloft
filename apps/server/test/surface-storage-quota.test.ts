import { createHash, randomUUID } from "node:crypto";
import { bytesToBase64, encodeStroke, type SurfaceManifest, type SurfaceMutation, type SurfaceOperation } from "@nibloft/surface";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { teams, workspaceOwnership } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { assertAccountStorageCapacity, beginStorageWrite, storageUsage } from "../src/storage-quota.js";
import { purgeSurfaces } from "../src/surface-maintenance.js";
import { RETENTION_MS } from "../src/surface-store.js";
import { mobileSurfaces, surfaceDevice } from "./fixtures/mobile-surfaces.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const denied = { outcome: "rejected", status: 413, error: "storage_limit" };
const applied = { outcome: "applied", replayed: false };
const ink = encodeStroke({
  ink: "pen",
  width: 3,
  color: "default",
  blend: "normal",
  t0: 0,
  points: [
    { x: 2, y: 1, w: 3, dt: 0 },
    { x: 7, y: 5, w: 2, dt: 15 },
  ],
});
const inkBytes = ink.length + 2 + 128; // Packed stroke, empty JSON metadata, and the surface item allowance.
const attachmentBytes = 8;
const boundary = "nibloft-surface-quota";
const attachment = Buffer.from(
  `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="quota.txt"\r\nContent-Type: text/plain\r\n\r\n12345678\r\n--${boundary}--\r\n`,
);

let app: FastifyInstance;
let browser: Client;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  browser = await setupAdmin(app);
  space = await browser.personalWorkspace();
  ok(await browser.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
});

afterEach(async () => {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function storageRefusal(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json()).toMatchObject({ error: "storage_limit" });
}

const page = (id: string) => "/api/pages/" + id;
const manifest = async (id: string): Promise<SurfaceManifest> => ok(await browser.get(page(id) + "/surface"));
const usage = (scope: PolicyScope = instance) => storageUsage(app.db, scope);
const limit = (revision: number, bytes: number, scope: PolicyScope = instance) => patchPolicy(app.db, scope, revision, { limits: { storageBytes: bytes } });
const upload = (id: string) => browser.post(page(id) + "/attachments", attachment, { "content-type": `multipart/form-data; boundary=${boundary}` });

async function surface(pageType = "whiteboard", parentId?: string) {
  const { page: created } = ok(await browser.post("/api/pages", { workspaceId: space, pageType, title: pageType, parentId }));
  return manifest(created.id);
}

function draw(scopeId: string): Extract<SurfaceMutation, { op: "create" }> {
  return { op: "create", item: { id: randomUUID(), scopeId, type: "stroke", order: "a0", payload: { data: bytesToBase64(ink) } } };
}

function operation(head: SurfaceManifest, ...mutations: SurfaceMutation[]): SurfaceOperation {
  return { opId: randomUUID(), ...head.epoch, baseSeq: head.seq, mutations };
}

async function write(id: string, ...operations: SurfaceOperation[]) {
  return ok(await browser.post(page(id) + "/surface/ops", { operations })).results;
}

it("shares the allowance both ways with uploaded attachments and their outstanding writes", async () => {
  const board = await surface();
  const document = await browser.createPage(space, "Files");
  limit(0, inkBytes);
  const lease = beginStorageWrite(app.db, { id: randomUUID(), workspaceId: space, accountId: null, bytes: attachmentBytes });
  const stroke = operation(board, draw(board.pageId));
  try {
    expect(await write(board.pageId, stroke)).toMatchObject([denied]);
    expect(usage()).toEqual({ usedBytes: 0, reservedBytes: attachmentBytes });
  } finally {
    lease.close();
  }
  ok(await upload(document));
  expect(await write(board.pageId, stroke)).toMatchObject([denied]);
  expect(usage()).toEqual({ usedBytes: attachmentBytes, reservedBytes: 0 });

  limit(1, attachmentBytes + inkBytes);
  expect(await write(board.pageId, stroke)).toMatchObject([applied]);
  expect(usage()).toEqual({ usedBytes: attachmentBytes + inkBytes, reservedBytes: 0 });
  expect(ok(await browser.get("/api/auth/me/policy")).storage).toEqual(usage());
  storageRefusal(await upload(document));
});

it("allows text, same-size edits, net-zero replacements, replay, export, and deletion at or above the limit", async () => {
  const board = await surface();
  const drawing = draw(board.pageId);
  const created = operation(board, drawing);
  expect(await write(board.pageId, created)).toMatchObject([applied]);
  expect(usage().usedBytes).toBe(inkBytes);
  limit(0, 0);
  expect(await write(board.pageId, created)).toMatchObject([{ outcome: "applied", replayed: true }]);

  const textId = randomUUID();
  const text = operation(board, {
    op: "create",
    item: { id: textId, scopeId: board.pageId, order: "a1", type: "text", payload: { x: 0, y: 0, text: "Note", size: 20, color: "default" } },
  });
  const edit = operation(
    board,
    { op: "update", id: textId, baseRev: 1, payload: { text: "A much longer note" } },
    {
      op: "update",
      id: drawing.item.id,
      baseRev: 1,
      order: "a2",
    },
  );
  expect(await write(board.pageId, text, edit)).toMatchObject([applied, applied]);
  const replacement = draw(board.pageId);
  expect(await write(board.pageId, operation(board, replacement, { op: "delete", id: drawing.item.id, baseRev: 2 }))).toMatchObject([applied]);
  expect(usage().usedBytes).toBe(inkBytes);
  expect((await browser.get(page(board.pageId) + "/export")).statusCode).toBe(200);
  ok(await browser.delete(page(board.pageId)));
  expect(usage().usedBytes).toBe(inkBytes);
  ok(await browser.delete(page(board.pageId) + "/permanent"));
  expect(usage()).toEqual({ usedBytes: 0, reservedBytes: 0 });
});

it("meters only the net byte growth of drawing payload updates", async () => {
  const board = await surface();
  const id = randomUUID();
  const payload = { shape: "rect", rect: [0, 0, 10, 10], stroke: { color: "default", width: 1 } };
  const shapeBytes = Buffer.byteLength(JSON.stringify(payload)) + 128;
  expect(
    await write(
      board.pageId,
      operation(board, {
        op: "create",
        item: { id, scopeId: board.pageId, type: "shape", order: "a0", payload },
      }),
    ),
  ).toMatchObject([applied]);
  expect(usage().usedBytes).toBe(shapeBytes);
  limit(0, shapeBytes);
  const update = operation(board, { op: "update", id, baseRev: 1, payload: { fill: "default" } });
  expect(await write(board.pageId, update)).toMatchObject([denied]);
  expect(usage().usedBytes).toBe(shapeBytes);

  const updatedBytes = Buffer.byteLength(JSON.stringify({ ...payload, fill: "default" })) + 128;
  limit(1, updatedBytes);
  expect(await write(board.pageId, update)).toMatchObject([applied]);
  expect(usage().usedBytes).toBe(updatedBytes);
  limit(2, 0);
  expect(await write(board.pageId, operation(board, { op: "update", id, baseRev: 2, payload: { fill: null } }))).toMatchObject([applied]);
  expect(usage().usedBytes).toBe(shapeBytes);
});

it("serializes browser and device writes, and rolls back a refused operation behind an applied batch prefix", async () => {
  const board = await surface();
  const auth = await surfaceDevice(app, browser);
  const anon = new Client(app);
  const deviceWrite = async (...operations: SurfaceOperation[]) =>
    ok(await anon.post(mobileSurfaces + "/" + board.pageId + "/ops", { operations }, auth)).results;
  limit(0, inkBytes);
  const [web, device] = await Promise.all([write(board.pageId, operation(board, draw(board.pageId))), deviceWrite(operation(board, draw(board.pageId)))]);
  expect([web[0].outcome, device[0].outcome].sort()).toEqual(["applied", "rejected"]);
  expect([web[0], device[0]].find((result) => result.outcome === "rejected")).toMatchObject(denied);

  limit(1, 3 * inkBytes);
  const current = await manifest(board.pageId);
  const prefix = operation(current, draw(board.pageId));
  const refused = operation(current, draw(board.pageId), draw(board.pageId));
  const skipped = operation(current, draw(board.pageId));
  expect(await deviceWrite(prefix, refused, skipped)).toMatchObject([applied, denied, { outcome: "skipped" }]);
  expect((await manifest(board.pageId)).seq).toBe(current.seq + 1);
  expect(usage().usedBytes).toBe(2 * inkBytes);
  limit(2, 4 * inkBytes);
  expect(await deviceWrite(prefix, refused)).toMatchObject([{ outcome: "applied", replayed: true }, applied]);
  expect((await manifest(board.pageId)).seq).toBe(current.seq + 3);
  expect(usage().usedBytes).toBe(4 * inkBytes);
});

it("charges retained sheets on cross-owner moves and releases them on purge", async () => {
  const note = await surface("notebook");
  const sheet = { id: randomUUID(), kind: "sheet" as const, order: "a1", height: 1414.2, paper: { kind: "ruled" } };
  expect(await write(note.pageId, operation(note, { op: "addScope", scope: sheet }, draw(sheet.id)))).toMatchObject([applied]);
  const current = await manifest(note.pageId);
  const { rev, itemSeq } = current.scopes.find((scope) => scope.id === sheet.id)!;
  expect(await write(note.pageId, operation(current, { op: "deleteScope", id: sheet.id, baseRev: rev, baseItemSeq: itemSeq }))).toMatchObject([applied]);
  const { workspace } = ok(await browser.post("/api/workspaces", { name: "Team drawing space" }));
  const team: PolicyScope = { kind: "team", id: randomUUID() };
  app.db.insert(teams).values({ id: team.id, name: "Studio" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: workspace.id, teamId: team.id }).run();
  const owner: PolicyScope = { kind: "account", id: await browser.id() };
  limit(0, 0, team);
  expect(usage(owner).usedBytes).toBe(inkBytes);
  const move = () => browser.post(page(note.pageId) + "/move", { parentId: null, workspaceId: workspace.id });
  storageRefusal(await move());
  expect(ok(await browser.get(page(note.pageId))).page.workspaceId).toBe(space);
  expect(usage(team).usedBytes).toBe(0);

  limit(1, inkBytes, team);
  limit(0, 0); // Moving existing bytes does not grow the instance.
  ok(await move());
  expect(usage(owner).usedBytes).toBe(0);
  expect(usage(team).usedBytes).toBe(inkBytes);
  const hidden = await manifest(note.pageId);
  expect(await write(note.pageId, operation(hidden, { op: "restoreScope", id: sheet.id, baseRev: rev + 1 }))).toMatchObject([applied]);
  const restored = await manifest(note.pageId);
  expect(await write(note.pageId, operation(restored, { op: "deleteScope", id: sheet.id, baseRev: rev + 2, baseItemSeq: itemSeq }))).toMatchObject([applied]);
  purgeSurfaces(app.db, Date.now() + RETENTION_MS + 1000);
  expect(usage().usedBytes).toBe(0);
});

it("rolls back browser and device copies with files, then replays an admitted copy exactly once", async () => {
  const parent = await browser.createPage(space, "Mixed subtree");
  const pdf = Buffer.from("%PDF-1.4\n% Storage fixture\n%%EOF\n");
  const attachmentId = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(attachmentId, pdf, "application/pdf");
  await createFilePage(app.db, app.config.dataDir, {
    id: randomUUID(),
    workspaceId: space,
    parentId: parent,
    kind: "page",
    title: "PDF",
    userId: await browser.id(),
    attachment: {
      id: attachmentId,
      filename: "fixture.pdf",
      mimeType: "application/pdf",
      size: pdf.length,
      sha256: createHash("sha256").update(pdf).digest("hex"),
      pageCount: 1,
    },
  });
  const board = await surface("whiteboard", parent);
  ok(await upload(parent));
  expect(await write(board.pageId, operation(board, draw(board.pageId)))).toMatchObject([applied]);
  const treeBytes = attachmentBytes + pdf.length + inkBytes;
  limit(0, 2 * treeBytes - 1);
  const files = async () => {
    const ids: string[] = [];
    for await (const { id } of fileStore(app.config.dataDir).list()) ids.push(id);
    return ids.sort();
  };
  const original = await files();
  storageRefusal(await browser.post(page(parent) + "/duplicate"));
  expect(await files()).toEqual(original);
  expect(usage()).toEqual({ usedBytes: treeBytes, reservedBytes: 0 });

  const auth = await surfaceDevice(app, browser);
  const anon = new Client(app);
  const submit = (copyId: string) => {
    const command = { id: timeOrderedId(), type: "page.duplicate", payload: { id: parent, copyId }, base: {}, dependsOn: [] };
    return async () => ok(await anon.post("/api/mobile/v1/commands", { incarnation: board.epoch.incarnation, commands: [command] }, auth)).outcomes;
  };
  const deniedId = randomUUID();
  expect(await submit(deniedId)()).toMatchObject([{ outcome: "refused", reason: "validation", message: expect.any(String) }]);
  expect((await browser.get(page(deniedId))).statusCode).toBe(404);
  expect(await files()).toEqual(original);
  expect(usage()).toEqual({ usedBytes: treeBytes, reservedBytes: 0 });

  limit(1, 2 * treeBytes);
  const admitted = submit(randomUUID());
  expect(await admitted()).toMatchObject([{ outcome: "applied" }]);
  expect(await admitted()).toMatchObject([{ outcome: "applied" }]);
  expect(usage()).toEqual({ usedBytes: 2 * treeBytes, reservedBytes: 0 });
  expect(await files()).toHaveLength(4);
});

it("pools durable per-account plugin values with drawings and applies independent owner and instance ceilings", async () => {
  const board = await surface();
  const owner: PolicyScope = { kind: "account", id: await browser.id() };
  const db = app.db.$client;
  db.prepare("INSERT INTO plugin_user_store (plugin_id, user_id, key, value, updated_at) VALUES ('fixture', ?, 'note', ?, 1)").run(owner.id, '"é"');
  db.prepare("INSERT INTO plugin_user_data (plugin_id, user_id, value, updated_at) VALUES ('fixture', ?, ?, 1)").run(owner.id, "α");
  expect(usage(owner).usedBytes).toBe(6);
  expect(usage().usedBytes).toBe(6);

  limit(0, 6 + inkBytes, owner);
  const lease = beginStorageWrite(app.db, { id: randomUUID(), workspaceId: space, accountId: null, bytes: inkBytes - 1 });
  const stroke = operation(board, draw(board.pageId));
  try {
    expect(() => app.db.transaction((tx) => assertAccountStorageCapacity(tx, owner.id, 2))).toThrow(expect.objectContaining({ code: "storage_limit" }));
    expect(await write(board.pageId, stroke)).toMatchObject([denied]);
  } finally {
    lease.close();
  }
  expect(await write(board.pageId, stroke)).toMatchObject([applied]);
  limit(1, 6 + inkBytes + 1, owner);
  limit(0, 6 + inkBytes);
  expect(() => app.db.transaction((tx) => assertAccountStorageCapacity(tx, owner.id, 1))).toThrow(expect.objectContaining({ code: "storage_limit" }));
  expect(() => app.db.transaction((tx) => assertAccountStorageCapacity(tx, owner.id, -1))).not.toThrow();
});
