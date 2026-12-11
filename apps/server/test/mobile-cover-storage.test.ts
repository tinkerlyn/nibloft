import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { mobileCommandResultsSchema, type MobileDeviceCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { holdBackupFiles } from "../src/attachments.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { releaseCoverFile } from "../src/covers.js";
import { openDb } from "../src/db/index.js";
import { insertFilePageRecord } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";
import { wakeCommandEffects } from "../src/mobile/commands/effects.js";
import { Client, setupAdmin } from "./helpers.js";
import { catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const mobile = "/api/mobile/v1";
const webPage = (id: string) => "/api/pages/" + id;
type Auth = Record<string, string>;
type NewCommand = Extract<MobileDeviceCommand, { type: "page.setCover" }>;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a15sAAAAASUVORK5CYII=", "base64");
const afterExpiry = () => Date.now() + 31 * 86_400_000;

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Auth;
let space: string;
let generation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const value = <T>(query: string, ...args: string[]) =>
  app.db.$client
    .prepare<string[], T>(query)
    .pluck()
    .get(...args);
const exec = (query: string, ...args: unknown[]) => app.db.$client.prepare(query).run(...args);
const page = (title: string) => admin.createPage(space, title);
const proof = async (id: string) =>
  ok(await anon.request("GET", `${mobile}/commands/revisions?id=${id}&field=cover`, undefined, auth)).fields.cover.revision as string;
async function setCover(id: string, cover: string | null) {
  const commands: NewCommand[] = [{ id: timeOrderedId(), type: "page.setCover", payload: { id, cover }, base: { cover: await proof(id) }, dependsOn: [] }];
  const response = await anon.post(mobile + "/commands", { incarnation: generation, commands }, auth);
  expect(mobileCommandResultsSchema.parse(ok(response)).outcomes[0]).toMatchObject({ outcome: "applied" });
  await wakeCommandEffects(app.db);
}

function multipart(bytes: Buffer) {
  const boundary = "nibloft-cover-test";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, type: `multipart/form-data; boundary=${boundary}` };
}
const upload = async (id: string) => {
  const { payload, type } = multipart(png);
  const response = await anon.request("POST", `${mobile}/covers/upload?pageId=${id}&incarnation=${generation}`, payload, { ...auth, "content-type": type });
  return ok(response).cover as string;
};
const browserUpload = async (id: string) => {
  const { payload, type } = multipart(png);
  return ok(await admin.request("POST", webPage(id) + "/attachments", payload, { "content-type": type })).attachment as { id: string; url: string };
};
const size = (id: string) => fileStore(app.config.dataDir).size(id);
const served = async (url: string) => (await admin.get(url)).statusCode;
const doc = (...urls: string[]) => JSON.stringify({ type: "doc", content: urls.map((src) => ({ type: "image", attrs: { src } })) });
const fileId = (url: string) => url.split("/").at(-1)!;

async function deviceCoverThenReplace(id: string, before?: (url: string) => void) {
  const cover = await upload(id);
  await setCover(id, cover);
  before?.(cover);
  await setCover(id, null);
  return cover;
}

async function databaseRow() {
  const { database } = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Files" }));
  return ok(await admin.post(`/api/databases/${database.id}/rows`, { title: "Holder" })).row.id as string;
}

beforeEach(async () => {
  const dataDir = makeTestTempDir("nibloft-cover-storage-");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    MAX_UPLOAD_MB: "1",
  });
  app = await buildApp({ db: openDb(join(dataDir, "db.sqlite")), config });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = bearer((await signInDevice(anon, admin)).access_token);
  space = await catalogSpace(admin, "Covers");
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("keeps a replaced cover referenced by a database file cell", async () => {
  const id = await page("Cover owner");
  const other = await databaseRow();
  const cover = await deviceCoverThenReplace(id, (url) => {
    exec("UPDATE pages SET props = ? WHERE id = ?", JSON.stringify({ files: [{ url, name: "c.png", size: png.length, mimeType: "image/png" }] }), other);
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps a replaced cover referenced by page history", async () => {
  const source = await page("Cover owner");
  const holder = await page("History holder");
  const cover = await deviceCoverThenReplace(source, (url) => {
    exec("INSERT INTO page_snapshots(id, page_id, title, content, authors, created_at) VALUES (?, ?, 'Holder', ?, '[]', 1)", randomUUID(), holder, doc(url));
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps the original cover when the page switched back before the release effect", async () => {
  const id = await page("Cover owner");
  const attachment = await browserUpload(id);
  ok(await admin.patch(webPage(id), { cover: attachment.url }));
  await releaseCoverFile(app.db, app.config.dataDir, id, attachment.url, null);
  expect(await size(attachment.id)).toBe(png.length);
  expect(await served(attachment.url)).toBe(200);
});

it("keeps a replaced cover currently used by another page", async () => {
  const source = await page("Cover owner");
  const holder = await page("Cover holder");
  const cover = await deviceCoverThenReplace(source, (url) => {
    // Older data can point the cover at another page's attachment.
    exec("UPDATE pages SET cover = ? WHERE id = ?", url, holder);
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps another page's attachment when a legacy cover pointing to it is removed", async () => {
  const owner = await page("Attachment owner");
  const holder = await page("Legacy cover");
  const attachment = await browserUpload(owner);
  exec("UPDATE pages SET cover = ? WHERE id = ?", attachment.url, holder);

  ok(await admin.patch(webPage(holder), { cover: null }));

  expect(await size(attachment.id)).toBe(png.length);
  expect(await served(attachment.url)).toBe(200);
});

it("keeps a File page's PDF body when it was also the cover", async () => {
  const id = randomUUID();
  const attachmentId = randomUUID();
  const pdf = await readFile(new URL("fixtures/rent.pdf", import.meta.url));
  await fileStore(app.config.dataDir).putBuffer(attachmentId, pdf, "application/pdf");
  insertFilePageRecord(app.db, {
    id,
    workspaceId: space,
    parentId: null,
    kind: "page",
    title: "File page",
    userId: await admin.id(),
    attachment: {
      id: attachmentId,
      filename: "rent.pdf",
      mimeType: "application/pdf",
      size: pdf.length,
      sha256: createHash("sha256").update(pdf).digest("hex"),
    },
  });
  const url = `/api/attachments/${attachmentId}`;
  exec("UPDATE pages SET cover = ? WHERE id = ?", url, id);

  ok(await admin.patch(webPage(id), { cover: null }));

  expect(await size(attachmentId)).toBe(pdf.length);
  expect(await served(url)).toBe(200);
});

it("keeps an expired draft referenced by a database file cell", async () => {
  const source = await page("Draft owner");
  const holder = await databaseRow();
  const cover = await upload(source);
  exec(
    "UPDATE pages SET props = ? WHERE id = ?",
    JSON.stringify({ files: [{ url: cover, name: "cover.png", size: png.length, mimeType: "image/png" }] }),
    holder,
  );
  await expireCoverDrafts(app, afterExpiry());

  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("keeps an expired draft already used as a cover", async () => {
  const id = await page("Cover owner");
  const cover = await upload(id);
  const attachmentId = fileId(cover);
  const sessionId = value<string>("SELECT session_id FROM mobile_cover_drafts WHERE attachment_id = ?", attachmentId)!;
  await setCover(id, cover);
  // A cover written with a page INSERT can still have a draft record. The trigger handles UPDATE.
  app.db.$client.prepare("INSERT INTO mobile_cover_drafts VALUES (?, ?, ?)").run(attachmentId, sessionId, 1);

  await expireCoverDrafts(app, afterExpiry());

  expect(await size(attachmentId)).toBe(png.length);
  expect(await served(cover)).toBe(200);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("retries expiry when another connection references a draft after the scan", async () => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  const other = new Database(app.db.$client.name);
  const transaction = app.db.transaction.bind(app.db);
  const spy = vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, config) => {
    other.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(doc(cover), id);
    return transaction(fn, config);
  });
  try {
    await expireCoverDrafts(app, afterExpiry());
    expect(spy).toHaveBeenCalledOnce();
    expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(1);
    expect(await served(cover)).toBe(200);
  } finally {
    other.close();
    spy.mockRestore();
  }

  await expireCoverDrafts(app, afterExpiry());
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
  expect(await served(cover)).toBe(200);
});

it("retains a replaced cover's bytes until a folder backup releases its hold", async () => {
  const id = await page("Backup cover");
  const cover = await upload(id);
  const attachmentId = fileId(cover);
  await setCover(id, cover);
  const onError = vi.fn();
  const release = holdBackupFiles(app.db, app.config.dataDir, onError);
  try {
    await setCover(id, null);
    expect(await served(cover)).toBe(404);
    expect(await size(attachmentId)).toBe(png.length);
  } finally {
    release();
  }
  await expect.poll(() => size(attachmentId)).toBeNull();
  expect(onError).not.toHaveBeenCalled();
});

it("copies the current cover and body attachments but leaves unused drafts on the source", async () => {
  const source = await page("Has drafts");
  const cover = await upload(source);
  await setCover(source, cover);
  const bodyDraft = await upload(source);
  const unusedDraft = await upload(source);
  const body = await browserUpload(source);
  exec("UPDATE pages SET content_json = ? WHERE id = ?", doc(body.url, bodyDraft), source);

  const copy = ok(await admin.post(webPage(source) + "/duplicate", {})).page.id as string;
  const copiedCover = value<string>("SELECT cover FROM pages WHERE id = ?", copy)!;
  const copiedBody = value<string>("SELECT content_json FROM pages WHERE id = ?", copy)!;
  const copiedImages = Array.from(copiedBody.matchAll(/\/api\/attachments\/[0-9a-f-]{36}/g), ([url]) => url);
  expect(copiedCover).not.toBe(cover);
  expect(copiedImages).toHaveLength(2);
  expect(copiedImages).not.toContain(body.url);
  expect(copiedImages).not.toContain(bodyDraft);
  expect(value("SELECT count(*) FROM attachments WHERE page_id = ?", copy)).toBe(3);
  await expireCoverDrafts(app, afterExpiry());
  expect(await size(fileId(unusedDraft))).toBeNull();
  for (const url of [copiedCover, ...copiedImages]) expect(await served(url)).toBe(200);
});
