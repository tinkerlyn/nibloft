import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { eq, sql } from "drizzle-orm";
import {
  MOBILE_ANNOTATION_BATCH_MAX,
  MOBILE_ANNOTATION_BODY_LIMIT,
  MOBILE_ANNOTATION_CURRENT_BYTES,
  MOBILE_ANNOTATION_PAGE_MAX,
  MOBILE_COMMAND_RETENTION_MS,
  type MobileAnnotationCommand,
} from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { purgeAnnotationTombstones, TOMBSTONE_DAYS } from "../src/annotations.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { attachments, fileAnnotations, filePageBodies, pages } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import * as annotationAccess from "../src/mobile/annotations/access.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { getPageRole } from "../src/permissions.js";
import { catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH as SESSION_PATH, signInDevice } from "./mobile-session-helpers.js";
import { pauseAfter } from "./mobile-sharing-fixtures.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PATH = "/api/mobile/v1/annotations";
const pdf = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));
const note = { kind: "note", color: "yellow", anchor: { v: 1, pages: [{ page: 0, point: [0.1, 0.2] }] } };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function largeInk() {
  const points = Array.from({ length: 3000 }, () => [0.123456, 0.123456, 0.123456, 10000000]);
  return {
    kind: "ink",
    color: "red",
    anchor: {
      v: 1,
      pages: [{ page: 0 }],
      strokes: [{ tool: "pen", color: "red", width: 0.01, points }],
      native: { format: "pencilkit", data: Buffer.alloc(1_499_999).toString("base64") },
    },
  };
}

function commandId(time = Date.now()) {
  const hex = time.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${randomUUID().slice(15)}`;
}

const create = (annotationId: string = randomUUID(), id = commandId(), value: unknown = note): MobileAnnotationCommand => ({
  id,
  annotationId,
  type: "create",
  value,
});
const change = (annotationId: string, baseRev: number, value: unknown): MobileAnnotationCommand => ({
  id: commandId(),
  annotationId,
  type: "change",
  baseRev,
  value,
});
const remove = (annotationId: string, baseRev: number): MobileAnnotationCommand => ({ id: commandId(), annotationId, type: "delete", baseRev });

function problem(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(error);
}

const refusal = (command: MobileAnnotationCommand, reason: string) => ({ id: command.id, outcome: "refused", reason });

function pauseFileInspection() {
  const inspect = annotationAccess.inspectAnnotationFile;
  const wait = pauseAfter((args: Parameters<typeof inspect>) => inspect(...args));
  vi.spyOn(annotationAccess, "inspectAnnotationFile").mockImplementationOnce((...args) => wait.run(args));
  return wait;
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
  app = undefined;
});

async function setup(running?: FastifyInstance) {
  const server = (app = running ?? (await makeApp()));
  const owner = await setupAdmin(server);
  const anon = new Client(server);
  const workspaceId = await owner.personalWorkspace();
  const incarnation = mobileGeneration(server.db);
  const store = fileStore(server.config.dataDir);

  async function seedAttachment(pageId: string, bytes: Buffer = pdf) {
    const id = randomUUID();
    const file = { id, sha256: digest(bytes) };
    await store.putBuffer(id, bytes, "application/pdf");
    server.db
      .insert(attachments)
      .values({ ...file, pageId, filename: "Study.pdf", mimeType: "application/pdf", size: bytes.length })
      .run();
    return file;
  }

  async function seedFile(parentId: string | null = null, kind: "page" | "row" = "page") {
    const pageId = randomUUID();
    server.db.insert(pages).values({ id: pageId, workspaceId, parentId, pageType: "file", kind, title: "Study" }).run();
    const file = await seedAttachment(pageId);
    server.db.insert(filePageBodies).values({ pageId, attachmentId: file.id }).run();
    return { pageId, file };
  }

  const target = await seedFile();
  const device = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
  const headers = await device(owner);
  const browserPath = (annotationId = "", attachmentId = target.file.id) =>
    `/api/attachments/${attachmentId}/annotations${annotationId ? "/" + annotationId : ""}`;
  function read(query: Record<string, string> = {}, auth = headers) {
    return anon.request("GET", PATH + "?" + new URLSearchParams({ pageId: target.pageId, incarnation, ...query }), undefined, auth);
  }
  function send(command: MobileAnnotationCommand, auth = headers, overrides: Partial<typeof target & { incarnation: string }> = {}) {
    return anon.post(PATH, { ...target, incarnation, ...overrides, command }, auth);
  }
  function batch(commands: MobileAnnotationCommand[], auth = headers) {
    return anon.post(PATH + "/batch", { ...target, incarnation, commands }, auth);
  }
  function share(userId: string, role: string, pageId = target.pageId) {
    return owner.put(`/api/pages/${pageId}/shares`, { userId, role });
  }
  const receiptCount = () => server.db.get<{ count: number }>(sql`SELECT count(*) AS count FROM mobile_annotation_receipts`)!.count;
  const rows = () => server.db.select().from(fileAnnotations).all();

  return {
    server,
    owner,
    anon,
    workspaceId,
    incarnation,
    store,
    seedAttachment,
    seedFile,
    target,
    headers,
    device,
    browserPath,
    read,
    send,
    batch,
    share,
    receiptCount,
    rows,
  };
}

it("refuses stale changes and creates after a browser tombstone is purged", async () => {
  const f = await setup();
  const id = randomUUID();
  ok(await f.owner.put(f.browserPath(id), note));
  ok(await f.owner.delete(f.browserPath(id)));
  expect(purgeAnnotationTombstones(f.server.db, Date.now() + (TOMBSTONE_DAYS + 1) * 86_400_000)).toBe(1);

  const ops = [change(id, 1, { comment: "Offline" }), create(id)];
  expect(ok(await f.batch(ops)).outcomes).toEqual(ops.map((op) => refusal(op, "target_deleted")));
  problem(await f.owner.put(f.browserPath(id), { ...note, baseRev: 1 }), 409, "target_deleted");
  problem(await f.owner.put(f.browserPath(id), { ...note, baseRev: 0 }), 409, "target_deleted");
  problem(await f.owner.put(f.browserPath(randomUUID()), { ...note, baseRev: 1 }), 409, "target_deleted");
  expect(f.rows()).toEqual([]);
});

it("replays the original receipt across single and batch routes and refuses a second session after the first session row is removed", async () => {
  const f = await setup();
  const op = create();
  const [single, inBatch] = await Promise.all([f.send(op), f.batch([op, op])]);
  const first = ok(single).outcome;
  expect(first).toEqual({ id: op.id, outcome: "applied", annotationId: op.annotationId, revision: 1, deleted: false });
  expect(ok(inBatch).outcomes).toEqual([first, first]);
  ok(await f.owner.patch(f.browserPath(op.annotationId), { comment: "Newer browser value" }));
  expect(ok(await f.send(op)).outcome).toEqual(first);
  expect(ok(await f.send({ ...op, annotationId: randomUUID() })).outcome).toEqual(refusal(op, "id_reused"));

  const second = await f.device(f.owner);
  expect(ok(await f.send(op, second)).outcome).toEqual(refusal(op, "session_mismatch"));
  const { session } = ok(await f.anon.request("GET", SESSION_PATH + "/current", undefined, f.headers));
  f.server.db.delete(deviceSessions).where(eq(deviceSessions.id, session.id)).run();
  expect(ok(await f.send(op, second)).outcome).toEqual(refusal(op, "session_mismatch"));
  expect(f.receiptCount()).toBe(1);
  expect(f.rows()).toMatchObject([{ id: op.annotationId, rev: 2, fileSha: f.target.file.sha256 }]);
});

it("keeps denied outcomes and deduplication through receipt expiry and clock rollback", async () => {
  const f = await setup();
  const future = create(undefined, commandId(Date.now() + 6 * 60_000));
  expect(ok(await f.send(future)).outcome).toEqual(refusal(future, "clock_skew"));
  const op = create();
  expect(ok(await f.send(op, f.headers, { file: { ...f.target.file, sha256: "0".repeat(64) } })).outcome).toEqual(refusal(op, "file_changed"));
  expect(ok(await f.send(op)).outcome).toEqual(refusal(op, "id_reused"));
  f.server.db.transaction((tx) => advanceCommandRetention(tx, Date.now() + MOBILE_COMMAND_RETENTION_MS + 1000));
  expect(f.receiptCount()).toBe(0);
  expect(ok(await f.send(op)).outcome).toEqual(refusal(op, "expired"));
  expect(f.rows()).toEqual([]);
});

it.each(["changed", "deleted"] as const)("checks the base again if another client %s the annotation before commit", async (action) => {
  const f = await setup();
  const id = randomUUID();
  ok(await f.owner.put(f.browserPath(id), note));
  const command = change(id, 1, { comment: "Concurrent" });
  const wait = pauseFileInspection();
  const pending = f.send(command);
  await wait.started;
  try {
    if (action === "changed") ok(await f.owner.patch(f.browserPath(id), { comment: "Concurrent" }));
    else ok(await f.owner.delete(f.browserPath(id)));
  } finally {
    wait.resume();
  }
  const expected =
    action === "changed"
      ? { id: command.id, outcome: "stale_base", annotationId: id, rev: 2, current: expect.objectContaining({ id, rev: 2, comment: "Concurrent" }) }
      : { ...refusal(command, "target_deleted"), current: { id, rev: 2, deletedAt: expect.any(String) } };
  expect(ok(await pending).outcome).toEqual(expected);
  expect(f.rows()).toHaveLength(1);
  expect(f.rows()[0]).toMatchObject({ rev: 2, deletedAt: action === "changed" ? null : expect.any(Date) });

  if (action === "changed") {
    const deletion = remove(id, 1);
    expect(ok(await f.send(deletion)).outcome).toMatchObject({ outcome: "stale_base", current: { id, rev: 2, comment: "Concurrent" } });
    ok(await f.owner.patch(f.browserPath(id), { comment: "Later" }));
    expect(ok(await f.send(command)).outcome).toMatchObject({
      id: command.id,
      outcome: "stale_base",
      annotationId: id,
      rev: 2,
      current: { id, rev: 3, comment: "Later" },
    });
  }
});

it("checks device digests and detects unavailable, replaced or changed file bodies", async () => {
  const f = await setup();
  const manifestQuery = new URLSearchParams({ pageId: f.target.pageId, incarnation: f.incarnation });
  const manifest = ok(await f.anon.request("GET", "/api/mobile/v1/assets/manifest?" + manifestQuery, undefined, f.headers));
  expect(manifest.pages[0].assets[0]).toMatchObject(f.target.file);
  const fake = "0".repeat(64);
  const op = create();
  expect(ok(await f.send(op, f.headers, { file: { ...f.target.file, sha256: fake } })).outcome).toEqual(refusal(op, "file_changed"));
  const good = create(undefined, undefined, { ...note, fileSha: fake });
  expect(ok(await f.send(good)).outcome).toMatchObject({ outcome: "applied" });
  expect(f.rows()).toMatchObject([{ id: good.annotationId, fileSha: f.target.file.sha256 }]);

  const baseline = ok(await f.read()).cursor;
  const another = await f.seedAttachment(f.target.pageId, Buffer.concat([pdf, Buffer.from("new file")]));
  const wait = pauseFileInspection();
  const replacing = create();
  const pending = f.send(replacing);
  await wait.started;
  try {
    f.server.db.transaction((tx) => {
      tx.delete(filePageBodies).where(eq(filePageBodies.pageId, f.target.pageId)).run();
      tx.insert(filePageBodies).values({ pageId: f.target.pageId, attachmentId: another.id }).run();
    });
  } finally {
    wait.resume();
  }
  expect(ok(await pending).outcome).toEqual(refusal(replacing, "file_changed"));
  expect(ok(await f.read({ since: baseline }))).toEqual({ status: "reset", incarnation: f.incarnation, reason: "file_changed" });

  const previousFile = create();
  expect(ok(await f.send(previousFile, f.headers, { file: { ...f.target.file, sha256: another.sha256 } })).outcome).toEqual(
    refusal(previousFile, "file_changed"),
  );
  await f.store.remove(another.id);
  const bytesRemoved = create();
  expect(ok(await f.send(bytesRemoved, f.headers, { file: another })).outcome).toEqual(refusal(bytesRemoved, "file_unavailable"));
  problem(await f.read(), 409, "file_unavailable");
  f.server.db.delete(filePageBodies).where(eq(filePageBodies.pageId, f.target.pageId)).run();
  const bodyRemoved = create();
  expect(ok(await f.send(bodyRemoved, f.headers, { file: another })).outcome).toEqual(refusal(bodyRemoved, "file_unavailable"));
  expect(f.rows()).toMatchObject([{ id: good.annotationId, fileSha: f.target.file.sha256 }]);
});

it("reanchors older annotations carrying an unverified legacy digest", async () => {
  const f = await setup();
  const id = randomUUID();
  ok(await f.owner.put(f.browserPath(id), note));
  f.server.db
    .update(fileAnnotations)
    .set({ fileSha: "0".repeat(64) })
    .where(eq(fileAnnotations.id, id))
    .run();
  expect(ok(await f.read()).annotations[0]).toMatchObject({ id, rev: 1 });
  const moved = change(id, 1, { anchor: { v: 1, pages: [{ page: 1, point: [0.2, 0.3] }] } });
  expect(ok(await f.send(moved)).outcome).toMatchObject({ outcome: "applied", revision: 2 });
  expect(f.rows()[0]).toMatchObject({ fileSha: f.target.file.sha256, page: 1 });
});

it("hashes legacy File originals on annotation reads and refuses malformed stored digests", async () => {
  const f = await setup();
  f.server.db.update(attachments).set({ sha256: null }).where(eq(attachments.id, f.target.file.id)).run();
  expect(ok(await f.read())).toMatchObject({ status: "page", file: f.target.file });
  const storedDigest = f.server.db.select({ sha256: attachments.sha256 }).from(attachments).where(eq(attachments.id, f.target.file.id));
  expect(storedDigest.get()?.sha256).toBe(f.target.file.sha256);
  f.server.db.update(attachments).set({ sha256: "invalid" }).where(eq(attachments.id, f.target.file.id)).run();
  problem(await f.read(), 409, "file_unavailable");
});

it("shares the manifest's legacy hashing budget with annotation reads", async () => {
  const f = await setup();
  const url = "/api/mobile/v1/assets/manifest?" + new URLSearchParams({ pageId: f.target.pageId, incarnation: f.incarnation });
  const clearDigest = () => f.server.db.update(attachments).set({ sha256: null }).where(eq(attachments.id, f.target.file.id)).run();
  for (let i = 0; i < 7; i++) {
    clearDigest();
    expect(ok(await f.anon.request("GET", url, undefined, f.headers)).pages[0].assets[0]).toMatchObject(f.target.file);
  }
  clearDigest();
  expect(ok(await f.read()).file).toEqual(f.target.file);
  clearDigest();
  const denied = await f.read();
  problem(denied, 429, "too_many_requests");
  expect(Number(denied.headers["retry-after"])).toBeGreaterThan(0);
});

it.each([
  ["revoked grant", "no_permission"],
  ["viewer downgrade", "no_permission"],
  ["commenter downgrade when editing someone else's note", "no_permission"],
  ["page lock", "locked"],
  ["trashed ancestor", "target_trashed"],
  ["revoked session", "session_revoked"],
  ["changed generation", "mobile_generation_changed"],
] as const)("rechecks a %s after inspecting the file", async (race, expected) => {
  const f = await setup();
  const actor = await catalogMember(f.server, f.owner, "Racer");
  const userId = await actor.id();
  const auth = await f.device(actor);
  const parentId = await f.owner.createPage(f.workspaceId, "Ancestor");
  f.server.db.update(pages).set({ parentId }).where(eq(pages.id, f.target.pageId)).run();
  ok(await f.share(userId, "editor"));
  const id = randomUUID();
  ok(await f.owner.put(f.browserPath(id), note));
  expect(f.rows()[0]!.createdBy).toBe(await f.owner.id());
  const command = change(id, 1, { comment: "Must not commit" });
  const { session } = ok(await f.anon.request("GET", SESSION_PATH + "/current", undefined, auth));

  const wait = pauseFileInspection();
  const pending = f.send(command, auth);
  await wait.started;
  try {
    switch (race) {
      case "revoked grant":
        ok(await f.owner.delete(`/api/pages/${f.target.pageId}/shares/${userId}`));
        break;
      case "viewer downgrade":
        ok(await f.share(userId, "viewer"));
        break;
      case "commenter downgrade when editing someone else's note":
        ok(await f.share(userId, "commenter"));
        expect(getPageRole(f.server.db, userId, f.target.pageId)).toBe("commenter");
        break;
      case "page lock":
        ok(await f.owner.patch(`/api/pages/${f.target.pageId}`, { locked: true }));
        break;
      case "trashed ancestor":
        ok(await f.owner.delete(`/api/pages/${parentId}`));
        break;
      case "revoked session":
        expect((await f.anon.request("DELETE", SESSION_PATH + "/" + session.id, undefined, auth)).statusCode).toBe(204);
        break;
      case "changed generation":
        f.server.db.run(sql`UPDATE sync_instance SET incarnation = lower(hex(randomblob(16))) WHERE id = 1`);
        break;
    }
  } finally {
    wait.resume();
  }
  const response = await pending;
  if (expected === "session_revoked" || expected === "mobile_generation_changed") {
    problem(response, expected === "session_revoked" ? 401 : 409, expected);
    expect(f.receiptCount()).toBe(0);
  } else {
    expect(ok(response).outcome).toEqual(refusal(command, expected));
    expect(f.receiptCount()).toBe(1);
  }
  expect(f.rows()).toMatchObject([{ id, rev: 1, comment: null }]);
});

it("pages full and coalesced delta reads and refuses cross-file, cross-account and cross-session cursors", async () => {
  const f = await setup();
  const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const empty = ok(await f.read());
  expect(empty).toMatchObject({ status: "page", mode: "full", head: 0, annotations: [], deleted: [], next: null, cursor: expect.any(String) });
  ok(await f.batch([create(a), create(b)]));
  const first = ok(await f.read({ limit: "1" }));
  expect(first).toMatchObject({ mode: "full", head: 2, annotations: [{ id: a, rev: 1 }], next: expect.any(String), cursor: null });
  ok(await f.owner.put(f.browserPath(c), note));
  const final = ok(await f.read({ next: first.next, limit: "1" }));
  expect(final).toMatchObject({ mode: "full", head: 2, annotations: [{ id: b, rev: 1 }], next: null, cursor: expect.any(String) });

  ok(await f.owner.patch(f.browserPath(a), { comment: "Edited" }));
  ok(await f.owner.delete(f.browserPath(b)));
  const delta = ok(await f.read({ since: final.cursor, limit: "1" }));
  expect(delta).toMatchObject({ mode: "delta", head: 5, annotations: [{ id: c, rev: 1 }], deleted: [], cursor: null });
  ok(await f.owner.put(f.browserPath(d), note));
  const delta2 = ok(await f.read({ next: delta.next, limit: "1" }));
  expect(delta2).toMatchObject({ mode: "delta", head: 5, annotations: [{ id: a, rev: 2, comment: "Edited" }], deleted: [], cursor: null });
  const done = ok(await f.read({ next: delta2.next, limit: "1" }));
  expect(done).toMatchObject({ mode: "delta", head: 5, annotations: [], deleted: [{ id: b, revision: 2 }], next: null, cursor: expect.any(String) });
  const later = ok(await f.read({ since: done.cursor }));
  expect(later).toMatchObject({ mode: "delta", head: 6, annotations: [{ id: d, rev: 1 }], deleted: [], next: null });
  expect(ok(await f.read({ since: later.cursor }))).toMatchObject({ head: 6, annotations: [], deleted: [], next: null });

  const other = await f.seedFile();
  const member = await catalogMember(f.server, f.owner, "Reader");
  ok(await f.share(await member.id(), "viewer"));
  const memberDevice = await f.device(member);
  const secondSession = await f.device(f.owner);
  problem(await f.read({ since: final.cursor, pageId: other.pageId }), 400, "invalid_cursor");
  problem(await f.read({ since: final.cursor }, memberDevice), 400, "invalid_cursor");
  problem(await f.read({ since: final.cursor }, secondSession), 400, "invalid_cursor");
  problem(await f.read({ next: final.cursor }), 400, "invalid_cursor");
  problem(await f.read({ since: delta.next }), 400, "invalid_cursor");
  problem(await f.read({ since: final.cursor.slice(0, -1) + (final.cursor.endsWith("A") ? "B" : "A") }), 400, "invalid_cursor");

  const otherId = randomUUID();
  ok(await f.owner.put(f.browserPath(otherId, other.file.id), note));
  ok(await f.owner.delete(f.browserPath(otherId, other.file.id)));
  const old = new Date(Date.now() - (TOMBSTONE_DAYS + 1) * 86_400_000);
  f.server.db.update(fileAnnotations).set({ deletedAt: old }).where(eq(fileAnnotations.id, otherId)).run();
  expect(purgeAnnotationTombstones(f.server.db)).toBe(1);
  expect(ok(await f.read({ since: later.cursor }))).toMatchObject({ status: "page", head: 6 });
  f.server.db.update(fileAnnotations).set({ deletedAt: old }).where(eq(fileAnnotations.id, b)).run();
  expect(purgeAnnotationTombstones(f.server.db)).toBe(1);
  expect(ok(await f.read({ since: final.cursor }))).toEqual({ status: "reset", incarnation: f.incarnation, reason: "cursor_pruned" });
  expect(ok(await f.read({ next: delta2.next }))).toMatchObject({ status: "reset", reason: "cursor_pruned" });
  expect(ok(await f.read({ next: first.next }))).toMatchObject({ status: "reset", reason: "cursor_pruned" });
  expect(ok(await f.read({ since: done.cursor }))).toMatchObject({ status: "page", head: 6, annotations: [{ id: d }] });
  expect(ok(await f.read())).toMatchObject({ mode: "full", head: 6, annotations: [{ id: c }, { id: a }, { id: d }], deleted: [] });
});

it.each([
  { role: "owner", browser: [200, 200, 200, 200, 200, 200], device: ["read", "applied", "applied", "applied", "applied", "applied"] },
  { role: "editor", browser: [200, 200, 200, 200, 200, 200], device: ["read", "applied", "applied", "applied", "applied", "applied"] },
  { role: "commenter", browser: [200, 200, 200, 403, 200, 403], device: ["read", "applied", "applied", "no_permission", "applied", "no_permission"] },
  {
    role: "viewer",
    browser: [200, 403, 403, 403, 403, 403],
    device: ["read", "no_permission", "no_permission", "no_permission", "no_permission", "no_permission"],
  },
  { role: "guest commenter", browser: [200, 200, 200, 403, 200, 403], device: ["read", "applied", "applied", "no_permission", "applied", "no_permission"] },
  { role: "row-only commenter", browser: [200, 200, 200, 403, 200, 403], device: ["read", "applied", "applied", "no_permission", "applied", "no_permission"] },
])("matches the browser's explicit expectations for $role", async ({ role, browser, device }) => {
  const f = await setup();
  let target = f.target;
  let databaseId: string | undefined;
  if (role === "row-only commenter") {
    databaseId = ok(await f.owner.post("/api/databases", { workspaceId: f.workspaceId, title: "Private database" })).database.id;
    target = await f.seedFile(databaseId!, "row");
  }

  let actor = f.owner;
  if (role === "guest commenter") {
    actor = new Client(f.server);
    const email = "annotation-guest@example.com";
    const { url } = ok(await f.owner.post(`/api/pages/${target.pageId}/guests`, { email, role: "commenter" }));
    ok(await actor.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, { email, name: "Guest", password: "annotation-password" }));
  } else if (role !== "owner") {
    actor = await catalogMember(f.server, f.owner, "Reader");
    ok(await f.share(await actor.id(), "editor", target.pageId));
  }
  let other = f.owner;
  if (role === "owner") {
    other = await catalogMember(f.server, f.owner, "Other");
    ok(await f.share(await other.id(), "editor", target.pageId));
  }

  const url = (id = "") => f.browserPath(id, target.file.id);
  const ownIds = [randomUUID(), randomUUID()];
  const otherIds = [randomUUID(), randomUUID()];
  for (const id of ownIds) ok(await actor.put(url(id), note));
  for (const id of otherIds) ok(await other.put(url(id), note));
  if (role === "viewer" || role === "commenter" || role === "row-only commenter") {
    ok(await f.share(await actor.id(), role === "viewer" ? "viewer" : "commenter", target.pageId));
  }
  if (databaseId) expect((await actor.get(`/api/databases/${databaseId}`)).statusCode).toBe(404);

  const auth = await f.device(actor);
  const deviceRead = await f.read({ pageId: target.pageId }, auth);
  expect(ok(deviceRead).annotations).toHaveLength(4);
  const webResponses = [
    await actor.get(url()),
    await actor.put(url(randomUUID()), note),
    await actor.patch(url(ownIds[0]!), { comment: "Own web" }),
    await actor.patch(url(otherIds[0]!), { comment: "Other's web" }),
    await actor.delete(url(ownIds[0]!)),
    await actor.delete(url(otherIds[0]!)),
  ];
  expect(webResponses.map(({ statusCode }) => statusCode)).toEqual(browser);

  const ops = [
    create(),
    change(ownIds[1]!, 1, { comment: "Own device" }),
    change(otherIds[1]!, 1, { comment: "Other's device" }),
    remove(ownIds[1]!, device[2] === "applied" ? 2 : 1),
    remove(otherIds[1]!, device[3] === "applied" ? 2 : 1),
  ];
  const outcomes = [];
  for (const op of ops) {
    const { outcome } = ok(await f.send(op, auth, target));
    outcomes.push(outcome.outcome === "refused" ? outcome.reason : outcome.outcome);
  }
  expect(["read", ...outcomes]).toEqual(device);
  if (role === "viewer") {
    const stale = change(ownIds[1]!, 5, { comment: "Needs edit access first" });
    expect(ok(await f.send(stale, auth, target)).outcome).toEqual(refusal(stale, "no_permission"));
  }
  if (role === "commenter") {
    const stale = change(otherIds[1]!, 5, { comment: "Needs author or editor rights first" });
    expect(ok(await f.send(stale, auth, target)).outcome).toEqual(refusal(stale, "no_permission"));
  }
});

it("checks batch and ink limits and records validation failures in order", async () => {
  const f = await setup();
  expect((await f.batch(Array.from({ length: MOBILE_ANNOTATION_BATCH_MAX + 1 }, () => create()))).statusCode).toBe(400);
  expect((await f.send(create(undefined, randomUUID()))).statusCode).toBe(400);
  expect((await f.send(change(randomUUID(), 0, { comment: "Invalid base" }))).statusCode).toBe(400);
  const huge = create(undefined, undefined, { ...note, comment: "x".repeat(MOBILE_ANNOTATION_BODY_LIMIT) });
  expect((await f.send(huge)).statusCode).toBe(413);
  expect(f.receiptCount()).toBe(0);

  const stroke = { tool: "pen", color: "red", width: 0.01, points: Array.from({ length: 5001 }, () => [0.2, 0.3]) };
  const strokeTooLong = create(undefined, undefined, { kind: "ink", color: "red", anchor: { v: 1, pages: [{ page: 0 }], strokes: [stroke] } });
  const longPoints = Array.from({ length: 5000 }, () => [0.123456, 0.123456, 0.123456, 10000000]);
  const anchorTooLarge = create(undefined, undefined, {
    kind: "ink",
    color: "red",
    anchor: {
      v: 1,
      pages: [{ page: 0 }],
      strokes: Array.from({ length: 8 }, () => ({ ...stroke, points: longPoints })),
      native: { format: "pencilkit", data: Buffer.alloc(1_499_999).toString("base64") },
    },
  });
  const good = create();
  const result = ok(await f.batch([strokeTooLong, anchorTooLarge, good])).outcomes;
  expect(result).toEqual([
    refusal(strokeTooLong, "validation"),
    refusal(anchorTooLarge, "validation"),
    { id: good.id, outcome: "applied", annotationId: good.annotationId, revision: 1, deleted: false },
  ]);
  expect(ok(await f.send(strokeTooLong)).outcome).toEqual(result[0]);
  expect(f.rows()).toHaveLength(1);
  expect(f.receiptCount()).toBe(3);
});

it("paginates large ink values by response bytes", async () => {
  const f = await setup();
  const value = largeInk();
  const a = create(undefined, undefined, value);
  const b = create(undefined, undefined, value);
  for (const op of [a, b]) expect(ok(await f.send(op)).outcome).toMatchObject({ outcome: "applied" });
  const first = ok(await f.read());
  expect(first.annotations.map(({ id }: { id: string }) => id)).toEqual([a.annotationId]);
  expect(first.next).toEqual(expect.any(String));
  const last = ok(await f.read({ next: first.next }));
  expect(last.annotations.map(({ id }: { id: string }) => id)).toEqual([b.annotationId]);
  expect(last.next).toBeNull();
});

it("packs small annotations up to the item cap", async () => {
  const f = await setup();
  for (const count of [150, 150]) {
    const operations = Array.from({ length: count }, () => ({ op: "put", id: randomUUID(), body: note }));
    ok(await f.owner.post(f.browserPath() + "/batch", { operations }));
  }
  const first = ok(await f.read());
  expect(first.annotations).toHaveLength(MOBILE_ANNOTATION_PAGE_MAX);
  expect(first.next).toEqual(expect.any(String));
  const last = ok(await f.read({ next: first.next }));
  expect(last.annotations).toHaveLength(300 - MOBILE_ANNOTATION_PAGE_MAX);
  expect(last.next).toBeNull();
  expect((await f.read({ limit: String(MOBILE_ANNOTATION_PAGE_MAX + 1) })).statusCode).toBe(400);
});

it("stores only conflict coordinates, caps current values across a batch, and supports a targeted reread", async () => {
  const f = await setup();
  const ink = create(undefined, undefined, largeInk());
  expect(ok(await f.send(ink)).outcome).toMatchObject({ outcome: "applied" });
  const commands = Array.from({ length: MOBILE_ANNOTATION_BATCH_MAX }, () => create(ink.annotationId));
  const response = await f.batch(commands);
  const { outcomes } = ok(response);
  expect(outcomes[0]).toMatchObject({
    id: commands[0]!.id,
    annotationId: ink.annotationId,
    rev: 1,
    outcome: "stale_base",
    current: { id: ink.annotationId, rev: 1 },
  });
  expect(outcomes.slice(1)).toEqual(commands.slice(1).map(({ id }) => ({ id, annotationId: ink.annotationId, rev: 1, outcome: "stale_base", reRead: true })));
  const totalCurrentBytes = outcomes.reduce(
    (sum: number, item: { current?: unknown }) => sum + (item.current ? Buffer.byteLength(JSON.stringify(item.current)) : 0),
    0,
  );
  expect(totalCurrentBytes).toBeLessThanOrEqual(MOBILE_ANNOTATION_CURRENT_BYTES);
  expect(response.rawPayload.length).toBeLessThanOrEqual(MOBILE_ANNOTATION_BODY_LIMIT);
  const stored = f.server.db.all<{ outcome: string }>(sql`SELECT outcome FROM mobile_annotation_receipts WHERE command_id <> ${ink.id}`);
  expect(stored.map(({ outcome }) => JSON.parse(outcome))).toEqual(
    expect.arrayContaining(commands.map(({ id }) => ({ id, annotationId: ink.annotationId, rev: 1 }))),
  );
  expect(stored.reduce((sum, { outcome }) => sum + Buffer.byteLength(outcome), 0)).toBeLessThan(2048);

  ok(await f.owner.patch(f.browserPath(ink.annotationId), { comment: "Live edit" }));
  const query = { annotationId: ink.annotationId };
  expect(ok(await f.read(query))).toMatchObject({ status: "annotation", annotation: { id: ink.annotationId, rev: 2, comment: "Live edit" } });
  const other = await f.seedFile();
  expect(ok(await f.read({ ...query, pageId: other.pageId }))).toMatchObject({ status: "annotation", annotation: null });
  expect(ok(await f.send(commands[1]!)).outcome).toMatchObject({ outcome: "stale_base", rev: 1, current: { rev: 2, comment: "Live edit" } });
  ok(await f.owner.delete(f.browserPath(ink.annotationId)));
  expect(ok(await f.read(query))).toMatchObject({ status: "annotation", annotation: null });
  expect(ok(await f.send(commands[1]!)).outcome).toEqual({ id: commands[1]!.id, annotationId: ink.annotationId, rev: 1, outcome: "stale_base", reRead: true });
  expect((await f.read({ ...query, since: ok(await f.read()).cursor })).statusCode).toBe(400);
});

it("rolls back a whole batch if a receipt cannot be committed", async () => {
  const f = await setup();
  const a = create();
  const b = create();
  f.server.db.$client.exec(`
    CREATE TRIGGER reject_test_receipt BEFORE INSERT ON mobile_annotation_receipts
    WHEN NEW.command_id = '${b.id}'
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;
  `);
  expect((await f.batch([a, b])).statusCode).toBe(500);
  expect(f.receiptCount()).toBe(0);
  expect(f.rows()).toEqual([]);
  expect(ok(await f.read())).toMatchObject({ head: 0, annotations: [] });
  f.server.db.$client.exec("DROP TRIGGER reject_test_receipt");
  expect(ok(await f.batch([a, b])).outcomes.map((item: { outcome: string }) => item.outcome)).toEqual(["applied", "applied"]);
});

it("fences an acknowledged annotation command and cursor after a raw database rollback", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-annotation-restore-"));
  const filename = path.join(dataDir, "nibloft.db");
  const backup = path.join(dataDir, "previous.db");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  try {
    const f = await setup(await buildApp({ db: openDb(filename), config }));
    await f.server.db.$client.backup(backup);
    const op = create();
    expect(ok(await f.send(op)).outcome).toMatchObject({ outcome: "applied" });
    const { cursor } = ok(await f.read());
    await f.server.close();
    f.server.db.$client.close();
    app = undefined;

    await fs.copyFile(backup, filename);
    const restored = (app = await buildApp({ db: openDb(filename), config }));
    expect(mobileGeneration(restored.db)).not.toBe(f.incarnation);
    const client = new Client(restored);
    const read = new URLSearchParams({ pageId: f.target.pageId, incarnation: f.incarnation, since: cursor });
    problem(await client.request("GET", PATH + "?" + read, undefined, f.headers), 409, "mobile_generation_changed");
    read.set("incarnation", mobileGeneration(restored.db));
    problem(await client.request("GET", PATH + "?" + read, undefined, f.headers), 400, "invalid_cursor");
    problem(await client.post(PATH, { ...f.target, incarnation: f.incarnation, command: op }, f.headers), 409, "mobile_generation_changed");
    expect(restored.db.select().from(fileAnnotations).all()).toEqual([]);
  } finally {
    if (!app) await removeTestTempDir(dataDir);
  }
});

it("keeps all purged IDs across the former 65,536 limit and still accepts creates", async () => {
  const f = await setup();
  const total = 65_537;
  f.server.db.transaction((tx) => {
    tx.run(sql`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${total})
      INSERT INTO file_annotations (id, attachment_id, kind, color, page, anchor, file_sha, rev, seq, created_at, updated_at, deleted_at)
      SELECT printf('9f000000-0000-4000-8000-%012x', n), ${f.target.file.id}, 'note', 'yellow', 0,
          ${JSON.stringify(note.anchor)}, ${f.target.file.sha256}, 2, n, 0, 0, 1 FROM seq
    `);
    tx.run(sql`INSERT INTO counters (name, value) VALUES ('annotations', ${total}) ON CONFLICT (name) DO UPDATE SET value = excluded.value`);
  });
  const retiredCount = () => f.server.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM mobile_annotation_retired_ids`)!.n;
  expect(purgeAnnotationTombstones(f.server.db)).toBe(total);
  expect(retiredCount()).toBe(total);
  expect((await f.owner.put(f.browserPath(randomUUID()), note)).statusCode).toBe(200);
  expect(ok(await f.send(create())).outcome).toMatchObject({ outcome: "applied" });
  const retired = "9f000000-0000-4000-8000-000000010001";
  problem(await f.owner.put(f.browserPath(retired), note), 409, "target_deleted");
  const stale = create(retired);
  expect(ok(await f.send(stale)).outcome).toEqual(refusal(stale, "target_deleted"));
  f.server.db.transaction((tx) => {
    tx.delete(filePageBodies).where(eq(filePageBodies.pageId, f.target.pageId)).run();
    tx.delete(attachments).where(eq(attachments.id, f.target.file.id)).run();
  });
  expect(retiredCount()).toBe(0);
});

it("checks file size against the staged metadata under the write lock", async () => {
  const f = await setup();
  const wait = pauseFileInspection();
  const op = create();
  const pending = f.send(op);
  await wait.started;
  try {
    f.server.db
      .update(attachments)
      .set({ size: pdf.length + 1 })
      .where(eq(attachments.id, f.target.file.id))
      .run();
  } finally {
    wait.resume();
  }
  expect(ok(await pending).outcome).toEqual(refusal(op, "file_changed"));
  expect(f.rows()).toEqual([]);
});

it("withholds the previous conflict value when the original session loses page access", async () => {
  const f = await setup();
  const actor = await catalogMember(f.server, f.owner, "FormerEditor");
  const userId = await actor.id();
  ok(await f.share(userId, "editor"));
  const auth = await f.device(actor);
  const id = randomUUID();
  ok(await f.owner.put(f.browserPath(id), note));
  ok(await f.owner.patch(f.browserPath(id), { comment: "Conflict data" }));
  const op = change(id, 1, { comment: "Offline" });
  const conflict = ok(await f.send(op, auth)).outcome;
  expect(conflict).toMatchObject({ outcome: "stale_base", current: { comment: "Conflict data", rev: 2 } });
  ok(await f.owner.delete(`/api/pages/${f.target.pageId}/shares/${userId}`));
  expect(ok(await f.send(op, auth)).outcome).toEqual(refusal(op, "no_permission"));
  const oldReceipt = JSON.stringify({ id: op.id, outcome: "stale_base", current: conflict.current });
  f.server.db.run(sql`UPDATE mobile_annotation_receipts SET outcome = ${oldReceipt} WHERE command_id = ${op.id}`);
  expect(ok(await f.send(op, auth)).outcome).toEqual(refusal(op, "no_permission"));
  expect(f.receiptCount()).toBe(1);
});

it("receipts keep a locked refusal, so a resolved retry needs a new command ID", async () => {
  const f = await setup();
  const op = create();
  ok(await f.owner.patch(`/api/pages/${f.target.pageId}`, { locked: true }));
  expect(ok(await f.send(op)).outcome).toEqual(refusal(op, "locked"));
  ok(await f.owner.patch(`/api/pages/${f.target.pageId}`, { locked: false }));
  expect(ok(await f.send(op)).outcome).toEqual(refusal(op, "locked"));
  expect(ok(await f.send(create(op.annotationId))).outcome).toMatchObject({ outcome: "applied", annotationId: op.annotationId });
});

it("limits annotation reads and writes independently with Retry-After", async () => {
  const f = await setup();
  for (let i = 0; i < 120; i++) expect((await f.read()).statusCode).toBe(200);
  const readLimited = await f.read();
  problem(readLimited, 429, "too_many_requests");
  expect(Number(readLimited.headers["retry-after"])).toBeGreaterThan(0);
  // With reads exhausted, both write routes still have their own budget.
  ok(await f.batch([create()]));
  for (let i = 0; i < 59; i++) expect(ok(await f.send(create())).outcome).toMatchObject({ outcome: "applied" });
  const writeLimited = await f.batch([create()]);
  problem(writeLimited, 429, "too_many_requests");
  expect(Number(writeLimited.headers["retry-after"])).toBeGreaterThan(0);
  expect((await f.read({}, await f.device(f.owner))).statusCode).toBe(200);
});
