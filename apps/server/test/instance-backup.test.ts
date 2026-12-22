import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { cleanDeletedAttachments, insertAttachment } from "../src/attachments.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { fileStore } from "../src/files.js";
import { captureInstanceBackup, verifyInstanceBackup, withIsolatedInstanceRestore } from "../src/instance-backup.js";
import { S3Client, type S3Settings } from "../src/s3.js";
import { ADMIN, Client, setupAdmin } from "./helpers.js";
import { approveDevice, bearer, exchangeDevice, PATH, signInDevice } from "./mobile-session-helpers.js";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const emptyDigest = { count: 0, sha256: sha256("[]") };

function fakeBucket() {
  const settings: S3Settings = {
    endpoint: "https://backup.test",
    bucket: "fixtures",
    prefix: "source/",
    region: "test",
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
    pathStyle: true,
    redirect: false,
  };
  const faults = { interrupted: false, wrongVersion: false, corruptRestore: false };
  const objects = new Map<string, { bytes: Buffer; type: string; versionId: string }>();
  const observed: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== settings.endpoint) throw new Error("Unexpected network request");
    const headers = new Headers(init.headers);
    const id = decodeURIComponent(url.pathname.slice("/fixtures/".length));
    if (url.searchParams.has("list-type")) return new Response("<ListBucketResult/>");
    if (init.method === "PUT") {
      const current = objects.get(id);
      if (id.startsWith("instance-restore-")) {
        expect(headers.get("if-none-match")).toBe("*");
        if (current) return new Response(null, { status: 412 });
      }
      const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      if (faults.corruptRestore && id.startsWith("instance-restore-")) bytes[0] = 0;
      objects.set(id, { bytes, type: headers.get("content-type")!, versionId: randomUUID() });
      return new Response();
    }
    const object = objects.get(id);
    if (!object) return new Response(null, { status: 404 });
    const etag = `"${sha256(object.bytes)}"`;
    const objectHeaders = {
      etag,
      "content-length": String(object.bytes.length),
      "content-type": object.type,
      "x-amz-version-id": object.versionId,
    };
    if (init.method === "HEAD") return new Response(null, { headers: objectHeaders });
    if (init.method !== "GET") throw new Error("Unexpected bucket operation");
    if (url.searchParams.has("versionId")) {
      expect(url.searchParams.get("versionId")).toBe(object.versionId);
      expect(headers.get("if-match")).toBe(etag);
      observed.push(id);
    }
    if (faults.wrongVersion) objectHeaders["x-amz-version-id"] = randomUUID();
    const body = faults.interrupted
      ? new ReadableStream({
          start(controller) {
            controller.enqueue(object.bytes.subarray(0, 1));
          },
          pull(controller) {
            controller.error(new Error("Fixture stream interrupted"));
          },
        })
      : new Uint8Array(object.bytes);
    return new Response(body, { headers: objectHeaders });
  });
  const openBucket = async (prefix: string) => ({
    client: new S3Client({ ...settings, prefix }),
    async dispose() {
      for (const id of objects.keys()) if (id.startsWith(prefix)) objects.delete(id);
    },
  });
  return { settings, objects, openBucket, observed, faults };
}

let root: string;
let app: FastifyInstance | undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-instance-backup-test-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    await app?.close();
    app?.db.$client.close();
  } finally {
    app = undefined;
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function start(files: S3Settings | null = null) {
  const dataDir = path.join(root, "source");
  const config = loadConfig({
    APP_URL: "http://localhost:3000",
    APP_SECRET: "instance-backup-test-fixture",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  app = await buildApp({ db: openDb(path.join(dataDir, "nibloft.db")), config: { ...config, files } });
  const admin = await setupAdmin(app);
  return { source: app, admin };
}

async function document(app: FastifyInstance, admin: Client, body: Buffer, withDigest = true) {
  const page = await admin.createPage(await admin.personalWorkspace(), "Backup fixture");
  expect((await admin.put(`/api/pages/${page}/content`, { markdown: "Original document" })).statusCode).toBe(200);
  const id = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(id, body, "text/plain");
  insertAttachment(app.db, { id, pageId: page, filename: "fixture.txt", mimeType: "text/plain", size: body.length, sha256: withDigest ? sha256(body) : null });
  return { page, id };
}

function whilePinning(change: () => void | Promise<void>) {
  const backup = Database.prototype.backup;
  vi.spyOn(Database.prototype, "backup").mockImplementationOnce(async function (this: Database.Database, ...args) {
    await change();
    return backup.apply(this, args);
  });
}

it("restores a real SQLite instance and verified S3 objects into a disposable namespace", async () => {
  const bucket = fakeBucket();
  const { source, admin } = await start(bucket.settings);
  const body = Buffer.from("Fixture attachment");
  const { page, id } = await document(source, admin, body);
  const oldObject = bucket.objects.get(`source/${id}`)!;
  await fs.mkdir(path.join(source.config.dataDir, "plugin-data", "fixture"), { recursive: true });
  await fs.writeFile(path.join(source.config.dataDir, "plugin-data", "fixture", "state.json"), "{}");
  await fileStore(source.config.dataDir).putBuffer("orphan-fixture", Buffer.from("Exclude this object"));
  const anon = new Client(source);
  const session = await signInDevice(anon, admin);
  const pending = (await approveDevice(admin)).searchParams.get("code");
  const originalGeneration = (await admin.get("/api/capabilities")).json().surfaceSync.incarnation;
  whilePinning(async () => {
    expect((await admin.put(`/api/pages/${page}/content`, { markdown: "A later edit" })).statusCode).toBe(200);
    source.db.$client.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    await cleanDeletedAttachments(source.db, source.config.dataDir, [id]);
    expect(bucket.objects.has(`source/${id}`)).toBe(true);
    await document(source, admin, Buffer.from("A later attachment"));
  });

  const artifact = await captureInstanceBackup(source, root);
  try {
    const { verification, directory } = artifact;
    expect(await verifyInstanceBackup(directory, verification)).toEqual(verification);
    expect(verification.bucketManifest.count).toBe(1);
    expect(verification.localFiles.count).toBeGreaterThan(0);
    expect(new Set([verification.bucketManifest.sha256, verification.database.sha256, verification.localFiles.sha256]).size).toBe(3);
    const manifest = JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8"));
    expect(manifest.bucket).toEqual([{ id, versionId: oldObject.versionId, bytes: body.length, sha256: sha256(body) }]);
    expect(JSON.stringify(verification)).not.toContain(id);

    let result: { generation: string; markdown: string } | undefined;
    const restoredVerification = await withIsolatedInstanceRestore(
      directory,
      verification,
      { scratchRoot: root, openBucket: bucket.openBucket },
      async ({ dataDir, files }) => {
        const db = openDb(path.join(dataDir, "nibloft.db"));
        const restored = await buildApp({ db, config: { ...source.config, dataDir, files } });
        try {
          const operator = new Client(restored);
          const device = new Client(restored);
          const login = await operator.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
          const beforeReset = await device.request("GET", PATH + "/current", undefined, bearer(session.access_token));
          const reset = await operator.post("/api/admin/settings/revoke-device-sessions");
          const afterReset = await device.request("GET", PATH + "/current", undefined, bearer(session.access_token));
          expect({
            login: login.statusCode,
            beforeReset: beforeReset.statusCode,
            reset: reset.json(),
            afterReset: afterReset.json().error,
            approval: (await exchangeDevice(device, pending)).json().error_reason,
            attachment: (await operator.get(`/api/attachments/${id}`)).rawPayload,
            audit: db.$client.prepare("SELECT details FROM audit_events WHERE action = 'settings.device_sessions_revoked'").pluck().get(),
          }).toEqual({
            login: 200,
            beforeReset: 200,
            reset: { revoked: 1 },
            afterReset: "session_revoked",
            approval: "invalid_code",
            attachment: body,
            audit: '{"revoked":1}',
          });
          expect(await fs.readFile(path.join(dataDir, "plugin-data", "fixture", "state.json"), "utf8")).toBe("{}");
          result = {
            generation: (await operator.get("/api/capabilities")).json().surfaceSync.incarnation,
            markdown: (await operator.get(`/api/pages/${page}/content`)).json().markdown,
          };
        } finally {
          await restored.close();
          db.$client.close();
        }
      },
    );
    expect(restoredVerification).toEqual(verification);
    expect(result?.generation).toMatch(/^[a-f0-9]{32}$/);
    expect(result?.generation).not.toBe(originalGeneration);
    expect(result?.markdown).toContain("Original document");
    expect(bucket.observed).toContain(`source/${id}`);
    expect(bucket.observed.some((key) => key.startsWith("instance-restore-") && key.endsWith(id))).toBe(true);
    expect([...bucket.objects.keys()].every((key) => key.startsWith("source/"))).toBe(true);
  } finally {
    await artifact.dispose();
  }
  expect(await fs.readdir(root)).toEqual(["source"]);
});

it("restores legacy folder attachments and verifies explicit empty manifests", async () => {
  const { source, admin } = await start();
  const empty = await captureInstanceBackup(source, root);
  expect(empty.verification.bucketManifest).toEqual(emptyDigest);
  // App startup creates VAPID keys. Remove only the fixture copy to exercise the empty local manifest.
  await empty.dispose();
  await fs.rm(path.join(source.config.dataDir, "vapid.json"), { force: true });
  const bare = await captureInstanceBackup(source, root);
  expect(bare.verification.localFiles).toEqual(emptyDigest);
  await bare.dispose();

  const body = Buffer.from("Legacy original");
  const { id } = await document(source, admin, body, false);
  await fileStore(source.config.dataDir).putBuffer("orphan-fixture", Buffer.from("Exclude this file"));
  const artifact = await captureInstanceBackup(source, root);
  try {
    expect(artifact.verification.localFiles.count).toBe(1);
    const read = async ({ dataDir }: { dataDir: string }) => {
      expect(await fs.readFile(path.join(dataDir, "uploads", id))).toEqual(body);
    };
    expect(await withIsolatedInstanceRestore(artifact.directory, artifact.verification, { scratchRoot: root }, read)).toEqual(artifact.verification);

    await fs.writeFile(path.join(artifact.directory, "local", "uploads", id), Buffer.alloc(body.length));
    await expect(verifyInstanceBackup(artifact.directory, artifact.verification)).rejects.toMatchObject({ phase: "verify" });
    const drill = vi.fn();
    await expect(withIsolatedInstanceRestore(artifact.directory, artifact.verification, { scratchRoot: root }, drill)).rejects.toMatchObject({
      phase: "restore",
    });
    expect(drill).not.toHaveBeenCalled();
  } finally {
    await artifact.dispose();
  }
  expect(await fs.readdir(root)).toEqual(["source"]);
});

it("fails closed if a file changes after the SQLite snapshot is pinned", async () => {
  const { source, admin } = await start();
  const { id } = await document(source, admin, Buffer.from("prior"), false);
  whilePinning(() => fileStore(source.config.dataDir).putBuffer(id, Buffer.from("later")));
  await expect(captureInstanceBackup(source, root)).rejects.toMatchObject({ phase: "capture" });
  expect(await fs.readdir(root)).toEqual(["source"]);
  expect(await fileStore(source.config.dataDir).read(id)).toEqual(Buffer.from("later"));
});

it.each(["missing", "size", "digest", "version", "interrupted"] as const)("fails capture for a %s bucket object and cleans its staging", async (fault) => {
  const bucket = fakeBucket();
  const { source, admin } = await start(bucket.settings);
  const { id } = await document(source, admin, Buffer.from("expected"));
  const key = `source/${id}`;
  if (fault === "missing") bucket.objects.delete(key);
  if (fault === "size") bucket.objects.get(key)!.bytes = Buffer.from("short");
  if (fault === "digest") bucket.objects.get(key)!.bytes = Buffer.from("modified");
  if (fault === "version") bucket.faults.wrongVersion = true;
  if (fault === "interrupted") bucket.faults.interrupted = true;
  await expect(captureInstanceBackup(source, root)).rejects.toMatchObject({ phase: "capture" });
  expect(await fs.readdir(root)).toEqual(["source"]);
});

it("refuses a corrupted restore upload and disposes its own namespace", async () => {
  const bucket = fakeBucket();
  const { source, admin } = await start(bucket.settings);
  const { id } = await document(source, admin, Buffer.from("expected"));
  const artifact = await captureInstanceBackup(source, root);
  try {
    bucket.faults.corruptRestore = true;
    const drill = vi.fn();
    await expect(
      withIsolatedInstanceRestore(artifact.directory, artifact.verification, { scratchRoot: root, openBucket: bucket.openBucket }, drill),
    ).rejects.toMatchObject({ phase: "restore" });
    expect(drill).not.toHaveBeenCalled();
    expect([...bucket.objects.keys()]).toEqual([`source/${id}`]);
  } finally {
    await artifact.dispose();
  }
  expect(await fs.readdir(root)).toEqual(["source"]);
});
