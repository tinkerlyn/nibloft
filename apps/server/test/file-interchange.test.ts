import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import yazl from "yazl";
import { FILE_INTERCHANGE_MANIFEST, tIn, type DatabaseRow, type FileInterchangeEntry } from "@nibloft/shared";
import { fullBackupZip } from "../src/backups.js";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/index.js";
import { attachments, fileAnnotations, filePageBodies, pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { fakeS3Env, startFakeS3 } from "./s3-fake.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let admin: Client;
let workspaceId: string;
const reader = { name: "Alice", email: "alice@example.com", password: "alice-password" };

beforeEach(async () => {
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1", IMPORT_MAX_MB: "1" });
  admin = await setupAdmin(app);
  workspaceId = await admin.personalWorkspace();
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
});

afterEach(async () => {
  await app.close();
  removeTestTempDirSync(app.config.dataDir);
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function problem(response: LightMyRequestResponse, error: string, status = 409) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error, message: expect.any(String) });
}

const pageApi = (id: string) => `/api/pages/${id}`;
const databaseApi = (id: string) => `/api/databases/${id}`;
const readerApi = (id: string) => `/api/attachments/${id}`;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const pdf = Buffer.from("%PDF-1.4\n% cours\n%%EOF\n");
const store = () => fileStore(app.config.dataDir);

async function makeFile(
  title: string,
  options: { parentId?: string; kind?: "page" | "row"; client?: Client; space?: string; filename?: string; data?: Buffer } = {},
) {
  const { parentId = null, kind = "page", client = admin, space = workspaceId, filename = "Cours.pdf", data = pdf } = options;
  const attachment = { id: randomUUID(), filename, mimeType: "application/pdf" as const, size: data.length, sha256: sha256(data), pageCount: 1 };
  await store().putBuffer(attachment.id, data, attachment.mimeType);
  const page = await createFilePage(app.db, app.config.dataDir, {
    workspaceId: space,
    parentId,
    id: randomUUID(),
    kind,
    title,
    userId: await client.id(),
    attachment,
  });
  return { id: page.id, attachment, data };
}

const makeDb = async (title: string, parentId?: string) => ok(await admin.post("/api/databases", { workspaceId, title, parentId })).database.id as string;
const prop = async (database: string, name: string, type: string, config?: unknown) =>
  ok(await admin.post(`${databaseApi(database)}/properties`, { name, type, config })).property.id as string;
const annotate = async (attachmentId: string, comment = "A note", client = admin) =>
  ok(
    await client.put(`${readerApi(attachmentId)}/annotations/${randomUUID()}`, {
      kind: "note",
      color: "blue",
      anchor: { v: 1, pages: [{ page: 0, point: [0.2, 0.3] }] },
      comment,
    }),
  ).annotation;
const records = () => app.db.select().from(pages).all();
const storedIds = async () => {
  const ids = [];
  for await (const file of store().list()) ids.push(file.id);
  return ids.sort();
};

function zip(entries: Record<string, string | Buffer>): Promise<Buffer> {
  const archive = new yazl.ZipFile();
  for (const [name, data] of Object.entries(entries)) archive.addBuffer(Buffer.from(data), name);
  archive.end();
  return buffer(archive.outputStream);
}

function unzip(bytes: Buffer): Promise<Record<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error) return reject(error);
      const out: Record<string, Buffer> = {};
      archive.on("error", reject);
      archive.on("entry", (entry: yauzl.Entry) => {
        archive.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          void buffer(stream).then((data) => {
            out[entry.fileName] = data;
            archive.readEntry();
          }, reject);
        });
      });
      archive.on("end", () => resolve(out));
      archive.readEntry();
    });
  });
}

function upload(bytes: Buffer, parentId: string, client = admin, headers: Record<string, string> = {}) {
  const boundary = "nibloft-file-import";
  const fields = Object.entries({ workspaceId, parentId })
    .map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
    .join("");
  const payload = Buffer.concat([
    Buffer.from(`${fields}--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="export.zip"\r\nContent-Type: application/zip\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return client.post("/api/import/files", payload, { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` });
}

async function finished() {
  let job;
  await expect
    .poll(async () => {
      job = ok(await admin.get(`/api/import/files?workspaceId=${workspaceId}`)).job;
      return job.status;
    })
    .not.toBe("running");
  return job!;
}

describe("File page copies", () => {
  it("copies a mixed database with independent bytes, remapped cells and empty reader state", async () => {
    const database = await makeDb("Classes");
    const course = await prop(database, "Course", "text");
    const relation = await prop(database, "Prerequisite", "relation", { databaseId: database });
    const source = await makeFile("Physique", { parentId: database, kind: "row" });
    const data = Buffer.concat([pdf, Buffer.from("Different bytes ✓")]);
    const second = await makeFile("Chimie", { parentId: database, kind: "row", data });
    const originalAnnotation = await annotate(source.attachment.id);
    ok(await admin.put(`${readerApi(source.attachment.id)}/reading-state`, { page: 3, offset: 0.5 }));
    const doc = ok(await admin.post(`${databaseApi(database)}/rows`, { title: "Notes", markdown: "Legacy text" })).row;
    ok(await admin.patch(`${databaseApi(database)}/rows/${source.id}`, { values: { [course]: "Ondes", [relation]: [doc.id] } }));
    ok(await admin.patch(`${databaseApi(database)}/rows/${second.id}`, { values: { [course]: "Liaisons" } }));
    app.db.update(attachments).set({ text: "Old extraction", textStatus: "done" }).where(eq(attachments.id, source.attachment.id)).run();
    const clone = ok(await admin.post(`${pageApi(database)}/duplicate`)).page.id;
    const copiedDb = ok(await admin.get(databaseApi(clone))).database;
    const copiedCourse = copiedDb.properties.find((p: { name: string }) => p.name === "Course").id;
    const copiedRelation = copiedDb.properties.find((p: { name: string }) => p.name === "Prerequisite");
    const copies = copiedDb.rows as DatabaseRow[];
    expect(copies.map(({ title, pageType }) => [title, pageType])).toEqual([
      ["Physique", "file"],
      ["Chimie", "file"],
      ["Notes", "document"],
    ]);
    for (const [index, original] of [source, second].entries()) {
      const row = copies[index]!;
      const body = ok(await admin.get(`${pageApi(row.id)}/body`));
      expect(row.values[copiedCourse]).toBe(index === 0 ? "Ondes" : "Liaisons");
      expect(row.id).not.toBe(original.id);
      expect(body.attachmentId).not.toBe(original.attachment.id);
      expect(body.sha256).toBe(original.attachment.sha256);
      expect((await admin.get(readerApi(body.attachmentId))).rawPayload).toEqual(original.data);
      expect(ok(await admin.get(`${readerApi(body.attachmentId)}/annotations`)).annotations).toEqual([]);
      expect(ok(await admin.get(`${readerApi(body.attachmentId)}/reading-state`)).readingState).toBeNull();
      if (index === 0) {
        expect(ok(await admin.get(`${readerApi(source.attachment.id)}/annotations`)).annotations).toContainEqual(originalAnnotation);
        expect(row.values[copiedRelation.id]).toEqual([copies[2]!.id]);
        expect(copiedRelation.config.databaseId).toBe(clone);
        expect(app.db.select().from(attachments).where(eq(attachments.id, body.attachmentId)).get()?.text).not.toBe("Old extraction");
        await annotate(source.attachment.id, "Added after copying");
        expect(ok(await admin.get(`${readerApi(body.attachmentId)}/annotations`)).annotations).toEqual([]);
      }
    }
    expect(ok(await admin.get(`${pageApi(copies[2]!.id)}/content`)).markdown).toContain("Legacy text");
    const single = ok(await admin.post(`${databaseApi(database)}/rows/${source.id}/duplicate`)).row;
    expect(single).toMatchObject({ pageType: "file", values: { [course]: "Ondes", [relation]: [doc.id] } });
    const standalone = await makeFile("À lire");
    await annotate(standalone.attachment.id);
    const pageCopy = ok(await admin.post(`${pageApi(standalone.id)}/duplicate`)).page;
    expect(pageCopy.pageType).toBe("file");
    const body = ok(await admin.get(`${pageApi(pageCopy.id)}/body`));
    ok(await admin.delete(pageApi(standalone.id)));
    ok(await admin.delete(`${pageApi(standalone.id)}/permanent`));
    await expectPurged(standalone);
    expect((await admin.get(readerApi(body.attachmentId))).rawPayload).toEqual(pdf);
  });

  it("rejects a disabled or broken deep File before exposing any copy or template output", async () => {
    const parent = await admin.createPage(workspaceId, "Study");
    ok(await admin.patch(pageApi(parent), { template: true }));
    const database = await makeDb("Courses", parent);
    const first = await makeFile("First", { parentId: database, kind: "row" });
    const second = await makeFile("Second", { parentId: database, kind: "row" });
    const existing = await admin.createPage(workspaceId, "Fill me");
    const before = records();
    const files = await storedIds();
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
    problem(await admin.post(`${pageApi(parent)}/duplicate`), "page_type_disabled");
    problem(await admin.post("/api/pages", { workspaceId, templateId: parent }), "page_type_disabled");
    expect(await storedIds()).toEqual(files);
    expect(records()).toEqual(before);
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
    const copied = ok(await admin.post("/api/pages", { workspaceId, templateId: parent, title: "Week one" })).page;
    expect(copied).toMatchObject({ title: "Week one", pageType: "document" });
    const copiedDb = records().find((page) => page.parentId === copied.id)!;
    expect(ok(await admin.get(databaseApi(copiedDb.id))).database.rows.map((row: DatabaseRow) => row.pageType)).toEqual(["file", "file"]);

    await store().remove(second.attachment.id);
    const atFailure = records();
    const remaining = await storedIds();
    problem(await admin.post(`${pageApi(parent)}/duplicate`), "file_body_unavailable");
    problem(await admin.post("/api/pages", { workspaceId, templateId: parent }), "file_body_unavailable");
    problem(await admin.post(`${pageApi(existing)}/apply-template`, { templateId: parent }), "file_body_unavailable");
    problem(await admin.get(`${pageApi(database)}/export`), "file_body_unavailable");
    expect(records()).toEqual(atFailure);
    expect(await storedIds()).toEqual(remaining);
    expect(await store().read(first.attachment.id)).toEqual(pdf);
  });

  it("reclaims staged bytes when the creation switch changes during a copy", async () => {
    const source = await makeFile("Pause before committing");
    const fileStore = store();
    const copy = fileStore.copy.bind(fileStore);
    const before = records();
    const mocked = vi.spyOn(fileStore, "copy").mockImplementationOnce(async (from, to) => {
      const copied = await copy(from, to);
      expect(await fileStore.read(to)).toEqual(pdf);
      ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
      return copied;
    });
    try {
      problem(await admin.post(`${pageApi(source.id)}/duplicate`), "page_type_disabled");
      expect(records()).toEqual(before);
      expect(await storedIds()).toEqual([source.attachment.id]);
    } finally {
      mocked.mockRestore();
    }
  });
});

describe("File page ZIP interchange", () => {
  it("reserves the entire PDF import batch before copying any file", async () => {
    const source = await makeDb("Sources");
    const target = await makeDb("Copies");
    await makeFile("First", { parentId: source, kind: "row" });
    await makeFile("Second", { parentId: source, kind: "row" });
    const scope = { kind: "instance" } as const;
    patchPolicy(app.db, scope, 0, { limits: { storageBytes: pdf.length * 3 } });
    const originalObjects = await storedIds();
    const exported = await admin.get(`${pageApi(source)}/export`);
    expect(exported.statusCode).toBe(200);
    ok(await upload(exported.rawPayload, target));
    expect(await finished()).toMatchObject({ status: "failed", errorCode: "storage_limit", error: tIn("fr", "policy.storageLimit") });
    expect(ok(await admin.get(databaseApi(target))).database.rows).toHaveLength(0);
    expect(await storedIds()).toEqual(originalObjects);
    expect(storageUsage(app.db, scope)).toEqual({ usedBytes: pdf.length * 2, reservedBytes: 0 });

    patchPolicy(app.db, scope, 1, { limits: { storageBytes: pdf.length * 4 } });
    ok(await upload(exported.rawPayload, target));
    expect(await finished()).toMatchObject({ status: "done", error: null, report: { rows: 2, files: 2 } });
    expect(ok(await admin.get(databaseApi(target))).database.rows).toHaveLength(2);
    const after = await storedIds();
    expect(after).toEqual(expect.arrayContaining(originalObjects));
    expect(after).toHaveLength(4);
    expect(storageUsage(app.db, scope)).toEqual({ usedBytes: pdf.length * 4, reservedBytes: 0 });
  });

  it("round-trips Unicode and same-named PDFs, maps compatible cells and reports the others", async () => {
    const source = await makeDb("Révisions, études");
    const target = await makeDb("Nouvelles notes");
    const name = await prop(source, "Matière", "text");
    const newName = await prop(target, "Matière", "text");
    const status = await prop(source, "Statut", "select", { options: [{ id: "s1", name: "En cours" }] });
    const newStatus = await prop(target, "Statut", "select", { options: [{ id: "t1", name: "En cours" }] });
    const amount = await prop(source, "Volume", "number");
    await prop(target, "Volume", "text");
    const filename = "Électricité_日本語.pdf";
    const a = await makeFile("Châpitre", { parentId: source, kind: "row", filename });
    const b = await makeFile("Châpitre", { parentId: source, kind: "row", filename, data: Buffer.concat([pdf, Buffer.from("B")]) });
    ok(await admin.patch(`${databaseApi(source)}/rows/${a.id}`, { values: { [name]: "Optique", [status]: "s1", [amount]: 2 } }));
    await annotate(a.attachment.id, "Private backup data");
    ok(await admin.post(`${pageApi(a.id)}/comments`, { body: "Private page comment" }));
    ok(await admin.post(`${databaseApi(source)}/rows`, { title: "Document" }));
    const exported = await admin.get(`${pageApi(source)}/export`);
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["nibloft-file-interchange"]).toBe("1");
    const files = await unzip(exported.rawPayload);
    const manifest = JSON.parse(files[FILE_INTERCHANGE_MANIFEST]!.toString());
    const entries = manifest.files as FileInterchangeEntry[];
    expect(entries.map((item) => item.filename)).toEqual([filename, filename]);
    expect(new Set(entries.map((item) => item.path)).size).toBe(2);
    expect(new Set(entries.map((item) => item.page)).size).toBe(2);
    expect(entries.map((entry) => files[entry.path])).toEqual([a.data, b.data]);
    expect(Object.values(files).map(String).join("\n")).not.toMatch(/Private (backup data|page comment)/);
    const space = await admin.get(`/api/workspaces/${workspaceId}/export`);
    expect(space.statusCode).toBe(200);
    expect((await unzip(space.rawPayload))[FILE_INTERCHANGE_MANIFEST]).toBeDefined();

    ok(await upload(exported.rawPayload, target));
    const job = await finished();
    expect(job).toMatchObject({ status: "done", report: { pages: 0, rows: 2, files: 2, notes: { unmappedFileCell: 1 } } });
    expect(job.report.details.unmappedFileCell).toContainEqual({ where: entries[0]!.page, item: "Volume" });
    const rows = ok(await admin.get(databaseApi(target))).database.rows as DatabaseRow[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ title: "Châpitre", pageType: "file", values: { [newName]: "Optique", [newStatus]: "t1" } });
    for (const [index, row] of rows.entries()) {
      const body = ok(await admin.get(`${pageApi(row.id)}/body`));
      expect(body).toMatchObject({ filename, sha256: entries[index]!.sha256 });
      expect((await admin.get(readerApi(body.attachmentId))).rawPayload).toEqual([a.data, b.data][index]);
      expect(ok(await admin.get(`${readerApi(body.attachmentId)}/annotations`)).annotations).toEqual([]);
    }
    ok(await admin.post(`/api/import/files/${job.id}/undo`));
    expect(ok(await admin.get(databaseApi(target))).database.rows).toHaveLength(0);
  });

  it("imports what it exported: a PDF that starts with a comment line, and a row whose title is longer than a page title", async () => {
    const source = await makeDb("Sources");
    const target = await makeDb("Copies");
    // A PDF may carry a few bytes before its header; uploads accept that, so imports of an export must too.
    const prefaced = Buffer.concat([Buffer.from("% written by a scanner\n"), pdf]);
    const long = "Long title ".repeat(46).trim();
    expect(long.length).toBeGreaterThan(500);
    await makeFile("Scanned", { parentId: source, kind: "row", data: prefaced });
    await makeFile(long, { parentId: source, kind: "row" });
    const exported = await admin.get(`${pageApi(source)}/export`);
    expect(exported.statusCode).toBe(200);

    ok(await upload(exported.rawPayload, target));
    const job = await finished();
    expect(job).toMatchObject({ status: "done", report: { rows: 2, files: 2 } });
    const rows = ok(await admin.get(databaseApi(target))).database.rows as DatabaseRow[];
    expect(rows.map((row) => row.title).sort()).toEqual([long, "Scanned"].sort());
    const scanned = rows.find((row) => row.title === "Scanned")!;
    const body = ok(await admin.get(`${pageApi(scanned.id)}/body`));
    expect((await admin.get(readerApi(body.attachmentId))).rawPayload).toEqual(prefaced);
  });

  it("exports only readable Files and uses safe names even for path-like filenames", async () => {
    const guest = await inviteUser(app, admin, reader);
    const database = await makeDb("Archive");
    const first = await makeFile("Public to Alice", { parentId: database, kind: "row", filename: "../../Écran:est.pdf" });
    await makeFile("Private", { parentId: database, kind: "row" });
    ok(await admin.put(`${pageApi(first.id)}/shares`, { userId: await guest.id(), role: "viewer" }));
    problem(await guest.get(`${pageApi(database)}/export`), "not_found", 404);
    const res = await guest.get(`${pageApi(first.id)}/export`);
    expect(res.statusCode).toBe(200);
    const files = await unzip(res.rawPayload);
    const manifest = JSON.parse(files[FILE_INTERCHANGE_MANIFEST]!.toString());
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0].path).toMatch(/^nibloft-files\/[0-9a-f-]+-Écran est\.pdf$/);
    expect(files[manifest.files[0].path]).toEqual(pdf);
    expect(Object.keys(files)).toHaveLength(3);
  });

  it("rejects unsafe, corrupt, oversized, duplicate or unsupported archives atomically", async () => {
    const parent = await admin.createPage(workspaceId, "Import here");
    const before = records();
    const entry = { page: "Studies.md", title: "Studies", filename: "Study.pdf", path: "assets/Study.pdf", sha256: sha256(pdf), size: pdf.length };
    const archive = (value: Record<string, unknown>, data = pdf, extra: Record<string, Buffer> = {}) =>
      zip({ [FILE_INTERCHANGE_MANIFEST]: JSON.stringify(value), [entry.page]: "# Studies", [entry.path]: data, ...extra });
    const oversize = Buffer.concat([pdf, Buffer.alloc(1024 * 1024)]);
    const garbage = Buffer.from("ordinary text");
    const manyMembers = await archive({ version: 1, files: [entry] });
    const eocd = manyMembers.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    manyMembers.writeUInt16LE(20_001, eocd + 8);
    manyMembers.writeUInt16LE(20_001, eocd + 10);
    const cases = [
      { bytes: manyMembers, code: "too_many_files" },
      { bytes: await zip({ [FILE_INTERCHANGE_MANIFEST]: "{" }), code: "invalid_file_manifest" },
      { bytes: await archive({ version: 2, files: [entry] }), code: "unsupported_file_manifest" },
      { bytes: await archive({ version: 1, files: [{ ...entry, path: "../Study.pdf" }] }), code: "invalid_file_manifest" },
      { bytes: await archive({ version: 1, files: [entry, entry] }), code: "invalid_file_manifest" },
      { bytes: await archive({ version: 1, files: [entry] }, pdf, { "ASSETS/STUDY.PDF": pdf }), code: "invalid_file_manifest" },
      { bytes: await archive({ version: 1, files: [entry] }, pdf, { "ABC/escape": pdf }), code: "invalid_file_manifest", badPath: true },
      { bytes: await archive({ version: 1, files: [{ ...entry, sha256: "0".repeat(64) }] }), code: "invalid_file_pdf" },
      { bytes: await archive({ version: 1, files: [{ ...entry, sha256: sha256(garbage), size: garbage.length }] }, garbage), code: "invalid_file_pdf" },
      { bytes: await archive({ version: 1, files: [{ ...entry, sha256: sha256(oversize), size: oversize.length }] }, oversize), code: "too_large" },
      { bytes: await archive({ version: 1, files: [entry] }, pdf, { "huge.txt": Buffer.alloc(4 * 1024 * 1024) }), code: "too_large" },
    ];
    for (const { bytes, code, badPath } of cases) {
      if (badPath) {
        const name = Buffer.from("ABC/escape");
        for (let index = bytes.indexOf(name); index >= 0; index = bytes.indexOf(name, index + name.length)) bytes.write("../escaped", index);
      }
      ok(await upload(bytes, parent));
      expect(await finished()).toMatchObject({ status: "failed", errorCode: code });
      expect(records()).toEqual(before);
      expect(await storedIds()).toEqual([]);
    }
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
    ok(await upload(await archive({ version: 1, files: [entry] }), parent));
    expect(await finished()).toMatchObject({ status: "failed", errorCode: "page_type_disabled" });
    expect(records()).toEqual(before);
  });

  it("requires an editor on the destination and checks the scope of an import token", async () => {
    const parent = await admin.createPage(workspaceId, "Destination");
    const source = await makeFile("Source");
    const zipped = (await admin.get(`${pageApi(source.id)}/export`)).rawPayload;
    const viewer = await inviteUser(app, admin, reader);
    ok(await admin.put(`${pageApi(parent)}/shares`, { userId: await viewer.id(), role: "viewer" }));
    problem(await upload(zipped, parent, viewer), "not_found", 404);
    const otherSpace = ok(await admin.post("/api/workspaces", { name: "Other" })).workspace.id;
    const { token } = ok(await admin.post("/api/tokens", { name: "Wrong space", workspaceIds: [otherSpace], readOnly: false, expiresInDays: null }));
    problem(await upload(zipped, parent, new Client(app), { authorization: `Bearer ${token}` }), "not_found", 404);
    expect(records().filter((page) => page.parentId === parent)).toHaveLength(0);
    ok(await upload(zipped, parent));
    expect(await finished()).toMatchObject({ status: "done", report: { pages: 1, files: 1 } });
    const imported = records().find((page) => page.parentId === parent)!;
    expect(imported).toMatchObject({ pageType: "file", title: "Source" });
  });
});

async function expectPurged(f: Awaited<ReturnType<typeof makeFile>>) {
  expect(app.db.select().from(filePageBodies).where(eq(filePageBodies.pageId, f.id)).get()).toBeUndefined();
  expect(app.db.select().from(attachments).where(eq(attachments.id, f.attachment.id)).get()).toBeUndefined();
  expect(app.db.select().from(fileAnnotations).where(eq(fileAnnotations.attachmentId, f.attachment.id)).all()).toEqual([]);
  expect(await store().read(f.attachment.id)).toBeNull();
  expect(app.db.$client.pragma("foreign_key_check")).toEqual([]);
}

describe("File page trash and purge", () => {
  it("restores inherited and independently trashed rows with their original data and purges the database", async () => {
    const database = await makeDb("Readings");
    const cell = await prop(database, "Course", "text");
    const direct = await makeFile("Separate", { parentId: database, kind: "row" });
    const inherited = await makeFile("Together", { parentId: database, kind: "row" });
    const mark = await annotate(direct.attachment.id);
    await annotate(inherited.attachment.id);
    ok(await admin.patch(`${databaseApi(database)}/rows/${direct.id}`, { values: { [cell]: "Roads" } }));
    ok(await admin.patch(pageApi(direct.id), { cover: readerApi(direct.attachment.id) }));
    ok(await admin.patch(pageApi(direct.id), { cover: null }));
    expect((await admin.get(readerApi(direct.attachment.id))).rawPayload).toEqual(pdf);
    ok(await admin.delete(pageApi(direct.id)));
    ok(await admin.delete(pageApi(database)));
    problem(await admin.post(`${pageApi(direct.id)}/restore`), "row_database_unavailable");
    problem(await admin.get(readerApi(inherited.attachment.id)), "not_found", 404);
    await store().remove(inherited.attachment.id);
    problem(await admin.post(`${pageApi(database)}/restore`), "file_body_unavailable");
    await store().putBuffer(inherited.attachment.id, inherited.data);
    ok(await admin.post(`${pageApi(database)}/restore`));
    expect((await admin.get(readerApi(inherited.attachment.id))).rawPayload).toEqual(pdf);
    problem(await admin.get(readerApi(direct.attachment.id)), "not_found", 404);
    ok(await admin.post(`${pageApi(direct.id)}/restore`));
    expect(ok(await admin.get(`${databaseApi(database)}/rows/${direct.id}`)).row).toMatchObject({ id: direct.id, values: { [cell]: "Roads" } });
    expect(ok(await admin.get(`${readerApi(direct.attachment.id)}/annotations`)).annotations).toEqual([mark]);
    expect((await admin.get(readerApi(direct.attachment.id))).rawPayload).toEqual(pdf);
    ok(await admin.delete(pageApi(database)));
    ok(await admin.delete(`${pageApi(database)}/permanent`));
    await expectPurged(direct);
    await expectPurged(inherited);
  });

  it("purges a whole space and account-owned files while detaching shared authorship", async () => {
    const alice = await inviteUser(app, admin, reader);
    const aliceId = await alice.id();
    const personal = await alice.personalWorkspace();
    const shared = ok(await admin.post("/api/workspaces", { name: "Group" })).workspace.id;
    const doomed = ok(await admin.post("/api/workspaces", { name: "Delete this" })).workspace.id;
    ok(await admin.put(`/api/workspaces/${shared}/members`, { userId: aliceId, role: "editor" }));
    const saved = await makeFile("Shared", { space: shared, client: alice });
    const gone = await makeFile("Personal", { space: personal, client: alice });
    const whole = await makeFile("Whole space", { space: doomed });
    await annotate(saved.attachment.id, "Shared notes", alice);
    await annotate(gone.attachment.id, "Such fleeting notes", alice);
    await annotate(whole.attachment.id);
    ok(await admin.delete(`/api/workspaces/${doomed}`));
    await expectPurged(whole);
    ok(await alice.request("DELETE", "/api/auth/me", { password: reader.password }));
    await expectPurged(gone);
    expect((await admin.get(readerApi(saved.attachment.id))).rawPayload).toEqual(pdf);
    expect(app.db.select().from(pages).where(eq(pages.id, saved.id)).get()?.createdBy).toBeNull();
    expect(app.db.select().from(attachments).where(eq(attachments.id, saved.attachment.id)).get()?.createdBy).toBeNull();
    expect(ok(await admin.get(`${readerApi(saved.attachment.id)}/annotations`)).annotations).toMatchObject([{ createdBy: null, comment: "Shared notes" }]);
  });
});

describe("full backups of File pages", () => {
  it("keeps local originals in a backup while their source pages are being purged", async () => {
    const f = await makeFile("Purged during backup");
    await annotate(f.attachment.id);
    const { stream } = await fullBackupZip(app);
    try {
      ok(await admin.delete(pageApi(f.id)));
      ok(await admin.delete(`${pageApi(f.id)}/permanent`));
      expect(await store().read(f.attachment.id)).toEqual(pdf);
      const files = await unzip(await buffer(stream));
      expect(files[`uploads/${f.attachment.id}`]).toEqual(pdf);
      await expect.poll(() => store().size(f.attachment.id)).toBeNull();
      await expectPurged(f);
    } finally {
      stream.destroy();
    }
  });

  it.each(["local", "s3"])("restores originals and their SQLite state from a %s backup", async (backend) => {
    const bucket = backend === "s3" ? await startFakeS3() : null;
    const matchedBucket = bucket ? await startFakeS3() : null;
    const restoredDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-restored-"));
    let restored: FastifyInstance | undefined;
    let restoredDb: ReturnType<typeof openDb> | undefined;
    try {
      if (bucket) {
        const previous = app;
        app = await makeApp(undefined, fakeS3Env(bucket, { FILES_S3_PREFIX: "file-backup" }));
        await previous.close();
        removeTestTempDirSync(previous.config.dataDir);
        admin = await setupAdmin(app);
        workspaceId = await admin.personalWorkspace();
        ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
      }
      const alice = await inviteUser(app, admin, reader);
      const database = await makeDb("For backup");
      const cell = await prop(database, "Course", "text");
      const live = await makeFile("Scanned", { parentId: database, kind: "row" });
      const trashed = await makeFile("Trashed", { parentId: database, kind: "row", data: Buffer.concat([pdf, Buffer.from("T")]) });
      const doc = await admin.createPage(workspaceId, "A Document");
      const { id: retired } = await makeFile("Deleted before backup");
      ok(await admin.delete(pageApi(retired)));
      ok(await admin.delete(pageApi(retired) + "/permanent"));
      ok(await admin.put(`${pageApi(doc)}/content`, { markdown: "My legacy Document" }));
      const legacy = app.db.select().from(pages).where(eq(pages.id, doc)).get()!;
      ok(await admin.patch(`${databaseApi(database)}/rows/${live.id}`, { values: { [cell]: "Rocks" } }));
      ok(await admin.put(`${pageApi(live.id)}/shares`, { userId: await alice.id(), role: "viewer" }));
      const mark = await annotate(live.attachment.id, "Backed up");
      await annotate(trashed.attachment.id, "Also backed up");
      ok(await admin.delete(pageApi(trashed.id)));
      const response = await admin.get("/api/admin/backup");
      expect(response.statusCode).toBe(200);
      const files = await unzip(response.rawPayload);
      expect(files["nibloft.db"]).toBeDefined();
      if (bucket) {
        expect(Object.keys(files).some((entry) => entry.startsWith("uploads/"))).toBe(false);
        expect(String(files["ATTACHED-FILES.txt"])).toContain("file-backup");
        expect(String(files["ATTACHED-FILES.txt"])).toContain("FILES_S3_*");
      } else {
        expect(files[`uploads/${live.attachment.id}`]).toEqual(live.data);
        expect(files[`uploads/${trashed.attachment.id}`]).toEqual(trashed.data);
      }
      for (const [member, data] of Object.entries(files)) {
        const disk = path.join(restoredDir, member);
        fs.mkdirSync(path.dirname(disk), { recursive: true });
        fs.writeFileSync(disk, data);
      }
      restoredDb = openDb(path.join(restoredDir, "nibloft.db"));
      if (bucket && matchedBucket) {
        for (const [key, object] of bucket.objects) matchedBucket.objects.set(key, { ...object, data: Buffer.from(object.data) });
      }
      restored = await buildApp({
        db: restoredDb,
        config: { ...app.config, dataDir: restoredDir, files: matchedBucket?.settings({ prefix: "file-backup/" }) ?? null },
      });
      const restoredAdmin = new Client(restored);
      const restoredAlice = new Client(restored);
      ok(await restoredAdmin.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password }));
      ok(await restoredAlice.post("/api/auth/login", { email: reader.email, password: reader.password }));
      expect((await restoredAlice.get(readerApi(live.attachment.id))).rawPayload).toEqual(live.data);
      expect(ok(await restoredAlice.get(`${readerApi(live.attachment.id)}/annotations`)).annotations).toEqual([mark]);
      expect(ok(await restoredAlice.get(`${databaseApi(database)}/rows/${live.id}`)).row.values[cell]).toBe("Rocks");
      problem(await restoredAdmin.get(pageApi(trashed.id)), "not_found", 404);
      ok(await restoredAdmin.post(`${pageApi(trashed.id)}/restore`));
      expect((await restoredAdmin.get(readerApi(trashed.attachment.id))).rawPayload).toEqual(trashed.data);
      expect(ok(await restoredAdmin.get(`${readerApi(trashed.attachment.id)}/annotations`)).annotations).toMatchObject([{ comment: "Also backed up" }]);
      expect(ok(await restoredAdmin.get(`${pageApi(doc)}/content`)).markdown).toContain("My legacy Document");
      expect(restoredDb.select().from(pages).where(eq(pages.id, doc)).get()?.contentState).toEqual(legacy.contentState);
      problem(await restoredAdmin.get(pageApi(retired)), "not_found", 404);
      expect(() => restoredDb!.$client.prepare("INSERT INTO pages (id, workspace_id) VALUES (?, ?)").run(retired, workspaceId))
        .toThrow("page_id_unavailable");
      expect(restoredDb.$client.pragma("foreign_key_check")).toEqual([]);
    } finally {
      await restored?.close();
      restoredDb?.$client.close();
      if (bucket) {
        await app.close();
        await bucket.close();
        await matchedBucket?.close();
      }
      removeTestTempDirSync(restoredDir);
    }
  });
});
