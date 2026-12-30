import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { MOBILE_ASSET_MANIFEST_BATCH_MAX, mobileAssetFinalizeResponse, mobileAssetManifestResponse, mobileAssetStageResponse, type MobileAssetStageInput } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { attachments, auditEvents, databaseProperties, filePageBodies, pages } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { CHUNK_BYTES } from "../src/mobile/assets/stages.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { catalogGuest, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import * as documentTools from "../src/document-tools.js";
import { pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { fakeS3Env, startFakeS3 } from "./s3-fake.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PATH = "/api/mobile/v1/assets";
const PDF = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function requestId(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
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

function problem(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(error);
}

async function setup(env: Record<string, string> = {}) {
  const server = (app = await makeApp(undefined, { MAX_UPLOAD_MB: "1", ...env }));
  const owner = await setupAdmin(server);
  const anon = new Client(server);
  const workspaceId = await owner.personalWorkspace();
  const pageId = await owner.createPage(workspaceId, "Assets");
  const headers = await device(owner);
  const incarnation = mobileGeneration(server.db);
  const store = fileStore(server.config.dataDir);
  const query = (fields: Record<string, string | number>) =>
    new URLSearchParams(Object.entries({ incarnation, ...fields }).map(([key, value]) => [key, String(value)])).toString();

  async function device(browser: Client) {
    return bearer((await signInDevice(anon, browser)).access_token);
  }

  async function seed(pageId: string, bytes: Buffer, overrides: Partial<typeof attachments.$inferInsert> = {}) {
    const id = randomUUID();
    const row = { id, pageId, filename: "file.bin", mimeType: "application/octet-stream", size: bytes.length, sha256: null, ...overrides };
    await store.putBuffer(row.id, bytes, row.mimeType);
    server.db.insert(attachments).values(row).run();
    return { ...row, url: `/api/attachments/${row.id}` };
  }

  function manifest(pageId: string, credentials = headers, after?: string) {
    return anon.request("GET", `${PATH}/manifest?${query({ pageId, ...(after ? { after } : {}) })}`, undefined, credentials);
  }

  async function start(bytes: Buffer, overrides: Partial<MobileAssetStageInput> = {}, credentials = headers) {
    const input: MobileAssetStageInput = {
      incarnation,
      requestId: requestId(),
      target: { kind: "attachment", pageId },
      filename: "a.pdf",
      mediaType: "application/pdf",
      size: bytes.length,
      sha256: sha(bytes),
      ...overrides,
    };
    return { input, response: await anon.post(`${PATH}/uploads`, input, credentials) };
  }

  function status(stageId: string, credentials = headers) {
    return anon.request("GET", `${PATH}/uploads?${query({ stageId })}`, undefined, credentials);
  }

  function chunk(stageId: string, offset: number, bytes: Buffer, credentials = headers) {
    return anon.request("PATCH", `${PATH}/uploads?${query({ stageId, offset })}`, bytes, { ...credentials, "content-type": "application/octet-stream" });
  }

  function finalize(stageId: string, id = requestId(), credentials = headers) {
    return anon.post(`${PATH}/uploads/finalize`, { incarnation, stageId, requestId: id }, credentials);
  }

  return { server, owner, anon, headers, pageId, workspaceId, incarnation, store, seed, manifest, start, status, chunk, finalize, query, device };
}

function stage(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(201);
  return mobileAssetStageResponse.parse(response.json());
}

it("lists only referenced and readable files, hashes legacy bytes once, and includes File bodies, covers, icons and Files cells", async () => {
  const f = await setup();
  const hidden = await f.owner.createPage(f.workspaceId, "Hidden");
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const guestHeaders = await f.device(guest);
  const bytes = Buffer.from("legacy bytes");
  const image = await f.seed(f.pageId, bytes, { mimeType: "image/png" });
  const docFile = await f.seed(f.pageId, Buffer.from("file"), { mimeType: "text/plain" });
  const cover = await f.seed(f.pageId, Buffer.from("cover"), { mimeType: "image/jpeg" });
  const icon = await f.seed(f.pageId, Buffer.from("icon"), { mimeType: "image/gif" });
  const secret = await f.seed(hidden, Buffer.from("secret"));
  const unused = await f.seed(f.pageId, Buffer.from("unused"));
  const missing = randomUUID();
  await f.owner.patch(`/api/pages/${f.pageId}`, { cover: cover.url, icon: icon.url });
  f.server.db
    .update(pages)
    .set({
      contentJson: {
        type: "doc",
        content: [
          { type: "image", attrs: { src: `${image.url}?w=640` } },
          { type: "fileAttachment", attrs: { url: docFile.url } },
          { type: "fileAttachment", attrs: { url: secret.url } },
          { type: "fileAttachment", attrs: { url: `https://outside.example${unused.url}` } },
          { type: "image", attrs: { src: `/api/attachments/${missing}` } },
          { type: "paragraph", content: [{ type: "text", text: "File", marks: [{ type: "link", attrs: { href: image.url } }] }] },
        ],
      },
    })
    .where(eq(pages.id, f.pageId))
    .run();
  const database = ok(await f.owner.post("/api/databases", { workspaceId: f.workspaceId, parentId: f.pageId, title: "Catalog" })).database.id;
  const row = randomUUID();
  f.server.db.insert(pages).values({ id: row, workspaceId: f.workspaceId, parentId: database, kind: "row", pageType: "file", title: "PDF" }).run();
  const rowFile = await f.seed(row, PDF, { mimeType: "application/pdf", sha256: sha(PDF) });
  const cellFile = await f.seed(row, Buffer.from("file in cell"));
  const fileColumn = randomUUID();
  const textColumn = randomUUID();
  f.server.db
    .insert(databaseProperties)
    .values([
      { id: fileColumn, databaseId: database, type: "file", name: "Files" },
      { id: textColumn, databaseId: database, type: "text", name: "Text" },
    ])
    .run();
  f.server.db
    .update(pages)
    .set({
      props: { [fileColumn]: [{ id: cellFile.id, name: "File" }], [textColumn]: [{ id: unused.id, name: "Mis-typed value" }] },
    })
    .where(eq(pages.id, row))
    .run();
  f.server.db.insert(filePageBodies).values({ pageId: row, attachmentId: rowFile.id }).run();
  f.server.db
    .insert(pages)
    .values({
      id: randomUUID(),
      workspaceId: f.workspaceId,
      parentId: database,
      kind: "row",
      title: "Removed row",
      deletedAt: new Date(),
      props: { [fileColumn]: [{ id: unused.id, name: "File in a removed row" }] },
    })
    .run();

  const first = mobileAssetManifestResponse.parse(
    ok(
      await f.anon.post(
        `${PATH}/manifest`,
        {
          incarnation: f.incarnation,
          pages: [f.pageId, hidden, "missing-page", row, database].map((pageId) => ({ pageId })),
        },
        guestHeaders,
      ),
    ),
  );
  expect(first.pages.map((page) => ("assets" in page ? page.assets.map((asset) => asset.id) : page.error))).toEqual([
    [image.id, docFile.id, cover.id, icon.id].sort(),
    "not_found",
    "not_found",
    [cellFile.id, rowFile.id].sort(),
    [cellFile.id],
  ]);
  const manifest = first.pages[0]!;
  if (!("assets" in manifest)) throw new Error("Missing file manifest");
  expect(manifest.assets.find((asset) => asset.id === image.id)).toMatchObject({
    size: bytes.length,
    sha256: sha(bytes),
    mediaType: "image/png",
    downloadUrl: `${PATH}/download?id=${image.id}&incarnation=${f.incarnation}`,
  });
  expect(f.server.db.select().from(attachments).where(eq(attachments.id, image.id)).get()?.sha256).toBe(sha(bytes));
  expect(f.server.db.select().from(attachments).where(eq(attachments.id, unused.id)).get()?.sha256).toBeNull();
  const open = vi.spyOn(f.store, "open");
  expect(ok(await f.manifest(f.pageId, guestHeaders))).toEqual({ incarnation: f.incarnation, pages: [manifest] });
  expect(open).not.toHaveBeenCalled();
  expect(ok(await f.manifest(f.pageId)).pages[0].assets.map((asset: { id: string }) => asset.id)).toContain(secret.id);
});

it("paginates a page without duplicates and caps manifest batch size and request bodies", async () => {
  const f = await setup();
  const files = await Promise.all(Array.from({ length: 34 }, () => f.seed(f.pageId, Buffer.alloc(0), { sha256: sha(Buffer.alloc(0)) })));
  f.server.db
    .update(pages)
    .set({ contentJson: { type: "doc", content: files.map((file) => ({ type: "image", attrs: { src: file.url } })) } })
    .where(eq(pages.id, f.pageId))
    .run();
  const first = ok(await f.manifest(f.pageId)).pages[0];
  const second = ok(await f.manifest(f.pageId, f.headers, first.nextAfter)).pages[0];
  expect(first.assets).toHaveLength(32);
  expect(second.assets).toHaveLength(2);
  expect(second.nextAfter).toBeNull();
  expect([...first.assets, ...second.assets].map((file) => file.id)).toEqual(files.map((file) => file.id).sort());
  problem(await f.anon.post(`${PATH}/manifest`, { incarnation: f.incarnation, pages: Array(MOBILE_ASSET_MANIFEST_BATCH_MAX + 1).fill({ pageId: f.pageId }) }, f.headers), 400, "invalid_input");
  problem(await f.anon.post(`${PATH}/manifest`, { junk: "x".repeat(4097) }, f.headers), 413, "payload_too_large");
});

it("reserves declared mobile upload bytes at start and converts them to committed usage once", async () => {
  const f = await setup();
  const scope = { kind: "instance" } as const;
  patchPolicy(f.server.db, scope, 0, { limits: { storageBytes: PDF.length } });
  const { stageId } = stage((await f.start(PDF)).response);
  expect(storageUsage(f.server.db, scope)).toEqual({ usedBytes: 0, reservedBytes: PDF.length });
  problem((await f.start(Buffer.of(0))).response, 413, "storage_limit");
  ok(await f.chunk(stageId, 0, PDF));
  const id = requestId();
  const finalized = ok(await f.finalize(stageId, id));
  expect(ok(await f.finalize(stageId, id))).toEqual(finalized);
  expect(storageUsage(f.server.db, scope)).toEqual({ usedBytes: PDF.length, reservedBytes: 0 });
});

it.each(["folder", "s3"])("resumes verified uploads and downloads with the %s store and replays publication once", async (backend) => {
  const s3 = backend === "s3" ? await startFakeS3() : null;
  try {
    const f = await setup(s3 ? fakeS3Env(s3, { FILES_S3_REDIRECT: "true" }) : {});
    const opened = await f.start(PDF, { filename: "path/bad\n.pdf", mediaType: "text/html" });
    const first = stage(opened.response);
    expect(stage(await f.anon.post(`${PATH}/uploads`, opened.input, f.headers))).toEqual(first);
    problem(await f.anon.post(`${PATH}/uploads`, { ...opened.input, filename: "changed" }, f.headers), 409, "id_reused");
    const split = 100;
    const prefix = PDF.subarray(0, split);
    const rest = PDF.subarray(split);
    expect(ok(await f.chunk(first.stageId, 0, prefix)).offset).toBe(split);
    expect(ok(await f.status(first.stageId)).offset).toBe(split);
    expect(ok(await f.chunk(first.stageId, 0, prefix)).offset).toBe(split);
    for (const [offset, bytes] of [
      [0, Buffer.alloc(split)],
      [split - 1, PDF.subarray(split - 1)],
      [split + 1, rest],
    ] as const) {
      const wrong = await f.chunk(first.stageId, offset, bytes);
      problem(wrong, 409, "asset_upload_offset");
      expect(wrong.json().offset).toBe(split);
    }
    problem(await f.chunk(first.stageId, split, Buffer.concat([rest, Buffer.of(0)])), 413, "payload_too_large");
    expect(ok(await f.chunk(first.stageId, split, rest)).offset).toBe(PDF.length);

    const finalizeId = requestId();
    const before = f.server.db.get<{ seq: string }>(sql`SELECT seq FROM mobile_catalog_clock`)!.seq;
    const result = mobileAssetFinalizeResponse.parse(ok(await f.finalize(first.stageId, finalizeId)));
    expect(ok(await f.finalize(first.stageId, finalizeId))).toEqual(result);
    expect(Number(f.server.db.get<{ seq: string }>(sql`SELECT seq FROM mobile_catalog_clock`)!.seq)).toBeGreaterThan(Number(before));
    problem(await f.finalize(randomUUID(), finalizeId), 409, "id_reused");
    problem(await f.finalize(first.stageId), 404, "not_found");
    problem(await f.status(first.stageId), 404, "not_found");
    expect(f.server.db.select().from(attachments).where(eq(attachments.pageId, f.pageId)).all()).toHaveLength(1);
    expect(await fs.readdir(path.join(f.server.config.dataDir, ".mobile-stages"))).toEqual([]);

    const url = result.asset.downloadUrl;
    expect(url).not.toContain("token");
    const request = (extra: Record<string, string> = {}) => f.anon.request("GET", url, undefined, { ...f.headers, ...extra });
    const firstBytes = await request({ range: "bytes=0-99" });
    expect(firstBytes.statusCode).toBe(206);
    expect(firstBytes.headers).toMatchObject({
      "content-range": `bytes 0-99/${PDF.length}`,
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      etag: `"sha256-${sha(PDF)}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "content-disposition": "attachment; filename*=UTF-8''path_bad_.pdf",
    });
    const etag = String(firstBytes.headers.etag);
    const lastBytes = await request({ range: "bytes=100-", "if-range": etag });
    expect(lastBytes.statusCode).toBe(206);
    expect(sha(Buffer.concat([firstBytes.rawPayload, lastBytes.rawPayload]))).toBe(result.asset.sha256);
    const changed = await request({ range: "bytes=100-", "if-range": '"other"' });
    expect(changed.statusCode).toBe(200);
    expect(changed.rawPayload).toEqual(PDF);
    const suffix = await request({ range: "bytes=-5", "if-range": etag });
    expect(suffix.rawPayload).toEqual(PDF.subarray(-5));
    const unsatisfiable = await request({ range: `bytes=${PDF.length}-` });
    expect(unsatisfiable.statusCode).toBe(416);
    expect(unsatisfiable.headers["content-range"]).toBe(`bytes */${PDF.length}`);
    expect(result.asset.sha256).toBe(sha(PDF));
    expect((await f.owner.get(`/api/attachments/${result.asset.id}`)).statusCode).toBe(s3 ? 302 : 200);
  } finally {
    await s3?.close();
  }
});

it.each(["size", "digest"])("discards a stage on a %s mismatch and replays the refusal", async (failure) => {
  const f = await setup();
  const opened = stage((await f.start(PDF, failure === "digest" ? { sha256: "0".repeat(64) } : {})).response);
  ok(await f.chunk(opened.stageId, 0, PDF));
  if (failure === "size") await fs.appendFile(path.join(f.server.config.dataDir, ".mobile-stages", `${opened.stageId}.part`), Buffer.of(0));
  const id = requestId();
  const refused = await f.finalize(opened.stageId, id);
  problem(refused, 422, "asset_upload_mismatch");
  expect((await f.finalize(opened.stageId, id)).body).toBe(refused.body);
  problem(await f.status(opened.stageId), 404, "not_found");
  expect(f.server.db.select().from(attachments).all()).toEqual([]);
  expect(storageUsage(f.server.db, { kind: "instance" })).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(await fs.readdir(path.join(f.server.config.dataDir, ".mobile-stages"))).toEqual([]);
});

it("discards an upload when a grant is lost during object publication and denies further downloads", async () => {
  const f = await setup();
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const userId = await guest.id();
  ok(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId, role: "editor" }));
  const headers = await f.device(guest);
  const old = await f.seed(f.pageId, PDF, { sha256: sha(PDF) });
  const oldUrl = `${PATH}/download?${f.query({ id: old.id })}`;
  expect((await f.anon.request("GET", oldUrl, undefined, headers)).statusCode).toBe(200);
  const replica = await snapshot(f.anon, headers);
  const opened = stage((await f.start(PDF, {}, headers)).response);
  ok(await f.chunk(opened.stageId, 0, PDF, headers));

  const putFile = f.store.putFile.bind(f.store);
  const put = vi.spyOn(f.store, "putFile").mockImplementation(async (...args) => {
    const size = await putFile(...args);
    ok(await f.owner.delete(`/api/pages/${f.pageId}/shares/${userId}`));
    return size;
  });
  const id = requestId();
  problem(await f.finalize(opened.stageId, id, headers), 404, "not_found");
  expect(put).toHaveBeenCalledOnce();
  problem(await f.finalize(opened.stageId, id, headers), 404, "not_found");
  expect(put).toHaveBeenCalledOnce();
  expect(await f.store.size(put.mock.calls[0]![0])).toBeNull();
  expect(
    f.server.db
      .select()
      .from(attachments)
      .all()
      .map(({ id }) => id),
  ).toEqual([old.id]);
  expect(await fs.readdir(path.join(f.server.config.dataDir, ".mobile-stages"))).toEqual([]);
  problem(await f.anon.request("GET", oldUrl, undefined, headers), 404, "not_found");
  const changed = await pull(f.anon, headers, replica, () => 10);
  expect(changed.entries.some((entry) => entry.type === "page" && entry.id === f.pageId)).toBe(false);
  expect(changed.changes.some((change) => change.type === "remove")).toBe(true);
});

it("creates a File page once through the browser PDF service and reports it through S05", async () => {
  const f = await setup();
  ok(await f.owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const replica = await snapshot(f.anon, f.headers);
  const target = { kind: "filePage", destination: { workspaceId: f.workspaceId, parentId: f.pageId } } as const;
  const opened = stage((await f.start(PDF, { target })).response);
  ok(await f.chunk(opened.stageId, 0, PDF));
  const id = requestId();
  const replies = await Promise.all([f.finalize(opened.stageId, id), f.finalize(opened.stageId, id)]);
  const success = replies.find((reply) => reply.statusCode === 200)!;
  const file = mobileAssetFinalizeResponse.parse(ok(success));
  for (const reply of replies) {
    if (reply.statusCode === 409) problem(reply, 409, "asset_upload_busy");
    else expect(ok(reply)).toEqual(file);
  }
  expect(ok(await f.finalize(opened.stageId, id))).toEqual(file);
  expect(f.server.db.select().from(filePageBodies).all()).toEqual([{ pageId: file.pageId, attachmentId: file.asset.id }]);
  expect(f.server.db.select().from(auditEvents).where(eq(auditEvents.action, "page.file_created")).all()).toHaveLength(1);
  const manifest = ok(await f.manifest(file.pageId));
  expect(manifest.pages[0].assets).toEqual([file.asset]);
  expect((await f.owner.get(`/api/attachments/${file.asset.id}`)).rawPayload).toEqual(PDF);
  const changed = await pull(f.anon, f.headers, replica, () => 10);
  expect(changed.entries).toContainEqual(expect.objectContaining({ type: "page", id: file.pageId, pageType: "file" }));

  problem((await f.start(PDF, { target, mediaType: "image/png" })).response, 415, "unsupported_file_type");
  const falsePdf = Buffer.from("This is not a PDF.");
  const invalid = stage((await f.start(falsePdf, { target })).response);
  ok(await f.chunk(invalid.stageId, 0, falsePdf));
  problem(await f.finalize(invalid.stageId), 415, "unsupported_file_type");
  problem(await f.status(invalid.stageId), 404, "not_found");
});

it("enforces upload size, chunk size, stage ownership and per-account count and byte limits", async () => {
  const f = await setup();
  const otherDevice = await f.device(f.owner);
  const payload = Buffer.alloc(CHUNK_BYTES);
  problem((await f.start(payload, { size: CHUNK_BYTES + 1 })).response, 413, "file_too_large");
  const one = stage((await f.start(payload)).response);
  stage((await f.start(payload, {}, otherDevice)).response);
  const overBytes = (await f.start(Buffer.of(0))).response;
  problem(overBytes, 429, "too_many_requests");
  expect(Number(overBytes.headers["retry-after"])).toBeGreaterThan(0);
  problem(await f.status(one.stageId, otherDevice), 404, "not_found");
  problem(await f.chunk(one.stageId, 0, Buffer.of(0), otherDevice), 404, "not_found");
  problem(await f.finalize(one.stageId, requestId(), otherDevice), 404, "not_found");
  problem(await f.chunk(one.stageId, 0, Buffer.alloc(CHUNK_BYTES + 1)), 413, "payload_too_large");
  stage((await f.start(Buffer.alloc(0))).response);
  stage((await f.start(Buffer.alloc(0))).response);
  problem((await f.start(Buffer.alloc(0), {}, otherDevice)).response, 429, "too_many_requests");
  problem(
    await f.anon.request("PATCH", `${PATH}/uploads?${f.query({ stageId: one.stageId, offset: 0 })}`, { not: "bytes" }, f.headers),
    415,
    "unsupported_file_type",
  );
});

it("refuses expired stages, removes their spools, and rejects request IDs outside the receipt window", async () => {
  const f = await setup();
  const badTime = (ms: number) => requestId(Date.now() + ms);
  problem((await f.start(PDF, { requestId: badTime(-31 * 86400_000) })).response, 409, "asset_request_expired");
  problem((await f.start(PDF, { requestId: badTime(6 * 60_000) })).response, 400, "clock_skew");
  const opened = stage((await f.start(PDF)).response);
  ok(await f.chunk(opened.stageId, 0, PDF));
  f.server.db.run(sql`UPDATE mobile_asset_stages SET expires_at = 0`);
  problem(await f.status(opened.stageId), 404, "not_found");
  problem(await f.finalize(opened.stageId), 404, "not_found");
  const directory = path.join(f.server.config.dataDir, ".mobile-stages");
  expect(await fs.readdir(directory)).toEqual([`${opened.stageId}.part`]);
  const restarted = (await import("../src/app.js")).buildApp;
  await f.server.close();
  app = await restarted({ db: f.server.db, config: f.server.config });
  await app.ready();
  expect(await fs.readdir(directory)).toEqual([]);
  expect(f.server.db.get(sql`SELECT 1 FROM mobile_asset_stages`)).toBeUndefined();
});

it("checks restore generation on every route before using a stage, receipt or file", async () => {
  const f = await setup();
  const opened = await f.start(PDF);
  const { stageId } = stage(opened.response);
  ok(await f.chunk(stageId, 0, PDF));
  const finalizeId = requestId();
  const file = mobileAssetFinalizeResponse.parse(ok(await f.finalize(stageId, finalizeId)));
  f.server.db.run(sql`UPDATE sync_instance SET incarnation = '00000000000000000000000000000000' WHERE id = 1`);
  const requests = [
    await f.manifest(f.pageId),
    await f.anon.post(`${PATH}/manifest`, { incarnation: f.incarnation, pages: [{ pageId: f.pageId }] }, f.headers),
    await f.anon.request("GET", file.asset.downloadUrl, undefined, f.headers),
    await f.anon.post(`${PATH}/uploads`, opened.input, f.headers),
    await f.status(stageId),
    await f.chunk(stageId, 0, PDF),
    await f.finalize(stageId, finalizeId),
  ];
  for (const response of requests) problem(response, 409, "mobile_generation_changed");
});

it("advertises both asset operations and rate limits a device session with Retry-After", async () => {
  const f = await setup();
  expect(ok(await f.anon.get("/api/mobile/discovery"))).toMatchObject({
    contractVersion: 4,
    operations: { assets: { manifest: true, resumableUpload: true } },
  });
  for (let i = 0; i < 30; i++) ok(await f.manifest(f.pageId));
  const refused = await f.manifest(f.pageId);
  problem(refused, 429, "too_many_requests");
  expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
  ok(await f.manifest(f.pageId, await f.device(f.owner)));
});

it("rechecks live grants after the attachment store opens the download stream", async () => {
  const f = await setup();
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const guestId = await guest.id();
  const headers = await f.device(guest);
  const file = await f.seed(f.pageId, PDF, { sha256: sha(PDF) });
  const open = f.store.open.bind(f.store);
  const revocation = vi.spyOn(f.store, "open").mockImplementationOnce(async (...args) => {
    const opened = await open(...args);
    ok(await f.owner.delete(`/api/pages/${f.pageId}/shares/${guestId}`));
    return opened;
  });
  const res = await f.anon.request("GET", `${PATH}/download?${f.query({ id: file.id })}`, undefined, { ...headers, range: "bytes=0-8" });
  problem(res, 404, "not_found");
  expect(res.headers.etag).toBeUndefined();
  expect(revocation).toHaveBeenCalledOnce();
});

it("opens files and stages only as browser permissions allow across the role matrix", async () => {
  const f = await setup();
  const { db } = f.server;
  const { Client: Browser, inviteUser } = await import("./helpers.js");
  const { groups, groupMembers, pageGroupPermissions, pagePermissions, users } = await import("../src/db/schema.js");
  const file = await f.seed(f.pageId, PDF, { sha256: sha(PDF) });
  db.update(pages).set({ cover: file.url }).where(eq(pages.id, f.pageId)).run();
  const member = (name: string) => inviteUser(f.server, f.owner, { name, email: `${name}@example.com`, password: "mobile-assets-password" });
  const admin = await member("administrator");
  db.update(users)
    .set({ role: "admin" })
    .where(eq(users.id, await admin.id()))
    .run();
  const outsider = await member("member");
  const viewer = await member("viewer");
  const commenter = await member("commenter");
  const editor = await member("editor");
  for (const [browser, role] of [
    [viewer, "viewer"],
    [commenter, "commenter"],
    [editor, "editor"],
  ] as const) {
    db.insert(pagePermissions)
      .values({ pageId: f.pageId, userId: await browser.id(), role })
      .run();
  }
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const groupGuest = new Browser(f.server);
  const guestEmail = "group-guest@example.com";
  const { url } = ok(await f.owner.post(`/api/pages/${f.pageId}/guests`, { email: guestEmail, role: "viewer" }));
  ok(
    await groupGuest.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
      email: guestEmail,
      name: "Group guest",
      password: "mobile-assets-password",
    }),
  );
  const groupGuestId = await groupGuest.id();
  const groupId = randomUUID();
  db.insert(groups).values({ id: groupId, name: "Direct DB fixture" }).run();
  db.insert(groupMembers).values({ userId: groupGuestId, groupId }).run();
  db.insert(pageGroupPermissions).values({ pageId: f.pageId, groupId, role: "editor" }).run();
  ok(await f.owner.delete(`/api/pages/${f.pageId}/shares/${groupGuestId}`));

  const boundary = "nibloft-asset-test";
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    PDF,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  for (const [name, browser, canRead, canWrite] of [
    ["owner", f.owner, true, true],
    ["administrator", admin, false, false],
    ["member", outsider, false, false],
    ["guest with direct grant", guest, true, false],
    ["guest with group grant", groupGuest, true, true],
    ["viewer", viewer, true, false],
    ["commenter", commenter, true, false],
    ["editor", editor, true, true],
  ] as const) {
    const headers = await f.device(browser);
    const web = await browser.get(file.url);
    const mobile = await f.anon.request("GET", `${PATH}/download?${f.query({ id: file.id })}`, undefined, headers);
    expect(web.statusCode, name).toBe(canRead ? 200 : 404);
    expect(mobile.statusCode, name).toBe(web.statusCode);
    expect((await f.manifest(f.pageId, headers)).statusCode, name).toBe(web.statusCode);
    const webUpload = await browser.post(`/api/pages/${f.pageId}/attachments`, multipart, { "content-type": `multipart/form-data; boundary=${boundary}` });
    const mobileUpload = (await f.start(PDF, {}, headers)).response;
    expect(webUpload.statusCode, name).toBe(canWrite ? 200 : 404);
    expect(mobileUpload.statusCode, name).toBe(canWrite ? 201 : 404);
  }

  const revokedGuest = await signInDevice(f.anon, guest);
  const revoked = bearer(revokedGuest.access_token);
  ok(await f.anon.post("/api/oauth/revoke", { token: revokedGuest.refresh_token, token_type_hint: "refresh_token" }, { "content-type": "application/json" }));
  expect((await guest.get(file.url)).statusCode).toBe(200);
  const fakeStage = randomUUID();
  for (const response of [
    await f.manifest(f.pageId, revoked),
    await f.anon.post(`${PATH}/manifest`, { incarnation: f.incarnation, pages: [{ pageId: f.pageId }] }, revoked),
    await f.anon.request("GET", `${PATH}/download?${f.query({ id: file.id })}`, undefined, revoked),
    (await f.start(PDF, {}, revoked)).response,
    await f.chunk(fakeStage, 0, PDF, revoked),
    await f.status(fakeStage, revoked),
    await f.finalize(fakeStage, requestId(), revoked),
  ])
    problem(response, 401, "session_revoked");
});

it("limits first-read hashing, rejects a corrupt size, and persists the hashes completed before a throttle", async () => {
  const f = await setup();
  const files = [];
  for (let i = 0; i < 9; i++) files.push(await f.seed(f.pageId, Buffer.from("legacy")));
  f.server.db
    .update(pages)
    .set({
      contentJson: { type: "doc", content: files.map(({ url }) => ({ type: "image", attrs: { src: url } })) },
    })
    .where(eq(pages.id, f.pageId))
    .run();
  const refused = await f.manifest(f.pageId);
  problem(refused, 429, "too_many_requests");
  expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
  expect(
    f.server.db
      .select()
      .from(attachments)
      .all()
      .filter((file) => file.sha256),
  ).toHaveLength(8);
  expect(ok(await f.manifest(f.pageId, await f.device(f.owner))).pages[0].assets).toHaveLength(9);

  const corrupt = await f.seed(f.pageId, Buffer.of(0), { size: 2 });
  const result = await f.anon.request("GET", `${PATH}/download?${f.query({ id: corrupt.id })}`, undefined, await f.device(f.owner));
  problem(result, 409, "asset_unavailable");
  expect(f.server.db.select().from(attachments).where(eq(attachments.id, corrupt.id)).get()?.sha256).toBeNull();
});

it("resumes a stage after restart and rotates generation when the database rolls back past an asset publication", async () => {
  const { buildApp } = await import("../src/app.js");
  const { openDb } = await import("../src/db/index.js");
  const { loadConfig } = await import("../src/config.js");
  const { tmpdir } = await import("node:os");
  const root = await fs.mkdtemp(path.join(tmpdir(), "nibloft-asset-restart-"));
  const file = path.join(root, "nibloft.db");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: root,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const reopen = async () => {
    if (app) {
      await app.close();
      app.db.$client.close();
      app = undefined;
    }
    app = await buildApp({ db: openDb(file), config });
    return new Client(app);
  };
  let anon = await reopen();
  const browser = await setupAdmin(app!);
  const pageId = await browser.createPage(await browser.personalWorkspace(), "Persistent upload");
  const headers = bearer((await signInDevice(anon, browser)).access_token);
  const incarnation = mobileGeneration(app!.db);
  const input = {
    incarnation,
    requestId: requestId(),
    target: { kind: "attachment", pageId },
    filename: "fixture.pdf",
    size: PDF.length,
    sha256: sha(PDF),
    mediaType: "application/pdf",
  };
  const { stageId } = stage(await anon.post(`${PATH}/uploads`, input, headers));
  const upload = `${PATH}/uploads?incarnation=${incarnation}&stageId=${stageId}`;
  const chunkHeaders = { ...headers, "content-type": "application/octet-stream" };
  const checkpoint = 12;
  expect(ok(await anon.request("PATCH", `${upload}&offset=0`, PDF.subarray(0, checkpoint), chunkHeaders)).offset).toBe(checkpoint);
  // A crash before the offset commit can leave an unacknowledged disk suffix.
  const stageFile = path.join(root, ".mobile-stages", `${stageId}.part`);
  await fs.appendFile(stageFile, Buffer.concat([PDF, Buffer.of(0)]));
  anon = await reopen();
  expect(ok(await anon.request("GET", upload, undefined, headers)).offset).toBe(checkpoint);
  expect(ok(await anon.request("PATCH", `${upload}&offset=${checkpoint}`, PDF.subarray(checkpoint), chunkHeaders)).offset).toBe(PDF.length);

  const oldDatabase = path.join(root, "before-asset.db");
  await app!.db.$client.backup(oldDatabase);
  const finalize = { incarnation, stageId, requestId: requestId() };
  const asset = mobileAssetFinalizeResponse.parse(ok(await anon.post(`${PATH}/uploads/finalize`, finalize, headers)));
  anon = await reopen();
  expect(ok(await anon.post(`${PATH}/uploads/finalize`, finalize, headers))).toEqual(asset);

  await app!.close();
  app!.db.$client.close();
  app = undefined;
  await fs.copyFile(oldDatabase, file);
  anon = await reopen();
  expect(mobileGeneration(app!.db)).not.toBe(incarnation);
  problem(await anon.request("GET", asset.asset.downloadUrl, undefined, headers), 409, "mobile_generation_changed");
  expect(app!.db.get(sql`SELECT 1 FROM mobile_asset_stages`)).toBeUndefined();
});

it("refuses a stale manifest when its Document references change during a legacy hash", async () => {
  const f = await setup();
  const file = await f.seed(f.pageId, PDF);
  f.server.db.update(pages).set({ cover: file.url }).where(eq(pages.id, f.pageId)).run();
  const open = f.store.open.bind(f.store);
  vi.spyOn(f.store, "open").mockImplementationOnce(async (...args) => {
    const bytes = await open(...args);
    f.server.db.update(pages).set({ cover: null }).where(eq(pages.id, f.pageId)).run();
    return bytes;
  });
  problem(await f.manifest(f.pageId), 409, "asset_manifest_changed");
  expect(ok(await f.manifest(f.pageId)).pages[0].assets).toEqual([]);
});

it("shares the legacy hash pool between accounts and caps the total before opening more objects", async () => {
  const f = await setup();
  const second = await catalogMember(f.server, f.owner, "Second");
  const third = await catalogMember(f.server, f.owner, "Third");
  for (const browser of [second, third]) {
    ok(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId: await browser.id(), role: "viewer" }));
  }
  const altDevice = await f.device(f.owner);
  const secondHeaders = await f.device(second);
  const thirdHeaders = await f.device(third);
  const files = await Promise.all(Array.from({ length: 6 }, () => f.seed(f.pageId, PDF)));
  const [blocking, two, four] = [gate(), gate(), gate()];
  const open = f.store.open.bind(f.store);
  const opened = new Map(files.map(({ id }) => [id, gate()]));
  let count = 0;
  vi.spyOn(f.store, "open").mockImplementation(async (...args) => {
    opened.get(args[0])?.resolve();
    if (++count === 2) two.resolve();
    if (count === 4) four.resolve();
    await blocking.promise;
    return open(...args);
  });
  const download = (index: number, headers = f.headers) => f.anon.request("GET", `${PATH}/download?${f.query({ id: files[index]!.id })}`, undefined, headers);
  const pending = [download(0), download(1)];
  async function refusalBeforeOpen(index: number, headers: typeof f.headers) {
    const reply = download(index, headers);
    const outcome = await Promise.race([reply, opened.get(files[index]!.id)!.promise.then(() => null)]);
    if (!outcome) {
      pending.push(reply);
      throw new Error("A throttled request opened an object");
    }
    problem(outcome, 429, "too_many_requests");
    expect(outcome.headers["retry-after"]).toBe("5");
  }
  try {
    await two.promise;
    await refusalBeforeOpen(2, altDevice);
    pending.push(download(3, secondHeaders), download(4, secondHeaders));
    await four.promise;
    await refusalBeforeOpen(5, thirdHeaders);
    expect(count).toBe(4);
  } finally {
    blocking.resolve();
    expect((await Promise.all(pending)).every((reply) => reply.statusCode === 200)).toBe(true);
  }
}, 60_000);

it("does not commit a truncated store write and retries the same finalize with a new object", async () => {
  const f = await setup();
  const opened = stage((await f.start(PDF)).response);
  ok(await f.chunk(opened.stageId, 0, PDF));
  const corrupted = vi.spyOn(f.store, "putFile").mockImplementationOnce(async (id) => {
    await f.store.putBuffer(id, PDF.subarray(0, -1));
    return PDF.length;
  });
  const id = requestId();
  problem(await f.finalize(opened.stageId, id), 409, "asset_unavailable");
  expect(await f.store.size(corrupted.mock.calls[0]![0])).toBeNull();
  expect(f.server.db.select().from(attachments).all()).toEqual([]);
  expect(ok(await f.status(opened.stageId)).offset).toBe(PDF.length);
  const result = mobileAssetFinalizeResponse.parse(ok(await f.finalize(opened.stageId, id)));
  expect((await f.anon.request("GET", result.asset.downloadUrl, undefined, f.headers)).rawPayload).toEqual(PDF);
  await f.store.putBuffer(result.asset.id, PDF.subarray(0, -1));
  problem(await f.anon.request("GET", result.asset.downloadUrl, undefined, f.headers), 404, "not_found");
  const open = vi.spyOn(f.store, "open");
  for (const range of ["bytes=0-4", `bytes=${PDF.length}-`]) {
    problem(await f.anon.request("GET", result.asset.downloadUrl, undefined, { ...f.headers, range }), 404, "not_found");
  }
  expect(open).not.toHaveBeenCalled();
});

it("reports a missing local spool and removes the failed stage on finalize", async () => {
  const f = await setup();
  const opened = stage((await f.start(PDF)).response);
  ok(await f.chunk(opened.stageId, 0, PDF));
  await fs.unlink(path.join(f.server.config.dataDir, ".mobile-stages", `${opened.stageId}.part`));
  problem(await f.status(opened.stageId), 409, "asset_stage_unavailable");
  problem(await f.finalize(opened.stageId), 409, "asset_stage_unavailable");
  problem(await f.status(opened.stageId), 404, "not_found");
});

it("reports missing and wrong-size legacy originals per asset and isolates a different page's 409 in a batch", async () => {
  const f = await setup();
  const good = await f.seed(f.pageId, Buffer.from("good"));
  const lost = await f.seed(f.pageId, Buffer.from("lost"));
  const corrupt = await f.seed(f.pageId, Buffer.from("corrupt"), { size: 900 });
  await f.store.remove(lost.id);
  f.server.db
    .update(pages)
    .set({
      contentJson: { type: "doc", content: [good, lost, corrupt].map(({ url }) => ({ type: "image", attrs: { src: url } })) },
    })
    .where(eq(pages.id, f.pageId))
    .run();
  const noBody = randomUUID();
  f.server.db.insert(pages).values({ id: noBody, workspaceId: f.workspaceId, pageType: "file", title: "Missing original" }).run();
  const wire = ok(await f.manifest(f.pageId));
  const page = mobileAssetManifestResponse.parse(wire).pages[0]!;
  if (!("assets" in page)) throw new Error("Missing file manifest");
  expect(page.assets.find(({ id }) => id === good.id)).toMatchObject({ sha256: sha(Buffer.from("good")) });
  for (const id of [lost.id, corrupt.id]) {
    const asset = page.assets.find((entry) => entry.id === id);
    expect(asset).toMatchObject({ unavailable: true, reason: "object_unavailable" });
    const raw = wire.pages[0].assets.find((entry: { id: string }) => entry.id === id);
    expect(raw).not.toHaveProperty("sha256");
  }

  const batch = mobileAssetManifestResponse.parse(
    ok(
      await f.anon.post(
        `${PATH}/manifest`,
        {
          incarnation: f.incarnation,
          pages: [{ pageId: noBody }, { pageId: f.pageId }, { pageId: "unknown" }],
        },
        f.headers,
      ),
    ),
  );
  expect(batch.pages).toEqual([
    expect.objectContaining({ pageId: noBody, status: 409, error: "asset_unavailable" }),
    page,
    expect.objectContaining({ pageId: "unknown", status: 404, error: "not_found" }),
  ]);
  expect((await f.owner.get(good.url)).body).toBe("good");
});

it("scans file cells once per database even for repeated entries in a large manifest batch", async () => {
  const f = await setup();
  const database = ok(await f.owner.post("/api/databases", { workspaceId: f.workspaceId, title: "Files" })).database.id;
  const file = await f.seed(database, PDF, { sha256: sha(PDF) });
  const column = randomUUID();
  const { db } = f.server;
  db.insert(databaseProperties).values({ id: column, databaseId: database, type: "file", name: "Files" }).run();
  db.run(sql`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2500)
    INSERT INTO pages (id, workspace_id, parent_id, title, kind, props)
    SELECT 'manifest-test-row-' || i, ${f.workspaceId}, ${database}, 'Row', 'row',
           ${JSON.stringify({ [column]: [{ id: file.id, name: "File" }] })}
    FROM n
  `);
  const queries = vi.spyOn(db.$client, "prepare");
  const queryCount = () => queries.mock.calls.filter(([statement]) => statement.includes("json_each(row.props)")).length;
  expect(ok(await f.manifest(database)).pages[0].assets).toHaveLength(1);
  expect(queryCount()).toBe(1);
  queries.mockClear();
  const batch = ok(
    await f.anon.post(
      `${PATH}/manifest`,
      {
        incarnation: f.incarnation,
        pages: [{ pageId: database }, { pageId: database }],
      },
      f.headers,
    ),
  );
  expect(batch.pages).toHaveLength(2);
  expect(batch.pages[0].assets).toHaveLength(1);
  expect(batch.pages[0]).toEqual(batch.pages[1]);
  expect(queryCount()).toBe(1);
});

it("HEAD uses the download headers and live authorization without opening a stored stream", async () => {
  const f = await setup();
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const headers = await f.device(guest);
  // This binary fixture is already classified so the background extractor cannot size it during HEAD.
  const file = await f.seed(f.pageId, PDF, { sha256: sha(PDF), textStatus: "unsupported" });
  const url = `${PATH}/download?${f.query({ id: file.id })}`;
  const ranged = { ...headers, range: "bytes=0-4", "if-range": `"sha256-${sha(PDF)}"` };
  const get = await f.anon.request("GET", url, undefined, ranged);
  const open = vi.spyOn(f.store, "open");
  const full = await f.anon.request("HEAD", url, undefined, headers);
  expect(full.statusCode).toBe(200);
  expect(full.body).toBe("");
  expect(full.headers["content-length"]).toBe(String(file.size));
  expect(full.headers.etag).toBe(`"sha256-${sha(PDF)}"`);

  const head = await f.anon.request("HEAD", url, undefined, ranged);
  expect(head.statusCode).toBe(206);
  expect(head.body).toBe("");
  for (const key of ["etag", "content-length", "content-range", "content-type", "content-disposition", "x-content-type-options", "cache-control"]) {
    expect(head.headers[key], key).toBe(get.headers[key]);
  }
  const guestId = await guest.id();
  const size = f.store.size.bind(f.store);
  const revokeDuringSize = vi.spyOn(f.store, "size").mockImplementationOnce(async (id) => {
    const storedSize = await size(id);
    ok(await f.owner.delete(`/api/pages/${f.pageId}/shares/${guestId}`));
    return storedSize;
  });
  const revoked = await f.anon.request("HEAD", url, undefined, headers);
  expect(revoked.statusCode).toBe(404);
  expect(revoked.headers.etag).toBeUndefined();
  expect(revokeDuringSize).toHaveBeenCalledOnce();
  expect(revokeDuringSize).toHaveBeenCalledWith(file.id);
  expect(open).not.toHaveBeenCalled();
  expect((await f.anon.request("HEAD", url, undefined, ranged)).statusCode).toBe(404);
  expect((await f.owner.request("HEAD", url)).statusCode).toBe(401);
});

it("keeps an incomplete stage, retries the same finalize, and replays its start as complete", async () => {
  const f = await setup();
  const started = await f.start(PDF);
  const { stageId } = stage(started.response);
  const finalizeId = requestId();
  ok(await f.chunk(stageId, 0, PDF.subarray(0, 7)));
  const early = await f.finalize(stageId, finalizeId);
  problem(early, 409, "asset_upload_incomplete");
  expect(early.json().offset).toBe(7);
  expect(ok(await f.status(stageId)).offset).toBe(7);
  expect(f.server.db.get(sql`SELECT 1 FROM mobile_command_receipts WHERE command_id = ${`assets:${finalizeId}`}`)).toBeUndefined();
  ok(await f.chunk(stageId, 7, PDF.subarray(7)));
  const result = mobileAssetFinalizeResponse.parse(ok(await f.finalize(stageId, finalizeId)));
  expect(ok(await f.anon.post(`${PATH}/uploads`, started.input, f.headers))).toEqual({ status: "complete", result });
  expect(ok(await f.finalize(stageId, finalizeId))).toEqual(result);
});

it.each([
  ["a timed out inspection", { code: null, signal: "SIGKILL", killed: true, stderr: Buffer.from("Syntax Error: incomplete inspection") }],
  ["a tool failure", { code: 99, stderr: Buffer.from("pdfinfo: internal error") }],
] as const)("keeps a valid staged PDF after %s and retries the same finalize", async (_scenario, failure) => {
  const f = await setup();
  ok(await f.owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const target = { kind: "filePage", destination: { workspaceId: f.workspaceId, parentId: f.pageId } } as const;
  const { stageId } = stage((await f.start(PDF, { target })).response);
  ok(await f.chunk(stageId, 0, PDF));
  const inspect = vi.spyOn(documentTools, "inspectPdf").mockRejectedValueOnce(Object.assign(new Error("PDF inspection failed"), failure));
  const id = requestId();
  const unavailable = await f.finalize(stageId, id);
  problem(unavailable, 503, "pdf_validation_unavailable");
  expect(Number(unavailable.headers["retry-after"])).toBeGreaterThan(0);
  expect(ok(await f.status(stageId)).offset).toBe(PDF.length);
  expect(f.server.db.get(sql`SELECT 1 FROM mobile_command_receipts WHERE command_id = ${`assets:${id}`}`)).toBeUndefined();
  inspect.mockRestore();
  const result = mobileAssetFinalizeResponse.parse(ok(await f.finalize(stageId, id)));
  expect(result.asset.sha256).toBe(sha(PDF));
});

it("serializes writes to one stage while a second stage can finish during its disk flush", async () => {
  const f = await setup();
  const first = stage((await f.start(PDF)).response);
  const second = stage((await f.start(PDF)).response);
  const [flushing, release] = [gate(), gate()];
  const open = fs.open.bind(fs);
  const spool = path.join(f.server.config.dataDir, ".mobile-stages", `${first.stageId}.part`);
  let paused = false;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === spool && args[1] === "r+" && !paused) {
      paused = true;
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
        await sync();
        flushing.resolve();
        await release.promise;
      });
    }
    return handle;
  });
  const progress = f.chunk(first.stageId, 0, PDF);
  try {
    expect(await Promise.race([flushing.promise.then(() => true), progress.then(() => false)])).toBe(true);
    expect(ok(await f.status(first.stageId)).offset).toBe(0);
    problem(await f.chunk(first.stageId, 0, PDF), 409, "asset_upload_busy");
    expect(ok(await f.chunk(second.stageId, 0, PDF)).offset).toBe(PDF.length);
  } finally {
    release.resolve();
    expect(ok(await progress).offset).toBe(PDF.length);
  }
  expect(ok(await f.chunk(first.stageId, 0, PDF)).offset).toBe(PDF.length);
}, 60_000);

it("cleans an unexpired stage and its spool after the owning session expires", async () => {
  const f = await setup();
  const { stageId } = stage((await f.start(PDF)).response);
  ok(await f.chunk(stageId, 0, PDF));
  const directory = path.join(f.server.config.dataDir, ".mobile-stages");
  expect(await fs.readdir(directory)).toEqual([`${stageId}.part`]);
  f.server.db.run(sql`UPDATE mobile_device_sessions SET expires_at = 0`);
  problem(await f.status(stageId), 401, "session_expired");
  const { buildApp } = await import("../src/app.js");
  await f.server.close();
  app = await buildApp({ db: f.server.db, config: f.server.config });
  await app.ready();
  expect(await fs.readdir(directory)).toEqual([]);
  expect(f.server.db.get(sql`SELECT 1 FROM mobile_asset_stages`)).toBeUndefined();
});

it("resumes at the recorded offset if a chunk is flushed before its offset can commit", async () => {
  const f = await setup();
  const bytes = Buffer.from("new contents");
  const { stageId } = stage((await f.start(bytes)).response);
  const spool = path.join(f.server.config.dataDir, ".mobile-stages", `${stageId}.part`);
  const open = fs.open.bind(fs);
  const failing = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
      await sync();
      throw new Error("Stopped after the disk flush, before the offset write");
    });
    return handle;
  });
  const unacknowledged = Buffer.alloc(bytes.length, "x");
  expect((await f.chunk(stageId, 0, unacknowledged)).statusCode).toBe(500);
  failing.mockRestore();
  expect(await fs.readFile(spool)).toEqual(unacknowledged);
  expect(ok(await f.status(stageId)).offset).toBe(0);
  expect(ok(await f.chunk(stageId, 0, bytes.subarray(0, 3))).offset).toBe(3);
  expect(await fs.readFile(spool)).toEqual(bytes.subarray(0, 3));
  ok(await f.chunk(stageId, 3, bytes.subarray(3)));
  expect(ok(await f.finalize(stageId)).asset.sha256).toBe(sha(bytes));
});

it("lets the same finalize retry when the PDF parser exits without a page count", async () => {
  const f = await setup();
  ok(await f.owner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const target = { kind: "filePage", destination: { workspaceId: f.workspaceId, parentId: f.pageId } } as const;
  const { stageId } = stage((await f.start(PDF, { target })).response);
  ok(await f.chunk(stageId, 0, PDF));
  const inspect = vi.spyOn(documentTools, "inspectPdf");
  inspect.mockResolvedValueOnce({ count: null, longestEdges: new Map(), encrypted: false });
  inspect.mockResolvedValueOnce({ count: 1, longestEdges: new Map(), encrypted: false });

  // A run without a page count gives no verdict on the PDF. Keep the bytes so validation can be retried.
  const id = requestId();
  const unavailable = await f.finalize(stageId, id);
  problem(unavailable, 503, "pdf_validation_unavailable");
  expect(Number(unavailable.headers["retry-after"])).toBeGreaterThan(0);
  expect(ok(await f.status(stageId)).offset).toBe(PDF.length);
  expect(f.server.db.get(sql`SELECT 1 FROM mobile_command_receipts WHERE command_id = ${`assets:${id}`}`)).toBeUndefined();
  expect(ok(await f.finalize(stageId, id)).asset.sha256).toBe(sha(PDF));
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("refuses a completed start replay after the account loses page access without revealing the asset", async () => {
  const f = await setup();
  const guest = await catalogGuest(f.server, f.owner, f.pageId);
  const guestId = await guest.id();
  ok(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId: guestId, role: "editor" }));
  const headers = await f.device(guest);
  const started = await f.start(PDF, { filename: "private-replay.pdf" }, headers);
  const { stageId } = stage(started.response);
  ok(await f.chunk(stageId, 0, PDF, headers));
  const published = mobileAssetFinalizeResponse.parse(ok(await f.finalize(stageId, requestId(), headers)));
  const replay = () => f.anon.post(`${PATH}/uploads`, started.input, headers);
  expect(ok(await replay())).toEqual({ status: "complete", result: published });

  ok(await f.owner.delete(`/api/pages/${f.pageId}/shares/${guestId}`));
  const denied = await replay();
  problem(denied, 404, "not_found");
  expect(Object.keys(denied.json()).sort()).toEqual(["error", "message"]);
  for (const value of [published.pageId, published.asset.id, published.asset.sha256, published.asset.filename, published.asset.downloadUrl]) {
    expect(denied.body).not.toContain(value);
  }
  expect((await f.owner.get(`/api/attachments/${published.asset.id}`)).rawPayload).toEqual(PDF);
});

it("refuses to commit a chunk when the stored offset advanced during its file flush", async () => {
  const f = await setup();
  const { stageId } = stage((await f.start(PDF)).response);
  const open = fs.open.bind(fs);
  const advanced = 3;
  const changeOffset = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
      await sync();
      // The local lock cannot stop another connection from acknowledging bytes.
      f.server.db.run(sql`UPDATE mobile_asset_stages SET offset = ${advanced} WHERE id = ${stageId}`);
    });
    return handle;
  });

  const conflict = await f.chunk(stageId, 0, PDF);
  problem(conflict, 409, "asset_upload_offset");
  expect(conflict.json().offset).toBe(advanced);
  expect(changeOffset).toHaveBeenCalledOnce();
  changeOffset.mockRestore();
  expect(ok(await f.status(stageId)).offset).toBe(advanced);
  expect(ok(await f.chunk(stageId, advanced, PDF.subarray(advanced))).offset).toBe(PDF.length);
  expect(ok(await f.finalize(stageId)).asset.sha256).toBe(sha(PDF));
});

it("refuses a manifest if an attachment digest changes during a later legacy hash", async () => {
  const f = await setup();
  const first = await f.seed(f.pageId, PDF, { id: "00000000-0000-4000-8000-000000000001", sha256: sha(PDF) });
  const later = await f.seed(f.pageId, PDF, { id: "00000000-0000-4000-8000-000000000002" });
  f.server.db
    .update(pages)
    .set({
      cover: first.url,
      contentJson: { type: "doc", content: [{ type: "image", attrs: { src: later.url } }] },
    })
    .where(eq(pages.id, f.pageId))
    .run();
  const updated = sha(Buffer.from("updated digest"));
  const open = f.store.open.bind(f.store);
  const changeDigest = vi.spyOn(f.store, "open").mockImplementationOnce(async (id, range) => {
    expect(id).toBe(later.id);
    f.server.db.update(attachments).set({ sha256: updated }).where(eq(attachments.id, first.id)).run();
    return open(id, range);
  });

  problem(await f.manifest(f.pageId), 409, "asset_manifest_changed");
  expect(changeDigest).toHaveBeenCalledOnce();
  expect(ok(await f.manifest(f.pageId)).pages[0].assets.find((asset: { id: string }) => asset.id === first.id)).toMatchObject({ sha256: updated });
});
