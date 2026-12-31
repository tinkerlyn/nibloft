import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import yauzl from "yauzl";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, FastifyReply, LightMyRequestResponse } from "fastify";
import {
  bytesToBase64,
  compareByOrder,
  encodeStroke,
  SURFACE_LIMITS,
  transformBounds,
  strokeBounds,
  type NewItem,
  type SurfaceItem,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfaceMutation,
  type SurfaceOperation,
  type SurfaceOpsResponse,
  type SurfacePageType,
  type SurfaceOpResult,
} from "@nibloft/surface";
import { accessReads, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { purgeSurfaces, projectSurfaceText } from "../src/surface-maintenance.js";
import { surfaceReadLimit } from "../src/surface-reads.js";
import { RETENTION_MS, idBytes } from "../src/surface-store.js";

let app: FastifyInstance;
let admin: Client;
let workspace: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  workspace = await admin.personalWorkspace();
  ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

function ok<T = any>(response: LightMyRequestResponse): T {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function problem(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error });
  return response.json();
}

const pagePath = (id: string) => "/api/pages/" + id;
const manifestPath = (id: string) => pagePath(id) + "/surface";
const itemPath = (id: string, scope: string) => manifestPath(id) + "/scopes/" + scope + "/items";
const opsPath = (id: string) => manifestPath(id) + "/ops";
const incarnation = async () => ok(await admin.get("/api/capabilities")).surfaceSync.incarnation as string;
const epochParam = ({ epoch }: SurfaceManifest) => epoch.incarnation + "." + epoch.generation;

async function makeSurface(pageType: SurfacePageType = "notebook", options: Record<string, unknown> = {}) {
  const { page } = ok(await admin.post("/api/pages", { workspaceId: workspace, pageType, title: "Drawing", ...options }));
  return manifest(page.id);
}
async function manifest(id: string, client = admin) {
  return ok<SurfaceManifest>(await client.get(manifestPath(id)));
}
async function read(id: string, scope: string, query = "", client = admin) {
  return ok<SurfaceItemsPage>(await client.get(itemPath(id, scope) + query));
}
async function share(pageId: string, role = "editor") {
  const user = await inviteUser(app, admin, { email: "alice@example.test", name: "Alice", password: "alice-password" });
  ok(await admin.put(pagePath(pageId) + "/shares", { userId: await user.id(), role }));
  return user;
}
const strokeBytes = encodeStroke({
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
const stroke = bytesToBase64(strokeBytes);

function newItem(scopeId: string, fields: Partial<NewItem> = {}): Extract<SurfaceMutation, { op: "create" }> {
  return { op: "create", item: { id: randomUUID(), scopeId, type: "stroke", order: "a0", payload: { data: stroke }, ...fields } };
}
function newSheet(id = randomUUID(), order = "a1"): Extract<SurfaceMutation, { op: "addScope" }> {
  return { op: "addScope", scope: { id, kind: "sheet", order, height: 1414.2, paper: { kind: "ruled" } } };
}
function operation(head: SurfaceManifest, ...mutations: SurfaceMutation[]): SurfaceOperation {
  return { opId: randomUUID(), ...head.epoch, baseSeq: head.seq, mutations };
}
async function send(id: string, ops: SurfaceOperation[], client = admin) {
  return ok<SurfaceOpsResponse>(await client.post(opsPath(id), { operations: ops })).results;
}
async function mutate(head: SurfaceManifest, mutations: SurfaceMutation[], client = admin) {
  return (await send(head.pageId, [operation(head, ...mutations)], client))[0];
}
function applied(result: SurfaceOpResult) {
  expect(result).toMatchObject({ outcome: "applied", status: 200, replayed: false });
}
function dbState(page: string) {
  const sqlite = app.db.$client;
  const head = sqlite.prepare("SELECT * FROM surface_heads WHERE page_id = ?").get(page) as { pk: number };
  return {
    head,
    scopes: sqlite.prepare("SELECT * FROM surface_scopes WHERE head = ? ORDER BY pk").all(head.pk),
    items: sqlite.prepare("SELECT * FROM surface_items WHERE head = ? ORDER BY seq").all(head.pk),
    receipts: sqlite.prepare("SELECT * FROM surface_receipts WHERE head = ? ORDER BY seq").all(head.pk),
  };
}

function copyOnlySurfaceItem(pageId: string, scopeId: string, itemId: string, copies: number): string[] {
  const sqlite = app.db.$client;
  return sqlite.transaction(() => {
    const { head, scope, seq, bytes } = sqlite
      .prepare<[string, string], { head: number; scope: number; seq: number; bytes: number }>(
        `SELECT h.pk AS head, s.pk AS scope, h.seq, s.live_bytes AS bytes
         FROM surface_heads h JOIN surface_scopes s ON s.head = h.pk
         WHERE h.page_id = ? AND s.id = ? AND s.live_items = 1`,
      )
      .get(pageId, scopeId)!;
    const template = idBytes(itemId);
    const copy = sqlite.prepare(
      `INSERT INTO surface_items (head, scope, id, type, order_key, rev, seq, payload, data, min_x, min_y, max_x, max_y, created_by, created_at, updated_at)
       SELECT head, scope, ?, type, order_key, rev, ?, payload, data, min_x, min_y, max_x, max_y, created_by, created_at, updated_at
       FROM surface_items WHERE head = ? AND scope = ? AND id = ?`,
    );
    const ids = Array.from({ length: copies }, (_, index) => {
      const id = randomUUID();
      copy.run(idBytes(id), seq + index + 1, head, scope, template);
      return id;
    });
    const addedBytes = copies * bytes;
    sqlite
      .prepare("UPDATE surface_scopes SET item_seq = ?, live_items = live_items + ?, live_bytes = live_bytes + ? WHERE pk = ?")
      .run(seq + copies, copies, addedBytes, scope);
    sqlite
      .prepare("UPDATE surface_heads SET seq = ?, live_items = live_items + ?, issued_items = issued_items + ?, retained_bytes = retained_bytes + ? WHERE pk = ?")
      .run(seq + copies, copies, copies, addedBytes, head);
    return ids;
  })();
}

describe("surface reads", () => {
  it("initializes notebook and board bodies, and reports whole scope state with ETags", async () => {
    const notebook = await makeSurface();
    const board = await makeSurface("whiteboard");
    expect(notebook).toMatchObject({ schemaVersion: 1, seq: 1, lowWater: 0, epoch: { generation: 1 }, limits: SURFACE_LIMITS, actions: { edit: true } });
    expect(notebook.scopes).toEqual([
      expect.objectContaining({
        kind: "sheet",
        order: "a0",
        height: 1414.2,
        paper: { kind: "ruled", spacing: 33.33 },
        rev: 1,
        seq: 1,
        itemSeq: 0,
        itemCount: 0,
      }),
    ]);
    expect(board.scopes).toEqual([expect.objectContaining({ id: board.pageId, kind: "board", height: null, paper: null })]);
    expect(ok(await admin.get(pagePath(board.pageId) + "/body"))).toMatchObject({
      pageType: "whiteboard",
      epoch: board.epoch,
      seq: 1,
      surface: { boardScopeId: board.pageId, scopeCount: 1, itemCount: 0 },
      actions: { read: true, edit: true },
    });
    const path = manifestPath(notebook.pageId);
    const first = await admin.get(path);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    const conditional = await admin.request("GET", path, undefined, { "if-none-match": '"different", ' + String(first.headers.etag).slice(2) });
    expect(conditional.statusCode).toBe(304);
    expect(conditional.body).toBe("");
    expect(conditional.headers.etag).toBe(first.headers.etag);

    const other = newSheet();
    applied(await mutate(notebook, [other, newItem(other.scope.id)]));
    const withStroke = await manifest(notebook.pageId);
    expect(withStroke.scopes[1]).toMatchObject({ itemCount: 1, itemSeq: 3 });
    applied(await mutate(withStroke, [{ op: "deleteScope", id: other.scope.id, baseRev: 1, baseItemSeq: 3 }]));
    expect((await manifest(notebook.pageId)).scopes[1]).toMatchObject({ deletedAt: expect.any(String), itemCount: 1, itemSeq: 3 });
    expect((await read(notebook.pageId, other.scope.id)).items).toHaveLength(1);
    expect((await admin.request("GET", path, undefined, { "if-none-match": String(first.headers.etag) })).statusCode).toBe(200);
    const editor = await share(notebook.pageId);
    const edit = await editor.get(path);
    ok(await admin.put(pagePath(notebook.pageId) + "/shares", { userId: await editor.id(), role: "viewer" }));
    expect(ok(await editor.request("GET", path, undefined, { "if-none-match": String(edit.headers.etag) })).actions).toEqual({ edit: false, reason: "role" });
    const unlocked = await admin.get(path);
    ok(await admin.patch(pagePath(notebook.pageId), { locked: true }));
    expect(ok(await admin.request("GET", path, undefined, { "if-none-match": String(unlocked.headers.etag) })).actions).toEqual({
      edit: false,
      reason: "locked",
    });
  });

  it("pages a dense sheet and tracks each sheet with its own cursor", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const second = newSheet();
    const first = newItem(scope);
    applied(await mutate(head, [second, first]));
    // Keep the 1,000-row default page boundary using copies of one validated stroke.
    const ids = [first.item.id, ...copyOnlySurfaceItem(head.pageId, scope, first.item.id, 999)];
    const otherCursor = (await read(head.pageId, second.scope.id)).cursor!;
    const extra = newItem(second.scope.id);
    applied(await mutate(head, [extra]));
    const got: string[] = [];
    let answer = await read(head.pageId, scope, "?limit=300");
    for (const count of [300, 300, 300, 100]) {
      expect(answer.items).toHaveLength(count);
      got.push(...answer.items.map((row) => row.id));
      if (count === 300) {
        expect(answer.cursor).toBeNull();
        answer = await read(head.pageId, scope, "?next=" + answer.next);
      }
    }
    expect(answer.cursor).toBeGreaterThan(otherCursor);
    expect(new Set(got)).toEqual(new Set(ids));
    expect((await read(head.pageId, scope)).next).toBeNull();
    const delta = await read(head.pageId, second.scope.id, "?since=" + otherCursor + "&epoch=" + epochParam(head));
    expect(delta.items.map((row) => row.id)).toEqual([extra.item.id]);
    expect(delta.cursor).toBe(answer.cursor);
    const group = Array.from({ length: 48 }, (_, index) => newSheet(randomUUID(), "b" + String(index).padStart(2, "0")));
    applied(await mutate(head, group));
    expect((await admin.get(manifestPath(head.pageId))).rawPayload.length).toBeLessThan(20_000);
  });

  it("converges when a second editor adds, updates and removes rows during rolling reads", async () => {
    const head = await makeSurface();
    const second = await share(head.pageId);
    let seed = 41;
    const random = (length: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % length;
    };
    const scope = head.scopes[0].id;
    const live = new Map<string, number>();
    const initial = Array.from({ length: 50 }, () => newItem(scope));
    for (const { item } of initial) live.set(item.id, 1);
    applied(await mutate(head, initial));
    for (let run = 0; run < 4; run++) {
      const stage = new Map<string, SurfaceItem>();
      const install = (answer: SurfaceItemsPage) => {
        for (const item of answer.items) stage.set(item.id, item);
        for (const item of answer.deleted) stage.delete(item.id);
      };
      let answer = await read(head.pageId, scope, "?limit=" + (4 + random(11)));
      const write = async () => {
        const [id, rev] = [...live][random(live.size)];
        const erase = random(3) === 0;
        const patch: SurfaceMutation = erase ? { op: "delete", id, baseRev: rev } : { op: "update", id, baseRev: rev, order: "aZ" };
        const added = newItem(scope);
        applied(await mutate(head, [patch, added], second));
        if (erase) live.delete(id);
        else live.set(id, rev + 1);
        live.set(added.item.id, 1);
      };
      for (let page = 0; ; page++) {
        install(answer);
        if (!answer.next) break;
        if (page < 5) await write();
        answer = await read(head.pageId, scope, "?next=" + answer.next);
      }
      await write();
      install(await read(head.pageId, scope, "?since=" + answer.cursor + "&epoch=" + epochParam(head)));
      const final = await read(head.pageId, scope);
      expect([...stage.values()].sort(compareByOrder)).toEqual([...final.items].sort(compareByOrder));
    }
  });

  it("preserves packed ink and unknown fields and calculates transformed bounds", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const transform: [number, number, number, number, number, number] = [0, 1, -2, 0, 1, -2];
    const create = newItem(scope, { payload: { data: stroke, extension: { keep: true, erase: [3] } } });
    applied(await mutate(head, [create]));
    const cursor = (await read(head.pageId, scope)).cursor;
    applied(await mutate(head, [{ op: "update", id: create.item.id, baseRev: 1, order: "Zq", payload: { transform, extension: { erase: null } } }]));
    const actual = await read(head.pageId, scope, "?since=" + cursor + "&epoch=" + epochParam(head));
    const bounds = strokeBounds(strokeBytes);
    if (!bounds.ok) throw new Error(bounds.error.code);
    expect(actual.items).toEqual([
      expect.objectContaining({
        rev: 2,
        order: "Zq",
        payload: { data: stroke, transform, extension: { keep: true } },
        bounds: transformBounds(bounds.bounds, transform),
      }),
    ]);
    applied(await mutate(head, [{ op: "delete", id: create.item.id, baseRev: 2 }]));
    expect(await read(head.pageId, scope, "?since=" + actual.cursor + "&epoch=" + epochParam(head))).toMatchObject({
      items: [],
      deleted: [{ id: create.item.id, rev: 3 }],
    });
  });

  it("bounds read pages by actual JSON bytes and refuses malformed cursor queries", async () => {
    const head = await makeSurface("whiteboard");
    const scope = head.scopes[0].id;
    const text = "😀".repeat(7800);
    for (let i = 0; i < 2; i++) {
      applied(
        await mutate(
          head,
          Array.from({ length: 70 }, () => newItem(scope, { type: "text", payload: { text, x: 0, y: 0, size: 12, color: "red" } })),
        ),
      );
    }
    const route = itemPath(head.pageId, scope);
    const first = await admin.get(route);
    const page = ok<SurfaceItemsPage>(first);
    expect(first.rawPayload.length).toBeLessThanOrEqual(SURFACE_LIMITS.readPageBytes);
    expect(page.cursor).toBeNull();
    expect(page.items.length + (await read(head.pageId, scope, "?next=" + page.next)).items.length).toBe(140);
    for (const query of ["?since=0", "?limit=01", "?limit=0", "?limit=1&limit=1", "?foo=bar", "?epoch=" + epochParam(head), "?next=x&limit=1"]) {
      problem(await admin.get(route + query), 400, "invalid_input");
    }
    expect(problem(await admin.get(route + "?since=999999&epoch=" + epochParam(head)), 410, "resync_required").reason).toBe("cursor_ahead");
    expect(problem(await admin.get(route + "?since=1&epoch=" + "0".repeat(32) + ".1"), 410, "resync_required").reason).toBe("epoch_changed");
  });
});

describe("surface writes", () => {
  it("replays the original receipt with canonical hashes and stops at the first failed operation", async () => {
    const head = await makeSurface();
    const client = await share(head.pageId);
    const scope = head.scopes[0].id;
    const item = newItem(scope);
    const first = operation(head, item);
    // Drop the reply. A later write proves that a retry reconstructs the original revision.
    await admin.post(opsPath(head.pageId), { operations: [first] });
    applied(await mutate(head, [{ op: "update", id: item.item.id, baseRev: 1, order: "b0" }]));
    const before = dbState(head.pageId);
    const raw = JSON.stringify({
      operations: [{ mutations: first.mutations, baseSeq: first.baseSeq, generation: first.generation, incarnation: first.incarnation, opId: first.opId }],
    }).replace('"generation":1', '"generation":1.0');
    const replay = ok<SurfaceOpsResponse>(await admin.post(opsPath(head.pageId), raw, { "content-type": "application/json" }));
    expect(replay.results[0]).toMatchObject({ outcome: "applied", replayed: true, items: [{ id: item.item.id, rev: 1 }] });
    expect(JSON.stringify(replay)).not.toMatch(/"(seq|cursor|head)"/);
    expect((await send(head.pageId, [first], client))[0]).toMatchObject({ error: "operation_id_reused" });
    expect((await send(head.pageId, [{ ...first, mutations: [newItem(scope)] }]))[0]).toMatchObject({ error: "operation_id_reused" });
    const other = operation(head, newItem(scope));
    const fail = operation(head, newItem(scope), { op: "update", id: item.item.id, baseRev: 1, order: "aZ" });
    const results = await send(head.pageId, [fail, other]);
    expect(results).toMatchObject([
      { error: "rev_mismatch", conflicts: [{ mutation: 1, target: "item", baseRev: 1, current: { rev: 2 } }] },
      { outcome: "skipped", status: 424 },
    ]);
    expect(dbState(head.pageId)).toEqual(before);
    for (const flag of [false, true]) problem(await admin.post(opsPath(head.pageId), { operations: [other], continueOnFailure: flag }), 400, "invalid_input");
    applied((await send(head.pageId, [other]))[0]);
  });

  it("applies a partial erase as one operation and never reuses a tombstone", async () => {
    const head = await makeSurface();
    const editor = await share(head.pageId);
    const scope = head.scopes[0].id;
    for (const race of ["whole-first", "split-first", "second-split", "move-first"]) {
      const original = newItem(scope);
      applied(await mutate(head, [original]));
      const id = original.item.id;
      const left = newItem(scope);
      const right = newItem(scope);
      const erase = { op: "delete", id, baseRev: 1 } as const;
      const split = [left, erase, right];
      if (race === "whole-first") applied(await mutate(head, [erase], editor));
      if (race === "move-first") applied(await mutate(head, [{ op: "update", id, baseRev: 1, order: "aZ" }], editor));
      if (race === "whole-first" || race === "move-first") {
        const before = dbState(head.pageId);
        expect(await mutate(head, split)).toMatchObject({ error: race === "whole-first" ? "item_deleted" : "rev_mismatch", conflicts: [{ mutation: 1 }] });
        expect(dbState(head.pageId)).toEqual(before);
      } else {
        applied(await mutate(head, split));
        const before = dbState(head.pageId);
        expect(await mutate(head, race === "split-first" ? [erase] : [erase, newItem(scope), newItem(scope)], editor)).toMatchObject({ error: "item_deleted" });
        expect(dbState(head.pageId)).toEqual(before);
      }
      expect(await mutate(head, [original])).toMatchObject({ error: "item_exists" });
      if (race !== "move-first") expect(await mutate(head, [{ op: "update", id, baseRev: 2, order: "a2" }])).toMatchObject({ error: "item_deleted" });
      applied(await mutate(head, [newItem(scope)]));
    }
  });

  it("rolls back a dense lasso after a second user erases one stroke, without hiding independent gestures", async () => {
    const head = await makeSurface();
    const editor = await share(head.pageId);
    const scope = head.scopes[0].id;
    const items = Array.from({ length: 400 }, () => newItem(scope));
    applied(await mutate(head, items));
    const localCursor = await read(head.pageId, scope);
    applied(await mutate(head, [{ op: "delete", id: items[178].item.id, baseRev: 1 }, newItem(scope)], editor));
    const lasso = items.slice(0, 300).map(({ item }) => ({ op: "update" as const, id: item.id, baseRev: 1, payload: { transform: [1, 0, 0, 1, 7, 4] } }));
    const failed = operation(head, ...lasso);
    const later = operation(head, newItem(scope));
    const before = dbState(head.pageId);
    expect(await send(head.pageId, [failed, later])).toMatchObject([{ error: "item_deleted", conflicts: [{ mutation: 178 }] }, { outcome: "skipped" }]);
    expect(dbState(head.pageId)).toEqual(before);
    applied((await send(head.pageId, [later]))[0]);
    const changes = await read(head.pageId, scope, "?since=" + localCursor.cursor + "&epoch=" + epochParam(head));
    expect(changes.items).toHaveLength(2);
    expect(changes.deleted).toEqual([{ id: items[178].item.id, rev: 2 }]);
  });

  it("checks input before applying and identifies invalid stroke bytes and their offset", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const good = newItem(scope);
    const before = dbState(head.pageId);
    const route = opsPath(head.pageId);
    for (const [payload, field] of [
      [{ data: "AAA" }, "data"],
      [{ data: "AB==" }, "data"],
      [{ data: "_w==" }, "data"],
      [{ data: "AA== " }, "data"],
      [{ data: stroke, transform: [0, 0, 0, 0, 0, 0] }, "transform"],
    ] as const) {
      expect(await mutate(head, [good, newItem(scope, { payload: { ...payload } })])).toMatchObject({
        error: "invalid_input",
        path: "mutations.1.item.payload." + field,
      });
    }
    const badStroke = newItem(scope, { payload: { data: "AAAA" } });
    const error = strokeBounds(Uint8Array.of(0, 0, 0));
    if (error.ok) throw new Error("Fixture should be invalid.");
    expect(await mutate(head, [good, badStroke])).toMatchObject({ error: "invalid_stroke", path: "mutations.1.item.payload.data", strokeError: error.error });
    const tooBig = newItem(scope, { payload: { data: Buffer.alloc(384001).toString("base64") } });
    expect(await mutate(head, [tooBig])).toMatchObject({ error: "too_large", status: 413, path: "mutations.0.item.payload.data" });
    expect(await mutate(head, [good, good])).toMatchObject({ error: "invalid_input", path: "mutations.1.item.id" });
    const longField = "😀".repeat(9000);
    const bounded = await admin.post(route, { operations: [{ ...operation(head, good), [longField]: "private value" }] });
    expect(ok(bounded).results[0]).toMatchObject({ error: "invalid_input" });
    expect(bounded.rawPayload.length).toBeLessThan(1500);
    expect(bounded.body).not.toContain("private value");
    expect(await mutate(head, [newItem(scope, { id: good.item.id.toUpperCase() })])).toMatchObject({ error: "invalid_input", path: "mutations.0.item.id" });
    expect(await mutate(head, [newItem(scope, { order: "a/0" })])).toMatchObject({ error: "invalid_input", path: "mutations.0.item.order" });
    expect(await mutate(head, [newItem(scope, { type: "future" })])).toMatchObject({ error: "unsupported_item_type" });
    for (const mutation of [
      { op: "delete", id: good.item.id },
      { op: "update", id: good.item.id, order: "a1" },
    ]) {
      const out = ok(await admin.post(route, { operations: [{ ...operation(head, good), mutations: [mutation] }] }));
      expect(out.results[0]).toMatchObject({ error: "invalid_input", path: "mutations.0.baseRev" });
    }
    const poison = JSON.parse('{"op":"update","id":"' + good.item.id + '","baseRev":1,"payload":{"nested":{"__proto__":{}}}}');
    problem(await admin.post(route, { operations: [operation(head, poison)] }), 400, "invalid_input");
    const ignored: SurfaceMutation[] = [
      { op: "update", id: good.item.id, baseRev: 1, payload: { nested: [[[[[[[[0]]]]]]]] } },
      newItem(scope, { type: "text", payload: { x: 0, y: 0, size: 1, color: "#ABCDEF", text: "bad" } }),
    ];
    for (const invalid of ignored) expect(await mutate(head, [invalid])).toMatchObject({ error: "invalid_input" });
    const nonFinite = JSON.stringify({
      operations: [operation(head, newItem(scope, { type: "text", payload: { x: 0, y: 0, size: 1, color: "blue", text: "" } }))],
    }).replace('"x":0', '"x":1e999');
    expect(ok(await admin.post(route, nonFinite, { "content-type": "application/json" })).results[0]).toMatchObject({ error: "invalid_input" });
    problem(await admin.post(route, "{", { "content-type": "application/json" }), 400, "invalid_input");
    problem(await admin.post(route, " ".repeat(SURFACE_LIMITS.requestBytes + 1), { "content-type": "application/json" }), 413, "payload_too_large");
    problem(await admin.post(route, { operations: Array.from({ length: 201 }, () => operation(head, good)) }), 400, "invalid_input");
    const many = (n: number) => Array(n).fill(good) as SurfaceMutation[];
    problem(
      await admin.post(route, { operations: [operation(head, ...many(2000)), operation(head, ...many(2000)), operation(head, ...many(1001))] }),
      400,
      "invalid_input",
    );
    expect(await mutate(head, many(2001))).toMatchObject({ error: "too_large", path: "mutations" });
    expect(await mutate(head, [{ op: "duplicateScope", id: randomUUID(), sourceId: scope, order: "a1" }])).toMatchObject({
      error: "invalid_input",
      path: "mutations.0.op",
    });
    problem(await admin.post("/api/import/surface", {}), 400, "invalid_input");
    expect(dbState(head.pageId)).toEqual(before);
  });

  it("checks sheet revisions, final live counts, and the post-restore item fence", async () => {
    const head = await makeSurface();
    const editor = await share(head.pageId);
    const first = head.scopes[0].id;
    const add = newSheet();
    const other = add.scope.id;
    const item = newItem(other);
    expect((await send(head.pageId, [{ ...operation(head, add), baseSeq: head.seq + 1 }]))[0]).toMatchObject({
      outcome: "rejected",
      status: 409,
      error: "base_ahead",
    });
    applied(await mutate(head, [add, item]));
    applied(await mutate(head, [{ op: "updateScope", id: first, baseRev: 1, order: "aY" }]));
    applied(await mutate(head, [{ op: "updateScope", id: other, baseRev: 1, order: "aX" }], editor));
    expect(await mutate(head, [{ op: "updateScope", id: first, baseRev: 1, order: "aZ" }], editor)).toMatchObject({ error: "rev_mismatch" });
    const old = await manifest(head.pageId);
    const oldScope = old.scopes.find((scope) => scope.id === other)!;
    const oldUnsent = operation(old, { op: "update", id: item.item.id, baseRev: 1, order: "a4" });
    const added = operation(old, newItem(other));
    applied((await send(head.pageId, [added], editor))[0]);
    expect(await mutate(old, [{ op: "deleteScope", id: other, baseRev: oldScope.rev, baseItemSeq: oldScope.itemSeq }])).toMatchObject({
      error: "scope_changed",
    });
    const current = await manifest(head.pageId);
    const scope = current.scopes.find((scope) => scope.id === other)!;
    applied(await mutate(current, [{ op: "deleteScope", id: other, baseRev: scope.rev, baseItemSeq: scope.itemSeq }]));
    expect(await mutate(current, [newItem(other)])).toMatchObject({ error: "scope_deleted" });
    expect(await mutate(current, [{ op: "deleteScope", id: first, baseRev: 2, baseItemSeq: 0 }])).toMatchObject({ error: "invalid_input" });
    expect(await mutate(current, [{ op: "restoreScope", id: first, baseRev: 2 }])).toMatchObject({ error: "scope_not_deleted" });
    applied(await mutate(current, [{ op: "restoreScope", id: other, baseRev: scope.rev + 1 }]));
    expect((await read(head.pageId, other)).items).toContainEqual(expect.objectContaining({ id: item.item.id, rev: 1 }));
    expect((await send(head.pageId, [oldUnsent]))[0]).toMatchObject({ error: "scope_changed" });
    expect((await send(head.pageId, [added], editor))[0]).toMatchObject({ replayed: true });
    const board = await makeSurface("whiteboard");
    expect(await mutate(board, [newSheet()])).toMatchObject({ error: "invalid_input", path: "mutations.0.op" });
  });
});

describe("surface access and recovery", () => {
  it("enforces page roles, token scope, locks, row access and the creation switches", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const pending = operation(head, newItem(scope));
    const page = pagePath(head.pageId);
    const route = opsPath(head.pageId);
    const none = new Client(app);
    problem(await none.get(manifestPath(head.pageId)), 401, "unauthorized");
    const client = await share(head.pageId, "viewer");
    const actor = await client.id();
    for (const role of ["viewer", "commenter"]) {
      ok(await admin.put(page + "/shares", { userId: actor, role }));
      expect((await manifest(head.pageId, client)).actions).toEqual({ edit: false, reason: "role" });
      expect((await read(head.pageId, scope, "", client)).items).toEqual([]);
      problem(await client.post(route, { operations: [pending] }), 403, "forbidden");
    }
    const reader = ok(await admin.post("/api/tokens", { name: "Reader", workspaceIds: [workspace], readOnly: true, expiresInDays: null })).token;
    const readToken = { authorization: "Bearer " + reader };
    expect(ok(await none.request("GET", manifestPath(head.pageId), undefined, readToken)).actions).toEqual({ edit: false, reason: "read_only_token" });
    problem(await none.post(route, { operations: [pending] }, readToken), 403, "token_read_only");
    const otherSpace = ok(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
    const restricted = ok(await admin.post("/api/tokens", { name: "Limited", workspaceIds: [otherSpace], readOnly: false, expiresInDays: null })).token;
    problem(await none.request("GET", itemPath(head.pageId, scope), undefined, { authorization: "Bearer " + restricted }), 404, "not_found");

    ok(await admin.put(page + "/shares", { userId: actor, role: "editor" }));
    applied((await send(head.pageId, [pending], client))[0]);
    ok(await admin.patch(page, { locked: true }));
    const locked = dbState(head.pageId);
    expect((await manifest(head.pageId, client)).actions).toEqual({ edit: false, reason: "locked" });
    problem(await client.post(route, { operations: [pending] }), 423, "locked");
    expect(dbState(head.pageId)).toEqual(locked);
    ok(await admin.patch(page, { locked: false }));
    expect((await send(head.pageId, [pending], client))[0]).toMatchObject({ replayed: true });
    ok(await admin.put(page + "/shares", { userId: actor, role: "viewer" }));
    problem(await client.post(route, { operations: [pending] }), 403, "forbidden");
    ok(await admin.delete(page + "/shares/" + actor));
    for (const path of [page + "/body", manifestPath(head.pageId), itemPath(head.pageId, scope)]) problem(await client.get(path), 404, "not_found");
    problem(await client.post(route, { operations: [pending] }), 404, "not_found");

    const database = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" })).database;
    ok(await admin.patch(pagePath(database.id), { locked: true }));
    const row = ok(await admin.post("/api/databases/" + database.id + "/rows", { pageType: "notebook" })).row;
    const other = ok(await admin.post("/api/databases/" + database.id + "/rows", { pageType: "whiteboard" })).row;
    const link = ok(await admin.post(pagePath(row.id) + "/guests", { email: "guest@example.test", role: "editor" }));
    const guest = new Client(app);
    ok(
      await guest.post("/api/invitations/" + link.url.split("/invite/")[1] + "/accept", {
        name: "Guest",
        email: "guest@example.test",
        password: "guest-password",
      }),
    );
    problem(await guest.get("/api/databases/" + database.id), 404, "not_found");
    const shared = await manifest(row.id, guest);
    applied(await mutate(shared, [newItem(shared.scopes[0].id)], guest));
    problem(await guest.get(itemPath(other.id, other.id)), 404, "not_found");
    problem(await guest.get(itemPath(row.id, other.id)), 404, "not_found");
    ok(await admin.patch(pagePath(row.id), { locked: true }));
    problem(await guest.post(opsPath(row.id), { operations: [operation(shared, newItem(shared.scopes[0].id))] }), 423, "locked");
    ok(await admin.put("/api/admin/settings", { allowGuests: false, pageTypes: { notebook: false } }));
    problem(await guest.get(manifestPath(row.id)), 401, "unauthorized");
    problem(await admin.post("/api/pages", { workspaceId: workspace, pageType: "notebook" }), 409, "page_type_disabled");
    applied(await mutate(head, [newItem(scope)]));
  });

  it("never resolves an item or scope through another page", async () => {
    const a = await makeSurface();
    const b = await makeSurface();
    const item = newItem(a.scopes[0].id);
    applied(await mutate(a, [item]));
    expect(await mutate(b, [item])).toMatchObject({ error: "not_found" });
    expect(await mutate(b, [{ op: "update", id: item.item.id, baseRev: 1, order: "a1" }])).toMatchObject({ error: "not_found" });
    problem(await admin.get(itemPath(b.pageId, a.scopes[0].id)), 404, "not_found");
    const foreign = dbState(a.pageId).scopes[0] as { pk: number };
    expect(() =>
      app.db.$client
        .prepare("INSERT INTO surface_items (head, scope, id, type, order_key, rev, seq, created_at, updated_at) VALUES (?, ?, ?, 'stroke', 'a0', 1, 2, 1, 1)")
        .run(dbState(b.pageId).head.pk, foreign.pk, idBytes(randomUUID())),
    ).toThrow(/FOREIGN KEY/);
  });

  it("fences queued operations and continuations after trash, restore and permanent deletion", async () => {
    const parentId = await admin.createPage(workspace, "Parent");
    const head = await makeSurface("notebook", { parentId, linkInParent: false });
    const scope = head.scopes[0].id;
    const create = operation(head, newItem(scope), newItem(scope));
    applied((await send(head.pageId, [create]))[0]);
    const staged = await read(head.pageId, scope, "?limit=1");
    const next = itemPath(head.pageId, scope) + "?next=" + staged.next;
    const pending = operation(head, newItem(scope));
    const template = await admin.createPage(workspace, "Template");
    ok(await admin.patch(pagePath(template), { template: true }));
    problem(await admin.post(pagePath(head.pageId) + "/apply-template", { templateId: template }), 409, "unsupported_page_type");
    ok(await admin.delete(pagePath(parentId)));
    for (const path of [pagePath(head.pageId) + "/body", manifestPath(head.pageId), next]) problem(await admin.get(path), 404, "not_found");
    problem(await admin.post(opsPath(head.pageId), { operations: [pending] }), 404, "not_found");
    ok(await admin.post(pagePath(parentId) + "/restore"));
    const restored = await manifest(head.pageId);
    expect(restored.epoch.generation).toBe(head.epoch.generation + 2);
    expect(problem(await admin.get(next), 410, "resync_required").reason).toBe("epoch_changed");
    expect(await send(head.pageId, [create, pending])).toMatchObject([{ error: "stale_epoch" }, { outcome: "skipped" }]);
    expect((await send(head.pageId, [pending]))[0]).toMatchObject({ error: "stale_epoch" });
    expect(dbState(head.pageId).receipts).toHaveLength(0);
    expect((await read(head.pageId, scope)).items.map(({ id }) => id)).toEqual(create.mutations.map((m) => (m as ReturnType<typeof newItem>).item.id));
    const pk = dbState(head.pageId).head.pk;
    applied(await mutate(restored, [newItem(scope)]));
    ok(await admin.delete(pagePath(head.pageId)));
    ok(await admin.delete(pagePath(head.pageId) + "/permanent"));
    problem(await admin.get(manifestPath(head.pageId)), 404, "not_found");
    for (const table of ["surface_scopes", "surface_items", "surface_receipts", "surface_retired_items", "surface_retired_scopes"]) {
      expect(
        app.db.$client
          .prepare("SELECT count(*) FROM " + table + " WHERE head = ?")
          .pluck()
          .get(pk),
      ).toBe(0);
    }
    expect(app.db.$client.pragma("foreign_key_check")).toEqual([]);
    problem(
      await admin.post(
        "/api/pages",
        {
          workspaceId: workspace,
          pageType: "notebook",
          id: head.pageId,
          initialSheetId: scope,
        },
        {
          "idempotency-key": randomUUID(),
          "x-nibloft-sync-incarnation": head.epoch.incarnation,
        },
      ),
      409,
      "page_id_unavailable",
    );
  });

  it("retires IDs, advances low water, and invalidates full and delta continuations past a purge", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const zero = await read(head.pageId, scope);
    const original = newItem(scope);
    const second = newItem(scope);
    const last = newItem(scope);
    const add = operation(head, original, second, last);
    applied((await send(head.pageId, [add]))[0]);
    const full = await read(head.pageId, scope, "?limit=1");
    expect(full.items[0].id).toBe(original.item.id);
    applied(await mutate(head, [{ op: "delete", id: original.item.id, baseRev: 1 }]));
    const retained = newSheet();
    const retainedItem = newItem(retained.scope.id);
    applied(await mutate(head, [retained, retainedItem]));
    const beforeDelete = await manifest(head.pageId);
    const sheet = beforeDelete.scopes.find(({ id }) => id === retained.scope.id)!;
    applied(await mutate(beforeDelete, [{ op: "deleteScope", id: sheet.id, baseRev: sheet.rev, baseItemSeq: sheet.itemSeq }]));
    const move = operation(head, { op: "update", id: second.item.id, baseRev: 1, order: "aZ" });
    applied((await send(head.pageId, [move]))[0]);
    const delta = await read(head.pageId, scope, "?since=" + zero.cursor + "&epoch=" + epochParam(head) + "&limit=2");
    expect(delta.deleted).toEqual([{ id: original.item.id, rev: 2 }]);
    expect(delta.next).toBeTruthy();
    const prior = await manifest(head.pageId);
    purgeSurfaces(app.db, Date.now() + RETENTION_MS + 86_400_000);
    const fresh = await manifest(head.pageId);
    expect(fresh.lowWater).toBe(prior.seq);
    expect(fresh.seq).toBe(prior.seq + 1);
    expect(fresh.scopes).toEqual([expect.objectContaining({ id: scope, itemCount: 2, itemSeq: prior.scopes[0].itemSeq })]);
    for (const page of [full, delta])
      expect(problem(await admin.get(itemPath(head.pageId, scope) + "?next=" + page.next), 410, "resync_required").reason).toBe("cursor_expired");
    expect(problem(await admin.get(itemPath(head.pageId, scope) + "?since=1&epoch=" + epochParam(head)), 410, "resync_required").reason).toBe("cursor_expired");
    expect((await send(head.pageId, [add]))[0]).toMatchObject({ error: "rebase_required", lowWater: fresh.lowWater });
    expect(await mutate(head, [original])).toMatchObject({ error: "rebase_required" });
    expect(await mutate(fresh, [original])).toMatchObject({ error: "item_exists", conflicts: [{ current: { id: original.item.id, retired: true } }] });
    expect(await mutate(fresh, [newItem(scope, { id: retainedItem.item.id })])).toMatchObject({ error: "item_exists" });
    expect(await mutate(fresh, [retained])).toMatchObject({ error: "scope_exists" });
    expect(dbState(head.pageId).head).toMatchObject({ live_scopes: 1, retained_scopes: 1, issued_scopes: 2, live_items: 2, issued_items: 4, receipt_count: 0 });
  });

  it("finds expired rows through the age indexes and walks a page's items only when its ink expired", async () => {
    const busy = await makeSurface();
    const idle = await makeSurface();
    applied(
      await mutate(
        busy,
        Array.from({ length: 50 }, () => newItem(busy.scopes[0].id)),
      ),
    );
    applied(await mutate(idle, [newItem(idle.scopes[0].id)]));
    const sqlite = app.db.$client;
    const statements: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, "prepare").mockImplementation((source: string) => (statements.push(source), prepare(source)));
    // Only receipts have expired: no statement reads surface_items except through the tombstone index.
    purgeSurfaces(app.db, Date.now() + RETENTION_MS + 1000);
    vi.restoreAllMocks();
    expect(dbState(busy.pageId).receipts).toEqual([]);
    expect(dbState(busy.pageId).head).toMatchObject({ live_items: 50, low_water: (await manifest(busy.pageId)).seq - 1 });
    const plans = statements
      .filter((source) => /^\s*(SELECT|INSERT|DELETE|UPDATE|select|insert|delete|update)/.test(source))
      .flatMap((source) => {
        const params = Object.fromEntries(["pk", "cutoff"].map((name) => [name, 1]));
        const positional = (source.match(/\?/g) ?? []).map(() => 1);
        return (sqlite.prepare("EXPLAIN QUERY PLAN " + source).all(...(/@pk/.test(source) ? [params] : positional)) as { detail: string }[]).map(
          ({ detail }) => detail,
        );
      });
    expect(plans.filter((detail) => detail.includes("surface_items"))).toEqual(["SEARCH surface_items USING INDEX surface_items_tombstones (deleted_at<?)"]);
  });

  it("shares the authenticated rate budget across read routes", async () => {
    const head = await makeSurface("whiteboard");
    const routes = [manifestPath(head.pageId), itemPath(head.pageId, head.pageId), pagePath(head.pageId) + "/body"];
    const user = await admin.id();
    // makeSurface used one read. Seed the remaining budget up to one request per route.
    const unusedReply = {} as FastifyReply;
    for (let used = 1; used < 600 - routes.length; used++) surfaceReadLimit(app.db, user, unusedReply);
    for (const route of routes) ok(await admin.get(route));
    for (const route of routes) {
      const hit = await admin.get(route);
      expect(hit.headers["retry-after"]).toMatch(/^[1-9][0-9]*$/);
      problem(hit, 429, "too_many_requests");
    }
  });

  it("shares the public rate budget across read routes", async () => {
    const head = await makeSurface("whiteboard");
    const { link } = ok(await admin.put(pagePath(head.pageId) + "/public-link", {}));
    const anon = new Client(app);
    const pub = "/api/public/" + link.url.split("/p/")[1] + "/pages/" + head.pageId + "/surface";
    const accept = await anon.request("GET", pub + "/scopes/" + head.pageId + "/items", undefined, {
      accept: "application/vnd.nibloft.surface+octet-stream",
    });
    ok(accept);
    expect(accept.headers["content-type"]).toMatch(/^application\/json/);
    for (let i = 1; i < 120; i++) ok(await anon.get(pub));
    const limited = await anon.get(pub + "/scopes/" + head.pageId + "/items");
    problem(limited, 429, "too_many_requests");
    expect(limited.headers["retry-after"]).toMatch(/^[1-9][0-9]*$/);
  });

  it("authenticates and binds continuation tokens and expires them with the original pin", async () => {
    const head = await makeSurface();
    const reader = await share(head.pageId, "viewer");
    const other = newSheet();
    const scope = head.scopes[0].id;
    applied(await mutate(head, [other, newItem(scope), newItem(scope), newItem(scope)]));
    const time = Date.now();
    const first = await read(head.pageId, scope, "?limit=1");
    const valid = first.next!;
    const tampered = (valid[0] === "a" ? "b" : "a") + valid.slice(1);
    const path = itemPath(head.pageId, scope) + "?next=";
    problem(await admin.get(path + tampered), 400, "invalid_input");
    problem(await reader.get(path + valid), 400, "invalid_input");
    problem(await admin.get(itemPath(head.pageId, other.scope.id) + "?next=" + valid), 400, "invalid_input");
    const another = await makeSurface();
    problem(await admin.get(itemPath(another.pageId, another.scopes[0].id) + "?next=" + valid), 400, "invalid_input");
    vi.spyOn(Date, "now").mockReturnValue(time + 14 * 60_000);
    const continued = await read(head.pageId, scope, "?next=" + valid);
    expect(continued.next).toBeTruthy();
    vi.spyOn(Date, "now").mockReturnValue(time + 16 * 60_000);
    expect(problem(await admin.get(path + continued.next), 410, "resync_required").reason).toBe("continuation_expired");
  });

  it("creates independent page and row drafts, replays a lost create, and reserves permanently deleted IDs", async () => {
    const headers = { "idempotency-key": randomUUID(), "x-nibloft-sync-incarnation": await incarnation() };
    const draft = { id: randomUUID(), initialSheetId: randomUUID(), pageType: "notebook", workspaceId: workspace, title: "Offline lecture" };
    await admin.post("/api/pages", draft, headers);
    expect(ok(await admin.post("/api/pages", draft, headers)).page.id).toBe(draft.id);
    let head = await manifest(draft.id);
    expect(head.scopes[0]).toMatchObject({ id: draft.initialSheetId, rev: 1, seq: 1, itemCount: 0 });
    const second = newSheet();
    applied(await mutate(head, [second, ...Array.from({ length: 400 }, () => newItem(second.scope.id))]));
    const titles = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Drafts" })).database;
    const rowDraft = { id: randomUUID(), pageType: "whiteboard", title: "Sketch", values: {}, after: null };
    const rowHeaders = { ...headers, "idempotency-key": randomUUID() };
    const rows = "/api/databases/" + titles.id + "/rows";
    expect(ok(await admin.post(rows, rowDraft, rowHeaders)).row.id).toBe(rowDraft.id);
    expect(ok(await admin.post(rows, rowDraft, rowHeaders)).row.id).toBe(rowDraft.id);
    head = await manifest(rowDraft.id);
    applied(await mutate(head, [newItem(rowDraft.id)]));
    ok(await admin.delete(pagePath(rowDraft.id)));
    ok(await admin.delete(pagePath(titles.id)));
    problem(await admin.post(pagePath(rowDraft.id) + "/restore"), 409, "row_database_unavailable");
    ok(await admin.post(pagePath(titles.id) + "/restore"));
    ok(await admin.post(pagePath(rowDraft.id) + "/restore"));
    problem(await admin.post("/api/pages", { ...draft, title: "Changed" }, headers), 409, "idempotency_key_reused");
    problem(await admin.post("/api/pages", draft, { ...headers, "idempotency-key": randomUUID() }), 409, "page_id_unavailable");
    ok(await admin.delete(pagePath(draft.id)));
    problem(await admin.post("/api/pages", draft, headers), 404, "not_found");
    ok(await admin.delete(pagePath(draft.id) + "/permanent"));
    problem(await admin.post("/api/pages", draft, headers), 404, "not_found");
    problem(await admin.post("/api/pages", draft, { ...headers, "idempotency-key": randomUUID() }), 409, "page_id_unavailable");
    const uncreated = { ...draft, id: randomUUID() };
    const stale = "0".repeat(32);
    expect(problem(await admin.post("/api/pages", uncreated, { ...headers, "x-nibloft-sync-incarnation": stale }), 409, "stale_epoch").incarnation).toBe(
      headers["x-nibloft-sync-incarnation"],
    );
    const good = { ...headers, "idempotency-key": randomUUID() };
    problem(await admin.post("/api/pages", uncreated, {}), 400, "invalid_input");
    problem(await admin.post("/api/pages", { ...uncreated, linkInParent: true }, good), 400, "invalid_input");
    problem(await admin.post("/api/pages", { ...uncreated, workspaceId: randomUUID() }, good), 404, "not_found");
    ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: false } }));
    problem(await admin.post("/api/pages", uncreated, good), 409, "page_type_disabled");
    ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: true } }));
    expect(ok(await admin.post("/api/pages", uncreated, good)).page.id).toBe(uncreated.id);
  });
});

describe("surface limits and projections", () => {
  it("applies real item, sheet, and decoded-byte limits to the final savepoint state", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const sheets = Array.from({ length: 499 }, (_, index) => newSheet(randomUUID(), "b" + String(index).padStart(3, "0")));
    applied(await mutate(head, sheets));
    let before = dbState(head.pageId);
    expect(await mutate(head, [newSheet()])).toMatchObject({ error: "limit_exceeded", limit: "notebookSheets", conflicts: [] });
    expect(dbState(head.pageId)).toEqual(before);
    const firstStroke = newItem(scope);
    applied(await mutate(head, [firstStroke]));
    // Fill to one below the limit, then cross the boundary through the write API.
    copyOnlySurfaceItem(head.pageId, scope, firstStroke.item.id, 9_998);
    applied(await mutate(head, [newItem(scope)]));
    before = dbState(head.pageId);
    expect(await mutate(head, [newItem(scope)])).toMatchObject({ error: "limit_exceeded", limit: "sheetItems" });
    expect(dbState(head.pageId)).toEqual(before);
    const first = (await read(head.pageId, scope, "?limit=1")).items[0];
    applied(await mutate(head, [newItem(scope), { op: "delete", id: first.id, baseRev: first.rev }]));
    const other = sheets[0].scope.id;
    const payload = { text: "😀".repeat(7800), x: 0, y: 0, size: 12, color: "red" };
    const texts = (n: number) => Array.from({ length: n }, () => newItem(other, { type: "text", payload }));
    const [text] = texts(1);
    applied(await mutate(head, [text]));
    copyOnlySurfaceItem(head.pageId, other, text.item.id, 258);
    applied(await mutate(head, texts(1)));
    const prior = await manifest(head.pageId);
    expect(await mutate(head, texts(10))).toMatchObject({ error: "limit_exceeded", limit: "sheetBytes" });
    const after = await manifest(head.pageId);
    expect(after).toEqual(prior);
  }, 20_000);

  it("keeps live receipts replayable under quota pressure and checks the retained and issued limits", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const item = newItem(scope);
    const initial = operation(head, item);
    applied((await send(head.pageId, [initial]))[0]);
    const pk = dbState(head.pageId).head.pk;
    const sqlite = app.db.$client;
    const set = sqlite.prepare(
      "UPDATE surface_heads SET issued_items = ?, issued_scopes = ?, retained_scopes = ?, retained_bytes = ?, receipt_count = ? WHERE pk = ?",
    );
    // Seed counter boundaries without inserting a million unrelated records. A real receipt anchors retryAt.
    const counters = (items: number, scopes: number, retained: number, bytes: number, receipts: number) =>
      set.run(items, scopes, retained, bytes, receipts, pk);
    counters(1, 1, 1, 0, SURFACE_LIMITS.receiptsPerPage);
    expect((await send(head.pageId, [initial]))[0]).toMatchObject({ replayed: true });
    expect(await mutate(head, [newItem(scope)])).toMatchObject({ error: "limit_exceeded", limit: "receiptsPerPage", retryAt: expect.any(String) });
    counters(SURFACE_LIMITS.issuedItemIds, 1, 1, 0, 1);
    expect(await mutate(head, [newItem(scope)])).toMatchObject({ error: "limit_exceeded", limit: "issuedItemIds" });
    counters(1, SURFACE_LIMITS.issuedScopeIds, 1, 0, 1);
    expect(await mutate(head, [newSheet()])).toMatchObject({ error: "limit_exceeded", limit: "issuedScopeIds" });
    counters(1, 1000, SURFACE_LIMITS.retainedSheets, 0, 1);
    expect(await mutate(head, [newSheet()])).toMatchObject({ error: "limit_exceeded", limit: "retainedSheets" });
    counters(1, 1, 1, SURFACE_LIMITS.pageBytes, 1);
    expect(await mutate(head, [newItem(scope)])).toMatchObject({ error: "limit_exceeded", limit: "pageBytes" });
    expect((await manifest(head.pageId)).seq).toBe(2);

    const actor = await admin.id();
    sqlite
      .prepare(
        `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 20000)
      INSERT INTO surface_create_keys (actor, op_id, hash, page_id)
      SELECT ?, cast(printf('%016d', i) as blob), zeroblob(16), 'reserved-' || i FROM n
    `,
      )
      .run(actor);
    expect(
      problem(
        await admin.post(
          "/api/pages",
          { workspaceId: workspace, pageType: "whiteboard", id: randomUUID() },
          {
            "idempotency-key": randomUUID(),
            "x-nibloft-sync-incarnation": head.epoch.incarnation,
          },
        ),
        409,
        "limit_exceeded",
      ).limit,
    ).toBe("offlinePageCreates");
  });

  it("finds a sheet's live text with one index seek when sheets move and when the projection is built", async () => {
    const head = await makeSurface();
    const second = newSheet();
    const label = newItem(head.scopes[0].id, { type: "text", payload: { x: 0, y: 0, text: "Week 1", size: 20, color: "default" } });
    applied(await mutate(head, [second, label, ...Array.from({ length: 30 }, () => newItem(second.scope.id))]));
    projectSurfaceText(app.db);
    const current = await manifest(head.pageId);
    const sqlite = app.db.$client;
    const statements: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, "prepare").mockImplementation((source: string) => (statements.push(source), prepare(source)));
    // Moving the ink-only sheet looks for its text and leaves the projection alone; moving the labelled one does not.
    for (const [index, sheet] of [...current.scopes].reverse().entries()) {
      applied(await mutate(current, [{ op: "updateScope", id: sheet.id, baseRev: sheet.rev, order: "Z" + index }]));
      expect(dbState(head.pageId).head).toMatchObject({ text_dirty: index });
    }
    projectSurfaceText(app.db, 0, Date.now() + 60_000);
    vi.restoreAllMocks();
    expect(dbState(head.pageId).head).toMatchObject({ text_dirty: 0 });
    const textQueries = [...new Set(statements.filter((source) => /type IN \('text', 'sticky'\)/.test(source)))];
    expect(textQueries).toHaveLength(2);
    for (const source of textQueries) {
      const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + source).all(...(source.match(/\?/g) ?? []).map(() => 1)) as { detail: string }[];
      expect(plan.map(({ detail }) => detail)).toContain("SEARCH surface_items USING INDEX surface_items_live_text (head=? AND scope=?)");
    }
  });

  it("indexes only live typed text in drawing order and updates at most once a minute", async () => {
    const head = await makeSurface();
    const scope = head.scopes[0].id;
    const added = newSheet();
    const sheet = added.scope.id;
    const label = (id: string, text: string, order: string) => newItem(id, { type: "text", order, payload: { text, x: 0, y: 0, size: 12, color: "blue" } });
    const first = label(scope, "Zymurgy", "a0");
    const second = label(scope, "Quinquennial", "a1");
    const sticky = newItem(sheet, { type: "sticky", payload: { text: "Extraterrestrial", rect: [1, 2, 60, 30], color: "yellow" } });
    applied(await mutate(head, [newItem(scope)]));
    expect(dbState(head.pageId).head).toMatchObject({ text_dirty: 0 });
    applied(await mutate(head, [added, first, second, sticky]));
    const inspect = () => app.db.$client.prepare("SELECT content_text FROM pages WHERE id = ?").pluck().get(head.pageId);
    const search = (term: string) => admin.get("/api/search?q=" + term).then((response) => ok(response).results);
    const time = Date.now();
    projectSurfaceText(app.db, 0, time);
    expect(inspect()).toBe("Zymurgy\nQuinquennial\nExtraterrestrial");
    expect(await search("extraterrestrial")).toContainEqual(expect.objectContaining({ id: head.pageId }));
    const current = await manifest(head.pageId);
    const other = current.scopes.find(({ id }) => id === sheet)!;
    applied(
      await mutate(current, [
        { op: "deleteScope", id: sheet, baseRev: 1, baseItemSeq: other.itemSeq },
        { op: "update", id: second.item.id, baseRev: 1, order: "Zq" },
      ]),
    );
    projectSurfaceText(app.db, 0, time + 5000);
    expect(inspect()).toBe("Zymurgy\nQuinquennial\nExtraterrestrial");
    projectSurfaceText(app.db, 0, time + 60_000);
    expect(inspect()).toBe("Quinquennial\nZymurgy");
    expect(await search("extraterrestrial")).toEqual([]);
    applied(await mutate(current, [{ op: "restoreScope", id: sheet, baseRev: 2 }]));
    applied(await mutate(current, [{ op: "updateScope", id: sheet, baseRev: 3, order: "Zz" }]));
    projectSurfaceText(app.db, 0, time + 120_000);
    expect(inspect()).toBe("Extraterrestrial\nQuinquennial\nZymurgy");
    ok(await admin.patch(pagePath(head.pageId), { title: "My engineering notebook" }));
    expect(await search("extraterrestrial")).toContainEqual(expect.objectContaining({ id: head.pageId, title: "My engineering notebook" }));
  });

  it("copies only live bodies with fresh IDs, and exports authorized surface data", async () => {
    const root = await admin.createPage(workspace, "Term");
    const head = await makeSurface("notebook", { parentId: root, linkInParent: false, title: "Lectures" });
    const other = newSheet();
    const item = newItem(head.scopes[0].id);
    const discarded = newItem(head.scopes[0].id);
    applied(await mutate(head, [other, item, discarded]));
    applied(
      await mutate(head, [
        { op: "deleteScope", id: other.scope.id, baseRev: 1, baseItemSeq: 0 },
        { op: "delete", id: discarded.item.id, baseRev: 1 },
      ]),
    );
    const database = ok(await admin.post("/api/databases", { workspaceId: workspace, parentId: root, title: "Exercises" })).database;
    const board = ok(await admin.post("/api/databases/" + database.id + "/rows", { pageType: "whiteboard", title: "Diagrams" })).row;
    const boardHead = await manifest(board.id);
    applied(await mutate(boardHead, [newItem(board.id)]));
    const duplicated = ok(await admin.post(pagePath(root) + "/duplicate")).page;
    const sql = app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ? AND page_type = ?");
    const newId = (sql.get(duplicated.id, "notebook") as { id: string }).id;
    const copy = await manifest(newId);
    expect(copy.scopes).toHaveLength(1);
    expect(copy.scopes[0].id).not.toBe(head.scopes[0].id);
    const copiedItem = (await read(newId, copy.scopes[0].id)).items[0];
    expect(copiedItem).toMatchObject({ rev: 1, payload: { data: stroke } });
    expect(copiedItem.id).not.toBe(item.item.id);
    expect((await read(newId, copy.scopes[0].id)).items).toHaveLength(1);
    applied(await mutate(copy, [{ op: "delete", id: copiedItem.id, baseRev: 1 }]));
    expect((await read(head.pageId, head.scopes[0].id)).items).toHaveLength(1);
    const duplicatedDb = app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'database'").get(duplicated.id) as { id: string };
    const copiedBoard = (sql.get(duplicatedDb.id, "whiteboard") as { id: string }).id;
    expect((await manifest(copiedBoard)).scopes[0]).toMatchObject({ id: copiedBoard, itemCount: 1 });
    const rowCopy = ok(await admin.post("/api/databases/" + database.id + "/rows/" + board.id + "/duplicate")).row;
    expect((await manifest(rowCopy.id)).scopes[0]).toMatchObject({ id: rowCopy.id, itemCount: 1 });

    const response = await admin.get(pagePath(root) + "/export");
    expect(response.statusCode).toBe(200);
    const files = await unzip(response.rawPayload);
    const archive = Object.entries(files).find(([name]) => name.endsWith("/Lectures.nibloft-surface.json"))!;
    expect(archive).toBeDefined();
    expect(files[archive[0].replace(".nibloft-surface.json", ".md")]).toBeDefined();
    const content = JSON.parse(archive[1].toString());
    expect(content).toMatchObject({ format: "nibloft-surface", version: 1, pageId: head.pageId, items: [{ id: item.item.id, payload: { data: stroke } }] });
    expect(content.scopes).toHaveLength(1);
    expect(content.items).toHaveLength(1);
    expect(archive[1].toString()).not.toMatch(/"(createdBy|rev|bounds|seq)"/);

    const boundary = "nibloft-test-archive";
    const upload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="workspaceId"\r\n\r\n${workspace}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="surface.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      response.rawPayload,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const start = ok(await admin.post("/api/import/files", upload, { "content-type": "multipart/form-data; boundary=" + boundary }));
    expect(start.job.id).toBeTruthy();
    await vi.waitFor(async () => {
      const status = ok(await admin.get("/api/import/files?workspaceId=" + workspace));
      expect(status.job).toMatchObject({ status: "done", errorCode: null, report: { pages: 2, databases: 1, rows: 2 } });
    });
  });

  it("serves only public fields and live sheets under the link's password, expiry and scope", async () => {
    const head = await makeSurface();
    const otherPage = await makeSurface();
    const scope = head.scopes[0].id;
    const hidden = newSheet(randomUUID(), "a1");
    const visible = newSheet(randomUUID(), "a2");
    visible.scope.paper.private = "paper-secret";
    const shape = newItem(scope, {
      type: "shape",
      payload: { shape: "rect", rect: [0, 0, 40, 30], stroke: { color: "red", width: 4, secret: "hidden" }, private: "payload-secret" },
    });
    applied(await mutate(head, [hidden, visible, newItem(hidden.scope.id), shape, newItem(scope)]));
    const current = await manifest(head.pageId);
    applied(await mutate(current, [{ op: "deleteScope", id: hidden.scope.id, baseRev: 1, baseItemSeq: current.scopes[1].itemSeq }]));
    const { link } = ok(
      await admin.put(pagePath(head.pageId) + "/public-link", { password: "link-password", expiresAt: new Date(Date.now() + 3600000).toISOString() }),
    );
    const token = link.url.split("/p/")[1];
    const anon = new Client(app);
    const pub = "/api/public/" + token + "/pages/" + head.pageId + "/surface";
    const publicItems = pub + "/scopes/" + scope + "/items";
    problem(await anon.get(pub), 401, "password_required");
    const unlock = await anon.post("/api/public/" + token + "/unlock", { password: "link-password" });
    ok(unlock);
    const headers = { cookie: "nibloft_unlock=" + unlock.cookies.find((cookie) => cookie.name === "nibloft_unlock")!.value };
    const publicManifest = await anon.request("GET", pub, undefined, headers);
    const actual = ok(publicManifest);
    expect(publicManifest.headers["cache-control"]).toBe("no-store");
    expect(actual.scopes.map(({ id }: { id: string }) => id)).toEqual([scope, visible.scope.id]);
    expect(publicManifest.body).not.toMatch(/createdBy|actions|limits|paper-secret/);
    const page = await anon.request("GET", publicItems, undefined, headers);
    expect(ok(page).items[0].payload).toEqual({ shape: "rect", rect: [0, 0, 40, 30], stroke: { color: "red", width: 4 } });
    expect(page.body).not.toMatch(/createdBy|payload-secret|hidden/);
    const first = ok(await anon.request("GET", publicItems + "?limit=1", undefined, headers));
    problem(await admin.get(itemPath(head.pageId, scope) + "?next=" + first.next), 400, "invalid_input");
    problem(await anon.request("GET", pub + "/scopes/" + hidden.scope.id + "/items", undefined, headers), 404, "not_found");
    problem(await anon.request("GET", pub.replace(head.pageId, otherPage.pageId), undefined, headers), 404, "not_found");
    problem(await anon.post(pub + "/ops", {}, headers), 404, "not_found");
    expect((await anon.request("GET", pub, undefined, { ...headers, "if-none-match": String(publicManifest.headers.etag) })).statusCode).toBe(304);
    app.db.$client.prepare("UPDATE public_links SET expires_at = 1 WHERE token = ?").run(token);
    problem(await anon.request("GET", pub, undefined, headers), 410, "link_expired");
  });
});

function unzip(bytes: Buffer): Promise<Record<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const files: Record<string, Buffer> = {};
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      zip.on("error", reject);
      zip.on("end", () => resolve(files));
      zip.on("entry", (entry) => {
        if (entry.fileName.endsWith("/")) return zip.readEntry();
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) return reject(err);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            files[entry.fileName] = Buffer.concat(chunks);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

describe("database durability", () => {
  it("rotates the incarnation using the app backup marker and the raw-restore flag, fencing persisted receipts", async () => {
    const mobile = ok(await new Client(app).get("/api/mobile/discovery"));
    const head = await makeSurface();
    const op = operation(head, newItem(head.scopes[0].id));
    applied((await send(head.pageId, [op]))[0]);
    expect(dbState(head.pageId).receipts).toHaveLength(1);
    const archive = await admin.get("/api/admin/backup");
    expect(archive.statusCode).toBe(200);
    const files = await unzip(archive.rawPayload);
    const dir = mkdtempSync(path.join(tmpdir(), "nibloft-surface-backup-"));
    const database = path.join(dir, "nibloft.db");
    const raw = path.join(dir, "raw.db");
    let restoredApp: FastifyInstance | undefined;
    try {
      writeFileSync(database, files["nibloft.db"]);
      const backedUp = new Database(database, { readonly: true });
      expect(backedUp.prepare("SELECT rotate_on_start FROM sync_instance").pluck().get()).toBe(1);
      backedUp.close();
      expect(app.db.$client.prepare("SELECT rotate_on_start FROM sync_instance").pluck().get()).toBe(0);
      restoredApp = await buildApp({ db: openDb(database), config: { ...app.config, dataDir: dir } });
      const restored = new Client(restoredApp);
      restored.cookie = admin.cookie;
      const newEpoch = ok(await restored.get(manifestPath(head.pageId))).epoch;
      expect(newEpoch.incarnation).not.toBe(head.epoch.incarnation);
      expect(ok(await new Client(restoredApp).get("/api/mobile/discovery")).instanceId).toBe(mobile.instanceId);
      expect(restoredApp.db.$client.prepare("SELECT rotate_on_start FROM sync_instance").pluck().get()).toBe(0);
      expect((await send(head.pageId, [op], restored))[0]).toMatchObject({ error: "stale_epoch", epoch: newEpoch });
      expect(problem(await restored.get(itemPath(head.pageId, head.scopes[0].id) + "?since=1&epoch=" + epochParam(head)), 410, "resync_required").reason).toBe(
        "epoch_changed",
      );
      await app.db.$client.backup(raw);
      vi.stubEnv("NIBLOFT_ROTATE_SYNC_INCARNATION", "1");
      const rotated = openDb(raw);
      expect(rotated.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get()).not.toBe(head.epoch.incarnation);
      expect(rotated.$client.pragma("synchronous", { simple: true })).toBe(2);
      rotated.$client.close();
    } finally {
      vi.unstubAllEnvs();
      if (restoredApp) {
        await restoredApp.close();
        restoredApp.db.$client.close();
      }
      removeTestTempDirSync(dir);
    }
  });

  it("applies the additive migration to a populated database holding File pages", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nibloft-surface-migration-"));
    const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
    const file = path.join(dir, "legacy.db");
    try {
      mkdirSync(path.join(dir, "meta"));
      const journal = JSON.parse(readFileSync(path.join(migrations, "meta/_journal.json"), "utf8"));
      journal.entries = journal.entries.slice(
        0,
        journal.entries.findIndex(({ tag }: { tag: string }) => tag === "0063_surface_sync"),
      );
      for (const { tag } of journal.entries) copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
      writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify(journal));
      const old = new Database(file);
      old.pragma("foreign_keys = ON");
      migrate(drizzle(old), { migrationsFolder: dir });
      old.exec(`
        INSERT INTO workspaces(id, name, kind) VALUES ('space', 'Old space', 'shared');
        INSERT INTO pages(id, workspace_id, title, page_type) VALUES ('file', 'space', 'PDF', 'file');
        INSERT INTO attachments(id, page_id, filename, mime_type, size) VALUES ('pdf', 'file', 'old.pdf', 'application/pdf', 30);
        INSERT INTO file_page_bodies(page_id, attachment_id) VALUES ('file', 'pdf');
      `);
      const snapshot = old.prepare<[], Record<string, unknown>>("SELECT rowid, * FROM pages WHERE id = 'file'").get()!;
      old.close();
      const upgraded = openDb(file);
      try {
        expect(upgraded.$client.prepare("SELECT rowid, * FROM pages WHERE id = 'file'").get()).toEqual({
          ...snapshot,
          mobile_catalog_edit_version: null,
          mobile_cover_version: 0,
        });
        expect(upgraded.$client.prepare("SELECT * FROM file_page_bodies").get()).toEqual({ page_id: "file", attachment_id: "pdf" });
        expect(upgraded.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get()).toMatch(/^[a-f0-9]{32}$/);
        expect(upgraded.$client.pragma("foreign_key_check")).toEqual([]);
        const triggers = upgraded.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'surface_heads'").pluck().all();
        expect(triggers).toEqual(expect.arrayContaining(["surface_head_matches_page"]));
        expect(triggers).not.toContain("surface_head_matches_pageBEFORE");
        expect(() => upgraded.$client.prepare("INSERT INTO surface_heads (page_id, page_type, updated_at) VALUES ('file', 'whiteboard', 0)").run()).toThrow(
          "invalid_surface_head",
        );
      } finally {
        upgraded.$client.close();
      }
    } finally {
      removeTestTempDirSync(dir);
    }
  });
});

describe("surface notifications and concurrency", () => {
  it("sends committed hints to the right session and OAuth or personal token, and closes revoked streams", async () => {
    const a = await makeSurface();
    const other = ok(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
    const b = await makeSurface("whiteboard", { workspaceId: other });
    const outside = await makeSurface("whiteboard");
    const editor = await share(a.pageId);
    const userId = await editor.id();
    ok(await admin.put("/api/workspaces/" + other + "/members", { userId, role: "editor" }));
    const oauth = await oauthToken(other);
    const personal = ok(await admin.post("/api/tokens", { name: "Scope A", workspaceIds: [workspace], readOnly: false, expiresInDays: null }));
    const revoked = ok(await admin.post("/api/tokens", { name: "Revoke me", workspaceIds: [workspace], readOnly: true, expiresInDays: null }));
    app.liveEvents.flush();

    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const url = "http://127.0.0.1:" + port + "/api/events";
    const streams = await Promise.all([
      streamOf(url, { authorization: "Bearer " + personal.token }),
      streamOf(url, { authorization: "Bearer " + oauth }),
      streamOf(url, { cookie: admin.cookie }),
      streamOf(url, { cookie: editor.cookie }),
      streamOf(url, { authorization: "Bearer " + revoked.token }),
    ]);
    const [scopeA, scopeB, owner, alice, doomed] = streams;
    const a1 = operation(a, newItem(a.scopes[0].id));
    const a2 = operation(a, newItem(a.scopes[0].id));
    try {
      ok(await admin.delete("/api/tokens/" + revoked.apiToken.id));
      ok(await admin.patch(pagePath(outside.pageId), { locked: true }));
      // These carry no information to bearers. The session streams still receive ordinary events.
      app.liveEvents.send(userId, { type: "plugin", pluginId: "test", data: {} });
      app.liveEvents.send(await admin.id(), { type: "plugin", pluginId: "test", data: {} });
      app.liveEvents.send(await admin.id(), { type: "annotations", attachmentId: "file" });

      const requests = { operations: [a1, a2] };
      const tokenHeaders = { authorization: "Bearer " + personal.token };
      const edited = ok<SurfaceOpsResponse>(await new Client(app).post(opsPath(a.pageId), requests, tokenHeaders));
      expect(edited.results).toHaveLength(2);
      const committedSeq = (await manifest(a.pageId)).seq;
      const receiptOnly = ok<SurfaceOpsResponse>(await new Client(app).post(opsPath(a.pageId), requests, tokenHeaders));
      expect(receiptOnly.results).toMatchObject([{ replayed: true }, { replayed: true }]);
      const rejected = operation(a, newItem(a.scopes[0].id, { order: "?" }));
      ok(await new Client(app).post(opsPath(a.pageId), { operations: [rejected] }, tokenHeaders));
      expect(ok(await admin.get("/api/tokens/activity")).activity.filter((event: { action: string }) => event.action === "surface.edit")).toEqual([
        expect.objectContaining({ action: "surface.edit", pageId: a.pageId }),
      ]);
      await admin.createPage(workspace, "Session tree hint");
      applied(await mutate(b, [newItem(b.pageId)], editor));
      app.liveEvents.flush();
      // The A bearer can read the owner's lock page. B and the single-page recipient cannot.
      expect(await scopeA.event()).toEqual({ type: "page", pageId: outside.pageId });
      expect(await scopeA.event()).toEqual({ type: "surface", pageId: a.pageId, seq: committedSeq });
      expect(await scopeB.event()).toEqual({ type: "surface", pageId: b.pageId, seq: 2 });
      expect(await owner.through("surface", b.pageId)).toContainEqual({ type: "surface", pageId: a.pageId, seq: committedSeq });
      const forEditor = await alice.through("surface", b.pageId);
      expect(forEditor).toContainEqual({ type: "surface", pageId: a.pageId, seq: committedSeq });
      expect(forEditor).not.toContainEqual({ type: "page", pageId: outside.pageId });
      expect(await doomed.event()).toBeNull();

      // A or B would immediately return an unsolicited queued hint if one escaped the previous flush.
      ok(await admin.patch(pagePath(a.pageId), { locked: true }));
      ok(await admin.patch(pagePath(b.pageId), { locked: true }));
      app.liveEvents.flush();
      expect(await scopeA.event()).toEqual({ type: "page", pageId: a.pageId });
      expect(await scopeB.event()).toEqual({ type: "page", pageId: b.pageId });
    } finally {
      await Promise.all(streams.map((stream) => stream.close()));
    }
  }, 15_000);

  it("costs a hint per possible reader and credential, not per open stream on the instance", async () => {
    const parent = await admin.createPage(workspace, "Course");
    const a = await makeSurface("notebook", { parentId: parent });
    const sqlite = app.db.$client;
    const person = (name: string) => {
      const id = randomUUID();
      sqlite.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, 'x')").run(id, name + "@example.test", name);
      return id;
    };
    const writes = new Map<string, number>();
    const connect = (userId: string, tabs: number) => {
      const digest = createHash("sha256").update(randomUUID()).digest("hex");
      sqlite.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(digest, userId, Date.now() + 60_000);
      const res = { write: () => (writes.set(userId, (writes.get(userId) ?? 0) + 1), true), end() {}, destroy() {} };
      for (let tab = 0; tab < tabs; tab++) app.liveEvents.connect(userId, res as never, { kind: "session", userId, digest });
    };
    const outsiders = Array.from({ length: 60 }, (_, index) => person("outsider" + index));
    for (const userId of outsiders) connect(userId, 3);
    const grouped = person("grouped");
    const shared = person("shared");
    sqlite.prepare("INSERT INTO groups (id, name) VALUES ('class', 'Class')").run();
    sqlite.prepare("INSERT INTO group_members (group_id, user_id) VALUES ('class', ?)").run(grouped);
    sqlite.prepare("INSERT INTO page_group_permissions (page_id, group_id, role) VALUES (?, 'class', 'viewer')").run(parent);
    sqlite.prepare("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'viewer')").run(parent, shared);
    connect(grouped, 4);
    connect(shared, 4);
    app.liveEvents.flush();
    writes.clear();

    applied(await mutate(a, [newItem(a.scopes[0].id)]));
    const prepare = vi.spyOn(sqlite, "prepare");
    const reads = await accessReads(app.db, () => app.liveEvents.flush());
    expect(Object.fromEntries(writes)).toEqual({ [grouped]: 4, [shared]: 4 });
    // Before: two credential and role lookups for each of the 188 streams.
    expect(prepare.mock.calls.length + reads).toBeLessThan(40);
  });

  it("maintains strictly ordered row seqs across concurrent operations and detaches authors without changing revisions", async () => {
    const a = await makeSurface();
    const b = await makeSurface("whiteboard");
    const editor = await share(a.pageId);
    const actor = await editor.id();
    const aItem = newItem(a.scopes[0].id);
    const added = newSheet();
    applied(await mutate(a, [added, aItem], editor));
    const accepted = await Promise.all(
      Array.from({ length: 60 }, (_, index) => {
        const head = index % 2 ? a : b;
        return mutate(head, [newItem(head.scopes[0].id)]);
      }),
    );
    for (const result of accepted) applied(result);
    for (const head of [a, b]) {
      const state = dbState(head.pageId);
      const sequences = [...state.scopes, ...state.items].map((row) => (row as { seq: number }).seq).sort((x, y) => x - y);
      expect(sequences).toEqual(Array.from({ length: sequences.length }, (_, i) => i + 1));
      expect((await manifest(head.pageId)).seq).toBe(sequences.length);
    }
    const cursor = (await read(a.pageId, a.scopes[0].id)).cursor;
    app.db.$client.prepare("DELETE FROM users WHERE id = ?").run(actor);
    const changed = await read(a.pageId, a.scopes[0].id, "?since=" + cursor + "&epoch=" + epochParam(a));
    expect(changed.items).toEqual([expect.objectContaining({ id: aItem.item.id, rev: 1, createdBy: null })]);
    expect(changed.cursor).toBeGreaterThan(cursor!);
    expect((await manifest(a.pageId)).scopes.find(({ id }) => id === added.scope.id)).toMatchObject({ createdBy: null, rev: 1 });
  });

  it("isolates SQLite snapshots and savepoints under WAL", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nibloft-wal-"));
    const file = path.join(dir, "sync.db");
    const writer = openDb(file);
    const reader = new Database(file);
    try {
      expect(reader.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(writer.$client.pragma("synchronous", { simple: true })).toBe(2);
      writer.$client.exec(`
        INSERT INTO workspaces(id, name, kind) VALUES ('space', 'Space', 'shared');
        INSERT INTO pages(id, workspace_id, title, page_type) VALUES ('board', 'space', 'Board', 'whiteboard');
        INSERT INTO surface_heads(page_id, page_type, seq, updated_at) VALUES ('board', 'whiteboard', 1, 0);
      `);
      const readHead = (db: Database.Database) => db.prepare("SELECT seq, live_items FROM surface_heads WHERE page_id = 'board'").get();
      writer.$client
        .transaction(() => {
          writer.$client.prepare("UPDATE surface_heads SET seq=2, live_items=1").run();
          expect(readHead(writer.$client)).toEqual({ seq: 2, live_items: 1 });
          expect(readHead(reader)).toEqual({ seq: 1, live_items: 0 });
          const rolled = writer.$client.transaction(() => {
            writer.$client.prepare("UPDATE surface_heads SET seq=3, live_items=2").run();
            throw new Error("abort this operation");
          });
          expect(() => rolled()).toThrow("abort this operation");
          expect(readHead(writer.$client)).toEqual({ seq: 2, live_items: 1 });
        })
        .immediate();
      expect(readHead(reader)).toEqual({ seq: 2, live_items: 1 });
      expect(() =>
        reader.transaction(() => {
          expect(readHead(reader)).toEqual({ seq: 2, live_items: 1 });
          writer.$client.prepare("UPDATE surface_heads SET seq=3").run();
          reader.prepare("UPDATE surface_heads SET seq=4").run();
        })(),
      ).toThrow(/locked/);
      expect(readHead(reader)).toEqual({ seq: 3, live_items: 1 });
    } finally {
      reader.close();
      writer.$client.close();
      removeTestTempDirSync(dir);
    }
  });
});

async function oauthToken(workspaceId: string): Promise<string> {
  const verifier = "nibloft-surface-sync-oauth-test-" + randomUUID();
  const redirect = "https://example.test/authorize";
  const registration = await new Client(app).post("/api/oauth/register", { client_name: "Test", redirect_uris: [redirect] });
  expect(registration.statusCode, registration.body).toBe(201);
  const clientId = registration.json().client_id;
  const { redirectUrl } = ok(
    await admin.post("/api/oauth/authorize", {
      clientId,
      redirectUri: redirect,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      workspaceIds: [workspaceId],
      readOnly: true,
    }),
  );
  const code = new URL(redirectUrl).searchParams.get("code")!;
  const response = await new Client(app).post(
    "/api/oauth/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirect,
      code_verifier: verifier,
      code,
    }).toString(),
    { "content-type": "application/x-www-form-urlencoded" },
  );
  return ok(response).access_token;
}

async function streamOf(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const event = async (): Promise<{ type: string; pageId?: string } | null> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith("data: ")) return JSON.parse(frame.slice(6));
      } else {
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }
  };
  return {
    event,
    close: () => reader.cancel().catch(() => undefined),
    async through(type: string, pageId: string) {
      const result = [];
      for (let count = 0; count < 10; count++) {
        const got = await event();
        if (!got) break;
        result.push(got);
        if (got.type === type && got.pageId === pageId) return result;
      }
      throw new Error("Expected event for " + pageId);
    },
  };
}
