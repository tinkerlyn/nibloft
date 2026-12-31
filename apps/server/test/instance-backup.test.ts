import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { cleanDeletedAttachments, insertAttachment } from "../src/attachments.js";
import { openDb } from "../src/db/index.js";
import { commentAttachments } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { captureInstanceBackup, verifyInstanceBackup, withIsolatedInstanceRestore } from "../src/instance-backup.js";
import { S3Client, type S3Settings } from "../src/s3.js";
import { DiskInstance } from "./disk-instance.js";
import { ADMIN, Client, setupAdmin } from "./helpers.js";
import { approveDevice, bearer, exchangeDevice, PATH, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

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

type Bucket = ReturnType<typeof fakeBucket>;
type Artifact = Awaited<ReturnType<typeof captureInstanceBackup>>;

let server: DiskInstance;
let root: string;

beforeEach(async () => {
  server = await DiskInstance.prepare("nibloft-instance-backup-test-");
  root = server.root;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await server?.dispose();
});

async function start(files: S3Settings | null = null) {
  const source = await server.start({ files });
  return { source, admin: await setupAdmin(source) };
}

async function document(app: FastifyInstance, admin: Client, body: Buffer, withDigest = true) {
  const page = await admin.createPage(await admin.personalWorkspace(), "Backup fixture");
  expect((await admin.put(`/api/pages/${page}/content`, { markdown: "Original document" })).statusCode).toBe(200);
  const id = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(id, body, "text/plain");
  insertAttachment(app.db, { id, pageId: page, filename: "fixture.txt", mimeType: "text/plain", size: body.length, sha256: withDigest ? sha256(body) : null });
  return { page, id };
}

/** A capture that should be refused, once it is over. The test then checks the promise it left. */
async function refusedCapture(source: FastifyInstance) {
  const capture = captureInstanceBackup(source, root);
  await capture.catch(() => {});
  return { capture };
}

function whilePinning(change: () => void | Promise<void>) {
  const backup = Database.prototype.backup;
  vi.spyOn(Database.prototype, "backup").mockImplementationOnce(async function (this: Database.Database, ...args) {
    await change();
    return backup.apply(this, args);
  });
}

describe("a bucket instance that changes during its capture", () => {
  const body = Buffer.from("Fixture attachment");
  let bucket: Bucket;
  let source: FastifyInstance;
  let page: string;
  let id: string;
  let oldObject: { versionId: string };
  let session: TokenPair;
  let pending: string | null;
  let originalGeneration: string;
  let artifact: Artifact;

  beforeEach(async () => {
    bucket = fakeBucket();
    let admin: Client;
    ({ source, admin } = await start(bucket.settings));
    ({ page, id } = await document(source, admin, body));
    oldObject = bucket.objects.get(`source/${id}`)!;
    await fs.mkdir(path.join(source.config.dataDir, "plugin-data", "fixture"), { recursive: true });
    await fs.writeFile(path.join(source.config.dataDir, "plugin-data", "fixture", "state.json"), "{}");
    await fileStore(source.config.dataDir).putBuffer("orphan-fixture", Buffer.from("Exclude this object"));
    session = await signInDevice(new Client(source), admin);
    pending = (await approveDevice(admin)).searchParams.get("code");
    originalGeneration = (await admin.get("/api/capabilities")).json().surfaceSync.incarnation;
    whilePinning(async () => {
      expect((await admin.put(`/api/pages/${page}/content`, { markdown: "A later edit" })).statusCode).toBe(200);
      source.db.$client.prepare("DELETE FROM attachments WHERE id = ?").run(id);
      await cleanDeletedAttachments(source.db, source.config.dataDir, [id]);
      expect(bucket.objects.has(`source/${id}`)).toBe(true);
      await document(source, admin, Buffer.from("A later attachment"));
    });
  });

  beforeEach(async () => {
    artifact = await captureInstanceBackup(source, root);
  });

  it("restores a real SQLite instance and verified S3 objects into a disposable namespace", async () => {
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
});

// App startup creates VAPID keys. Remove only the fixture copy to exercise the empty local manifest.
const removeKeys = (source: FastifyInstance) => fs.rm(path.join(source.config.dataDir, "vapid.json"), { force: true });

describe("a folder instance without files", () => {
  let source: FastifyInstance;
  let bare: Artifact;

  beforeEach(async () => {
    ({ source } = await start());
    await removeKeys(source);
  });

  beforeEach(async () => {
    bare = await captureInstanceBackup(source, root);
  });

  it("verifies explicit empty manifests", async () => {
    expect(bare.verification.bucketManifest).toEqual(emptyDigest);
    expect(bare.verification.localFiles).toEqual(emptyDigest);
    await bare.dispose();
    expect(await fs.readdir(root)).toEqual(["source"]);
  });
});

describe("a folder instance with a legacy attachment and a file of a comment", () => {
  const body = Buffer.from("Legacy original");
  const said = Buffer.from("Of a comment");
  let source: FastifyInstance;
  let id: string;
  let commentFile: string;
  let artifact: Artifact;

  beforeEach(async () => {
    let admin: Client;
    ({ source, admin } = await start());
    await removeKeys(source);
    let page: string;
    ({ page, id } = await document(source, admin, body, false));
    commentFile = randomUUID();
    await fileStore(source.config.dataDir).putBuffer(commentFile, said, "text/plain");
    source.db
      .insert(commentAttachments)
      .values({ id: commentFile, pageId: page, filename: "said.txt", mimeType: "text/plain", size: said.length, sha256: sha256(said), createdBy: await admin.id() })
      .run();
    await fileStore(source.config.dataDir).putBuffer("orphan-fixture", Buffer.from("Exclude this file"));
  });

  beforeEach(async () => {
    artifact = await captureInstanceBackup(source, root);
  });

  it("restores both, and refuses the artifact once it is altered", async () => {
    try {
      expect(artifact.verification.bucketManifest).toEqual(emptyDigest);
      expect(artifact.verification.localFiles.count).toBe(2);
      const read = async ({ dataDir }: { dataDir: string }) => {
        expect(await fs.readFile(path.join(dataDir, "uploads", id))).toEqual(body);
        expect(await fs.readFile(path.join(dataDir, "uploads", commentFile))).toEqual(said);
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
});

describe("a file that changes after the SQLite snapshot is pinned", () => {
  let source: FastifyInstance;
  let id: string;
  let capture: Promise<Artifact>;

  beforeEach(async () => {
    let admin: Client;
    ({ source, admin } = await start());
    ({ id } = await document(source, admin, Buffer.from("prior"), false));
    whilePinning(() => fileStore(source.config.dataDir).putBuffer(id, Buffer.from("later")));
  });

  beforeEach(async () => {
    ({ capture } = await refusedCapture(source));
  });

  it("fails closed", async () => {
    await expect(capture).rejects.toMatchObject({ phase: "capture" });
    expect(await fs.readdir(root)).toEqual(["source"]);
    expect(await fileStore(source.config.dataDir).read(id)).toEqual(Buffer.from("later"));
  });
});

describe.each(["missing", "size", "digest", "version", "interrupted"] as const)("a %s bucket object", (fault) => {
  let source: FastifyInstance;
  let capture: Promise<Artifact>;

  beforeEach(async () => {
    const bucket = fakeBucket();
    let admin: Client;
    ({ source, admin } = await start(bucket.settings));
    const { id } = await document(source, admin, Buffer.from("expected"));
    const key = `source/${id}`;
    if (fault === "missing") bucket.objects.delete(key);
    if (fault === "size") bucket.objects.get(key)!.bytes = Buffer.from("short");
    if (fault === "digest") bucket.objects.get(key)!.bytes = Buffer.from("modified");
    if (fault === "version") bucket.faults.wrongVersion = true;
    if (fault === "interrupted") bucket.faults.interrupted = true;
  });

  beforeEach(async () => {
    ({ capture } = await refusedCapture(source));
  });

  it("fails capture and cleans its staging", async () => {
    await expect(capture).rejects.toMatchObject({ phase: "capture" });
    expect(await fs.readdir(root)).toEqual(["source"]);
  });
});

describe("a corrupted restore upload", () => {
  let bucket: Bucket;
  let source: FastifyInstance;
  let id: string;
  let artifact: Artifact;

  beforeEach(async () => {
    bucket = fakeBucket();
    let admin: Client;
    ({ source, admin } = await start(bucket.settings));
    ({ id } = await document(source, admin, Buffer.from("expected")));
  });

  beforeEach(async () => {
    artifact = await captureInstanceBackup(source, root);
  });

  it("is refused, and disposes its own namespace", async () => {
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
});
