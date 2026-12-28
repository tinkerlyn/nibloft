import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { cleanOrphanFiles } from "../src/attachments.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { attachments, fileCellUploads } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy } from "../src/policy.js";
import { captureScopedBackup } from "../src/scoped-backup.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { addMobileMigrations } from "./old-migrations.js";

// These tests start several servers each, on databases of their own.
vi.setConfig({ testTimeout: 30_000 });

const bytes = Buffer.from("file-cell draft bytes");
const filename = "uncommitted-evidence.txt";
const instance = { kind: "instance" } as const;
let root: string | undefined;
let app: FastifyInstance | undefined;

async function close() {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  app = undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await close();
  if (root) await removeTestTempDir(root);
  root = undefined;
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function uploadId(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

function multipart(content = bytes, name = filename) {
  const boundary = "nibloft-file-cell-test";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return [body, { "content-type": `multipart/form-data; boundary=${boundary}` }] as const;
}

async function zipContents(data: Buffer) {
  const zip = await yauzl.fromBufferPromise(data, { lazyEntries: true });
  const entries = new Map<string, Buffer>();
  for await (const entry of zip.eachEntry()) entries.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
  return entries;
}

async function prepareServer() {
  root = makeTestTempDir("nibloft-file-cell-");
  const dataDir = path.join(root, "data");
  const scratch = path.join(root, "scratch");
  await fs.mkdir(scratch, { mode: 0o700 });
  const config = loadConfig({ APP_SECRET: "file-cell-fixture-secret", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" });
  const file = path.join(dataDir, "fixture.sqlite");
  const start = async (db = openDb(file)) => (app = await buildApp({ db, config }));
  return { root, dataDir, scratch, file, start };
}

async function fixture() {
  const { dataDir, scratch, start } = await prepareServer();
  const server = await start();
  const owner = await setupAdmin(server);
  const editor = await inviteUser(server, owner, { name: "Editor", email: "editor@example.test", password: "fixture-password" });
  const editorId = await editor.id();
  const ownerId = await owner.id();
  const workspaceId = await owner.personalWorkspace();
  const { database } = ok(await owner.post("/api/databases", { workspaceId, title: "Files" }));
  const databasePath = `/api/databases/${database.id}`;
  const property = async (name: string) => ok(await owner.post(`${databasePath}/properties`, { name, type: "file" })).property.id as string;
  const row = async () => ok(await owner.post(`${databasePath}/rows`, {})).row.id as string;
  const propertyId = await property("Files");
  const rowId = await row();
  const rowPath = `${databasePath}/rows/${rowId}`;
  const pagePath = `/api/pages/${rowId}`;
  const grant = async (role: "viewer" | "editor", userId = editorId) => ok(await owner.put(`${pagePath}/shares`, { userId, role }));
  await grant("editor");
  const prepare = (client: Client, id: string, content = bytes, column = propertyId, url = rowPath) =>
    client.request("PATCH", `${url}?${new URLSearchParams({ propertyId: column, uploadId: id })}`, ...multipart(content));
  const commit = (client: Client, ids: string[], column = propertyId, url = rowPath) => client.patch(url, { fileUploads: { propertyId: column, ids } });
  return {
    dataDir,
    scratch,
    server,
    start,
    owner,
    ownerId,
    editor,
    workspaceId,
    row,
    rowId,
    rowPath,
    pagePath,
    databasePath,
    property,
    propertyId,
    grant,
    prepare,
    commit,
  };
}

it("keeps prepared bytes and metadata outside every reader surface while preserving published files", async () => {
  const f = await fixture();
  const stored = ok(await f.owner.post(`${f.pagePath}/attachments`, ...multipart(Buffer.from("legacy bytes"), "legacy.txt"))).attachment;
  const legacyCell = { id: stored.id, name: stored.filename };
  ok(await f.owner.patch(f.rowPath, { values: { [f.propertyId]: [legacyCell] } }));
  const anon = new Client(f.server);
  const guest = await inviteUser(f.server, f.owner, { name: "Guest", email: "guest@example.test", password: "fixture-password" });
  f.server.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
  const guestId = (await guest.get("/api/auth/me")).json().user.id;
  await f.grant("viewer", guestId);
  const { link } = ok(await f.owner.put(`${f.pagePath}/public-link`, {}));
  const publicPath = `/api/public/${link.token}`;
  const device = bearer((await signInDevice(anon, f.owner)).access_token);
  const incarnation = mobileGeneration(f.server.db);
  const mobile = (name: string, params: Record<string, string>) =>
    anon.request("GET", `/api/mobile/v1/assets/${name}?${new URLSearchParams({ incarnation, ...params })}`, undefined, device);
  const cursor = () => f.server.db.$client.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get();
  const before = cursor();
  const id = uploadId();
  expect(ok(await f.prepare(f.editor, id))).toEqual({ fileUpload: { id } });
  const stage = f.server.db.select().from(fileCellUploads).get()!;
  expect(cursor()).toBe(before);
  expect(
    f.server.db
      .select()
      .from(attachments)
      .all()
      .map(({ id }) => id),
  ).toEqual([stored.id]);
  const premature = await f.editor.patch(f.rowPath, { values: { [f.propertyId]: [{ id: stage.attachmentId, name: filename }] } });
  expect(premature.json().error).toBe("unknown_file");
  await f.grant("viewer");
  expect((await f.commit(f.editor, [id])).statusCode).toBe(404);
  for (const client of [f.owner, f.editor, guest]) {
    expect((await client.get(`/api/attachments/${stage.attachmentId}`)).statusCode).toBe(404);
    expect((await client.get(`/api/attachments/${stage.attachmentId}/info`)).statusCode).toBe(404);
    expect((await client.get(stored.url)).body).toBe("legacy bytes");
    const zip = await client.get(`${f.pagePath}/export`);
    expect(zip.statusCode).toBe(200);
    const entries = await zipContents(zip.rawPayload);
    expect([...entries.values()].some((value) => value.equals(Buffer.from("legacy bytes")))).toBe(true);
    expect([...entries.values()].some((value) => value.includes(bytes) || value.includes(filename))).toBe(false);
    expect([...entries.keys()].some((name) => name.includes(filename))).toBe(false);
  }
  expect(ok(await anon.get(`${publicPath}/pages/${f.rowId}`)).page.row.values[f.propertyId]).toEqual([legacyCell]);
  expect((await anon.get(`${publicPath}/attachments/${stage.attachmentId}`)).statusCode).toBe(404);
  expect((await anon.get(`${publicPath}/attachments/${stored.id}`)).body).toBe("legacy bytes");
  expect(ok(await mobile("manifest", { pageId: f.rowId })).pages[0].assets.map(({ id }: { id: string }) => id)).toEqual([stored.id]);
  expect((await mobile("download", { id: stage.attachmentId })).statusCode).toBe(404);
  expect((await f.owner.get(`${f.databasePath}/export?format=json`)).body).not.toContain(filename);

  const scope = { kind: "account", id: f.ownerId } as const;
  const archive = await captureScopedBackup({ db: f.server.db, dataDir: f.dataDir, flushPendingStores() {} }, scope, f.scratch, {
    scope,
    assertAuthorized() {},
  });
  for (const name of await fs.readdir(archive.directory)) {
    const data = await fs.readFile(path.join(archive.directory, name));
    if (name.endsWith(".zip")) {
      const entries = await zipContents(data);
      expect([...entries.keys()].join("\n")).not.toContain(filename);
      expect([...entries.values()].some((value) => value.includes(bytes) || value.includes(filename))).toBe(false);
    } else {
      expect(data.includes(filename)).toBe(false);
    }
  }
  const backup = await f.owner.get("/api/admin/backup");
  expect(backup.statusCode).toBe(200);
  const entries = await zipContents(backup.rawPayload);
  expect(entries.get(`uploads/${stored.id}`)).toEqual(Buffer.from("legacy bytes"));
  expect(entries.has(`uploads/${stage.attachmentId}`)).toBe(false);
  expect(entries.get("nibloft.db")?.includes(filename)).toBe(false);

  await f.grant("editor");
  expect(ok(await f.commit(f.editor, [id])).row.values[f.propertyId]).toEqual([legacyCell, { id: stage.attachmentId, name: filename }]);
  expect((await mobile("download", { id: stage.attachmentId })).rawPayload).toEqual(bytes);
  expect(cursor()).not.toBe(before);
});

it("binds the actor and exact cell, rolls back a failed edit, and replays across a server restart", async () => {
  const f = await fixture();
  const secondColumn = await f.property("Other files");
  const secondRow = await f.row();
  const unrelated = `${f.databasePath}/rows/${secondRow}`;
  ok(await f.owner.put(`/api/pages/${secondRow}/shares`, { userId: await f.editor.id(), role: "editor" }));
  const id = uploadId();
  const editorCookie = f.editor.cookie;
  patchPolicy(f.server.db, instance, 0, { limits: { storageBytes: bytes.length } });
  const account = { kind: "account", id: f.ownerId } as const;
  patchPolicy(f.server.db, account, 0, { limits: { storageBytes: bytes.length } });
  ok(await f.prepare(f.editor, id));
  ok(await f.prepare(f.editor, id));
  expect((await f.prepare(f.editor, id, Buffer.from("different"))).json().error).toBe("id_reused");
  expect((await f.prepare(f.editor, id, bytes, secondColumn)).statusCode).toBe(409);
  expect((await f.prepare(f.editor, uploadId())).json().error).toBe("storage_limit");
  expect((await f.commit(f.owner, [id])).statusCode).toBe(404);
  expect((await f.commit(f.editor, [id], secondColumn)).statusCode).toBe(404);
  expect((await f.commit(f.editor, [id], f.propertyId, unrelated)).statusCode).toBe(404);
  expect(storageUsage(f.server.db, instance)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
  expect(storageUsage(f.server.db, account)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
  f.server.db.$client.exec("CREATE TRIGGER fail_cell_edit BEFORE UPDATE OF props ON pages BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  expect((await f.commit(f.editor, [id])).statusCode).toBe(500);
  f.server.db.$client.exec("DROP TRIGGER fail_cell_edit");
  expect(f.server.db.select().from(attachments).all()).toEqual([]);
  expect(f.server.db.select().from(fileCellUploads).get()?.committed).toBe(false);
  expect(storageUsage(f.server.db, instance)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
  await close();
  const reopened = await f.start();
  await cleanOrphanFiles(reopened.db, f.dataDir);
  const editor = new Client(reopened);
  editor.cookie = editorCookie;
  const stage = reopened.db.select().from(fileCellUploads).get()!;
  expect(await fileStore(f.dataDir).read(stage.attachmentId)).toEqual(bytes);
  ok(await f.prepare(editor, id));
  const committed = ok(await f.commit(editor, [id, id]));
  expect(committed.fileUploadsCommitted).toBe(true);
  expect(committed.row.values[f.propertyId]).toEqual([{ id: stage.attachmentId, name: filename }]);
  expect(ok(await f.commit(editor, [id])).row.values[f.propertyId]).toEqual(committed.row.values[f.propertyId]);
  expect(storageUsage(reopened.db, instance)).toEqual({ reservedBytes: 0, usedBytes: bytes.length });
  expect(storageUsage(reopened.db, account)).toEqual({ reservedBytes: 0, usedBytes: bytes.length });
  expect(reopened.db.select().from(attachments).all()).toHaveLength(1);
  ok(await editor.patch(f.rowPath, { values: { [f.propertyId]: [] } }));
  expect(ok(await f.commit(editor, [id])).row.values[f.propertyId]).toBeNull();
});

describe("a database of an older server", () => {
  let server: Awaited<ReturnType<typeof prepareServer>>;
  let old: ReturnType<typeof openDb>["$client"];

  // Migrating a new file can take seconds on a busy disk, so it isn't part of the test's own time.
  beforeEach(async () => {
    server = await prepareServer();
    const migrations = path.join(import.meta.dirname, "../migrations");
    const previous = path.join(server.root, "migrations");
    const journal = JSON.parse(await fs.readFile(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
    const cutoff = journal.entries.findIndex(({ tag }) => tag === "0083_staged_member_provisioning");
    expect(cutoff).toBeGreaterThanOrEqual(0);
    journal.entries = journal.entries.slice(0, cutoff + 1);
    await fs.mkdir(path.join(previous, "meta"), { recursive: true });
    await fs.writeFile(path.join(previous, "meta/_journal.json"), JSON.stringify(journal));
    addMobileMigrations(previous, journal.entries);
    for (const name of journal.entries.map(({ tag }) => `${tag}.sql`)) await fs.symlink(path.join(migrations, name), path.join(previous, name));
    vi.stubEnv("MIGRATIONS_DIR", previous);
    old = openDb(server.file).$client;
    vi.unstubAllEnvs();
  });

  it("applies migration 0084 over existing published attachments without rewriting them", async () => {
    const { dataDir, file, start } = server;
    // Today's server can't run on this schema, so the published file is written as rows, as a server of that time left them.
    const id = randomUUID();
    const cookie = "file-cell-owner-session";
    const published = [{ id, name: filename }];
    const rowsOf = (client: typeof old) =>
      ["pages", "database_properties", "attachments"].map((table) => client.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    await fileStore(dataDir).putBuffer(id, bytes);
    old.exec(`
      INSERT INTO users (id, name, email, password_hash, role) VALUES ('owner', 'Owner', 'owner@example.test', 'unused', 'admin');
      INSERT INTO workspaces (id, name, kind, created_by) VALUES ('space', 'Space', 'shared', 'owner');
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'owner', 'owner');
      INSERT INTO pages (id, workspace_id, kind, title, created_by) VALUES ('database', 'space', 'database', 'Files', 'owner');
      INSERT INTO database_properties (id, database_id, name, type) VALUES ('files', 'database', 'Files', 'file');
      INSERT INTO pages (id, workspace_id, parent_id, kind, page_type, title, created_by) VALUES ('row', 'space', 'database', 'row', 'document', 'Row', 'owner');
    `);
    old.prepare("INSERT INTO sessions (token_hash, user_id, auth_source, expires_at) VALUES (?, 'owner', 'local', ?)").run(hashToken(cookie), Date.now() + 3_600_000);
    old.prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by) VALUES (?, 'row', ?, 'text/plain', ?, 'owner')").run(id, filename, bytes.length);
    old.prepare("UPDATE pages SET props = ? WHERE id = 'row'").run(JSON.stringify({ files: published }));
    expect(old.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'file_cell_uploads'").get()).toBeUndefined();
    const before = rowsOf(old);
    old.close();

    const migrated = openDb(file);
    expect(rowsOf(migrated.$client)).toEqual(before);
    const upgraded = await start(migrated);
    expect(upgraded.db.select().from(fileCellUploads).all()).toEqual([]);
    expect(storageUsage(upgraded.db, instance)).toEqual({ reservedBytes: 0, usedBytes: bytes.length });
    const owner = new Client(upgraded);
    owner.cookie = `nibloft_session=${cookie}`;
    expect((await owner.get(`/api/attachments/${id}`)).rawPayload).toEqual(bytes);
    expect(ok(await owner.get("/api/databases/database/rows/row")).row.values.files).toEqual(published);
    expect(upgraded.db.$client.pragma("foreign_key_check")).toEqual([]);
  });
});

it("rechecks authorization after object I/O and safely reclaims an expired preparation and its quota", async () => {
  const f = await fixture();
  const id = uploadId(Date.now() - 30 * 24 * 60 * 60_000 + 60_000);
  ok(await f.prepare(f.editor, id));
  const stage = f.server.db.select().from(fileCellUploads).get()!;
  const store = fileStore(f.dataDir);
  const size = store.size.bind(store);
  vi.spyOn(store, "size").mockImplementationOnce(async (object) => {
    await f.grant("viewer");
    return size(object);
  });
  expect((await f.commit(f.editor, [id])).statusCode).toBe(404);
  expect(f.server.db.select().from(attachments).all()).toEqual([]);
  expect(storageUsage(f.server.db, instance).reservedBytes).toBe(bytes.length);
  await f.grant("editor");
  patchPolicy(f.server.db, instance, 0, { limits: { storageBytes: 0 } });
  expect((await f.commit(f.editor, [id])).json().error).toBe("storage_limit");
  vi.spyOn(Date, "now").mockReturnValue(stage.expiresAt);
  await cleanOrphanFiles(f.server.db, f.dataDir);
  expect(await size(stage.attachmentId)).toBeNull();
  expect(storageUsage(f.server.db, instance)).toEqual({ reservedBytes: 0, usedBytes: 0 });
  expect((await f.prepare(f.editor, id)).statusCode).toBe(410);
  expect((await f.commit(f.editor, [id])).statusCode).toBe(410);
});
