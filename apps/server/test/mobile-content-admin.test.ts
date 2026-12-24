import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { timeOrderedId } from "../src/audit.js";
import { hasLinkLine, readContent, setProsemirrorJSON } from "../src/collab.js";
import { attachments, pages, pageSnapshots, pagePermissions } from "../src/db/schema.js";
import * as fileAssets from "../src/file-page-assets.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { recordSnapshot } from "../src/history.js";
import { surfaceIncarnation } from "../src/surface-store.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { upload } from "./mobile-content-admin-fixtures.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

const content = "/api/mobile/v1/content";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Record<string, string>;
let space: string;

beforeEach(async () => {
  app = await makeApp(undefined, { IMPORT_MAX_MB: "1" });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = bearer((await signInDevice(anon, admin)).access_token);
  space = await admin.personalWorkspace();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response;
}
function json(response: LightMyRequestResponse) {
  return ok(response).json();
}
function writeHeaders(generation = mobileGeneration(app.db), id = timeOrderedId()) {
  return { ...auth, "x-nibloft-generation": generation, "idempotency-key": id };
}
function get(url: string) {
  return anon.request("GET", url, undefined, auth);
}
function expectError(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(error);
}

const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
function history(id: string) {
  return get(`${content}/history?id=${id}`).then(json);
}
function version(id: string, text: string, day = 0) {
  recordSnapshot(app.db, id, { content: doc(text), force: true, now: new Date(Date.now() - day * 86_400_000) });
  return app.db
    .select()
    .from(pageSnapshots)
    .where(eq(pageSnapshots.pageId, id))
    .all()
    .find((r) => JSON.stringify(r.content).includes(text))!.id;
}
const countSnapshots = (id: string) => app.db.select().from(pageSnapshots).where(eq(pageSnapshots.pageId, id)).all().length;

it("restores the observed live Document once and returns the saved result after a lost reply", async () => {
  const page = await admin.createPage(space, "First title");
  const old = version(page, "Original content", 1);
  json(await admin.patch(`/api/pages/${page}`, { title: "Current title" }));
  const editor = await app.collab.openDirectConnection(page);
  try {
    await editor.transact((live) => setProsemirrorJSON(live, doc("Current content")));
    const base = await history(page);
    const catalog = await snapshot(anon, auth);
    const body = { id: page, versionId: old, revision: base.revision };
    const headers = writeHeaders(base.incarnation);
    const before = countSnapshots(page);
    const [first, retry] = await Promise.all([anon.post(content + "/history/restore", body, headers), anon.post(content + "/history/restore", body, headers)]);
    expect(json(first)).toEqual(json(retry));
    expect((await history(page)).revision).toBe(first.json().revision);
    expect(countSnapshots(page)).toBe(before + 2);
    expect(readContent(app.collab, app.db, page)).toEqual(doc("Original content"));
    expect(readContent(null, app.db, page)).toEqual(doc("Original content"));
    const delta = await pull(anon, auth, catalog, () => 10);
    expect(delta.changes).toContainEqual(expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ id: page, title: "First title" }) }));
    expectError(await anon.post(content + "/history/restore", { ...body, revision: "x".repeat(43) }, headers), 409, "idempotency_key_reused");
  } finally {
    await editor.disconnect();
  }
});

it("restores a version with a link and only opening the page then adds no version", async () => {
  const attrs = { href: "https://example.org/a", target: "_blank", rel: "noopener noreferrer nofollow", class: null };
  for (const link of [{ href: attrs.href }, attrs, { ...attrs, title: null, icon: null }]) {
    const page = await admin.createPage(space, "Linked");
    const linked = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "here", marks: [{ type: "link", attrs: link }] }] }] };
    recordSnapshot(app.db, page, { content: linked, force: true, now: new Date(Date.now() - 86_400_000) });
    const { id } = app.db.select().from(pageSnapshots).where(eq(pageSnapshots.pageId, page)).get()!;
    const base = await history(page);
    json(await anon.post(content + "/history/restore", { id: page, versionId: id, revision: base.revision }, writeHeaders(base.incarnation)));
    const before = countSnapshots(page);
    // What closing an editor that changed nothing does.
    recordSnapshot(app.db, page, { content: readContent(null, app.db, page), force: true });
    expect(countSnapshots(page), JSON.stringify(link)).toBe(before);
  }
});

it("refuses a stale or foreign revision, a foreign version, a lock and the old restore generation", async () => {
  const page = await admin.createPage(space, "History");
  const other = await admin.createPage(space, "Other");
  const versionId = version(page, "Old version");
  const foreign = version(other, "Foreign version");
  const editor = await app.collab.openDirectConnection(page);
  try {
    const base = await history(page);
    await editor.transact((live) => setProsemirrorJSON(live, doc("Unsaved web edit")));
    const call = (extra: object, headers = writeHeaders()) =>
      anon.post(content + "/history/restore", { id: page, versionId, revision: base.revision, ...extra }, headers);
    expectError(await call({}), 409, "history_revision_changed");
    expect(readContent(app.collab, app.db, page)).toEqual(doc("Unsaved web edit"));
    const current = await history(page);
    expectError(await call({ versionId: foreign, revision: current.revision }), 404, "not_found");
    const second = bearer((await signInDevice(anon, admin)).access_token);
    expectError(await call({ revision: current.revision }, { ...writeHeaders(), ...second }), 409, "history_revision_changed");
    expectError(await call({ revision: current.revision }, writeHeaders("e".repeat(32))), 409, "mobile_generation_changed");
    expectError(await call({ revision: current.revision }, writeHeaders(undefined, randomUUID())), 400, "invalid_input");
    json(await admin.patch(`/api/pages/${page}`, { locked: true }));
    expectError(await call({ revision: current.revision }), 423, "locked");
  } finally {
    await editor.disconnect();
  }
});

it("pages history, restores a Document row, and refuses history on typed bodies", async () => {
  const database = json(await admin.post("/api/databases", { workspaceId: space, title: "Rows" })).database.id;
  const row = json(await admin.post(`/api/databases/${database}/rows`, { title: "Row" })).row.id;
  const old = version(row, "First", 1);
  version(row, "Second");
  const first = json(await get(`${content}/history?id=${row}&limit=1`));
  expect(first.versions).toHaveLength(1);
  expect(first.nextOffset).toBe(1);
  const next = json(await get(`${content}/history?id=${row}&limit=1&offset=${first.nextOffset}`));
  expect(next.versions).toHaveLength(1);
  expect(next.versions[0].id).toBe(old);
  expect(next.nextOffset).toBeNull();
  expect(json(await get(`${content}/history/version?id=${row}&versionId=${old}`)).content).toEqual(doc("First"));
  json(await anon.post(content + "/history/restore", { id: row, versionId: old, revision: first.revision }, writeHeaders()));
  expect(readContent(null, app.db, row)).toEqual(doc("First"));
  expect((await get(`${content}/history?id=${row}&limit=101`)).statusCode).toBe(400);
  json(await admin.put("/api/admin/settings", { pageTypes: { whiteboard: true } }));
  const typed = json(await admin.post("/api/pages", { workspaceId: space, title: "Board", pageType: "whiteboard" })).page.id;
  const web = await admin.get(`/api/pages/${typed}/history`);
  expectError(await get(`${content}/history?id=${typed}`), web.statusCode, web.json().error);
});

it("creates template pages and rows once, applies once, and publishes new pages to S05", async () => {
  const templateId = json(await admin.post("/api/pages", { workspaceId: space, title: "Template", markdown: "Template content" })).page.id;
  json(await admin.patch(`/api/pages/${templateId}`, { template: true }));
  await admin.createPage(space, "Template child", templateId);
  const base = await snapshot(anon, auth);
  const body = { workspaceId: space, templateId, title: "Copy" };
  const headers = writeHeaders();
  const first = json(await anon.post(content + "/templates/pages", body, headers));
  expect(json(await anon.post(content + "/templates/pages", body, headers))).toEqual(first);
  expect(app.db.select().from(pages).where(eq(pages.title, "Copy")).all()).toHaveLength(1);
  expect((await pull(anon, auth, base, () => 10)).entries).toContainEqual(expect.objectContaining({ type: "page", id: first.page.id, title: "Copy" }));
  expect(json(await get(content + "/templates?limit=1")).pages.map((p: { id: string }) => p.id)).toEqual([templateId]);

  const target = await admin.createPage(space, "Fill");
  const apply = { id: target, templateId };
  const applyHeaders = writeHeaders();
  const applied = await Promise.all([
    anon.post(content + "/templates/apply", apply, applyHeaders),
    anon.post(content + "/templates/apply", apply, applyHeaders),
  ]);
  expect(applied.map(json)).toEqual([{ ok: true }, { ok: true }]);
  expect(app.db.select().from(pages).where(eq(pages.parentId, target)).all()).toHaveLength(1);
  expect(JSON.stringify(readContent(null, app.db, target))).toContain("Template content");

  const databaseId = json(await admin.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  const rowTemplate = `/api/databases/${databaseId}/templates`;
  const tplHeaders = writeHeaders();
  const rowTemplateId = json(await anon.post(rowTemplate, {}, tplHeaders)).template.id;
  expect(json(await anon.post(rowTemplate, {}, tplHeaders)).template.id).toBe(rowTemplateId);
  const setDefault = `/api/databases/${databaseId}/default-template`;
  const defaults = writeHeaders();
  json(await anon.request("PUT", setDefault, { templateId: rowTemplateId }, defaults));
  expect(json(await anon.request("PUT", setDefault, { templateId: rowTemplateId }, defaults))).toEqual({ ok: true });
  const url = `${content}/templates/rows?databaseId=${databaseId}`;
  expect(json(await get(url)).defaultTemplateId).toBe(rowTemplateId);
  const rowHeaders = writeHeaders();
  const row = json(await anon.post(url, { title: "New row" }, rowHeaders)).row;
  expect(json(await anon.post(url, { title: "New row" }, rowHeaders)).row).toEqual(row);
  expect(app.db.select().from(pages).where(eq(pages.title, "New row")).all()).toHaveLength(1);
});

it("keeps typed offline row creation outside the template route", async () => {
  json(await admin.put("/api/admin/settings", { pageTypes: { whiteboard: true } }));
  const database = json(await admin.post("/api/databases", { workspaceId: space, title: "Typed rows" })).database.id;
  const id = randomUUID();
  const response = await anon.post(`${content}/templates/rows?databaseId=${database}`, {
    id, pageType: "whiteboard", title: "Outside scope",
  }, { ...writeHeaders(), "x-nibloft-sync-incarnation": surfaceIncarnation(app.db) });
  expectError(response, 400, "bad_template");
  expect(app.db.select().from(pages).where(eq(pages.id, id)).get()).toBeUndefined();
});

it("rechecks a revoked session at the template copy commit and cleans its staged files", async () => {
  const templateId = await admin.createPage(space, "Template with attachment");
  json(await admin.patch(`/api/pages/${templateId}`, { template: true }));
  const fileId = randomUUID();
  const store = fileStore(app.config.dataDir);
  await store.putBuffer(fileId, Buffer.from("body"), "text/plain");
  app.db.insert(attachments).values({ id: fileId, pageId: templateId, filename: "note.txt", size: 4, mimeType: "text/plain" }).run();
  const deviceId = json(await get(PATH + "/current")).session.id;
  const copy = store.copy.bind(store);
  let staged: string | undefined;
  vi.spyOn(store, "copy").mockImplementation(async (from, to) => {
    const result = await copy(from, to);
    expect(result).toBe(true);
    staged = to;
    expect((await admin.delete(PATH + "/" + deviceId)).statusCode).toBe(204);
    return result;
  });
  const reply = await anon.post(content + "/templates/pages", { workspaceId: space, templateId, title: "Refused copy" }, writeHeaders());
  expectError(reply, 401, "session_revoked");
  expect(staged).toBeDefined();
  expect(await store.size(staged!)).toBeNull();
  expect(app.db.select().from(pages).where(eq(pages.title, "Refused copy")).all()).toEqual([]);
});

it("journals a body-only history restore and schedules the template link once", async () => {
  const id = await admin.createPage(space, "Same title");
  const old = version(id, "Previous");
  const clock = () => app.db.$client.prepare("SELECT seq FROM mobile_catalog_clock").pluck().get();
  const before = clock();
  const base = await history(id);
  const headers = writeHeaders();
  const body = { id, versionId: old, revision: base.revision };
  json(await anon.post(content + "/history/restore", body, headers));
  expect(clock()).not.toBe(before);
  const saved = clock();
  json(await anon.post(content + "/history/restore", body, headers));
  expect(clock()).toBe(saved);
  const templateId = await admin.createPage(space, "Link template");
  json(await admin.patch(`/api/pages/${templateId}`, { template: true }));
  const linkHeaders = writeHeaders();
  const create = { workspaceId: space, templateId, parentId: id, title: "Linked child" };
  const page = json(await anon.post(content + "/templates/pages", create, linkHeaders)).page;
  await expect.poll(() => hasLinkLine(app.collab, app.db, id, page.id)).toBe(true);
  expect(json(await anon.post(content + "/templates/pages", create, linkHeaders)).page.id).toBe(page.id);
  const bodyJson = readContent(app.collab, app.db, id);
  expect(JSON.stringify(bodyJson).split(page.id)).toHaveLength(2);
});

it("rejects expired and future request IDs before writing", async () => {
  const id = await admin.createPage(space, "History");
  const versionId = version(id, "Old");
  const { revision } = await history(id);
  const requestId = (time: number) => {
    const stamp = time.toString(16).padStart(12, "0");
    return stamp.slice(0, 8) + "-" + stamp.slice(8) + "-7000-8000-0123456789ab";
  };
  const body = { id, versionId, revision };
  const url = content + "/history/restore";
  expectError(await anon.post(url, body, writeHeaders(undefined, requestId(Date.now() - 31 * 86_400_000))), 409, "expired");
  expectError(await anon.post(url, body, writeHeaders(undefined, requestId(Date.now() + 6 * 60_000))), 400, "clock_skew");
  expect(countSnapshots(id)).toBe(1);
});

it("keeps a saved recurrence outcome and does not recreate a removed schedule on retry", async () => {
  const id = await admin.createPage(space, "Recurring");
  const parentId = await admin.createPage(space, "Destination");
  json(await admin.patch(`/api/pages/${id}`, { template: true }));
  const url = `/api/pages/${id}/recurrence`;
  const rule = { frequency: "daily", timeZone: "UTC", startDate: "2099-01-01", parentId };
  const headers = writeHeaders();
  const first = json(await anon.request("PUT", url, rule, headers));
  json(await anon.request("DELETE", url, undefined, writeHeaders()));
  expect(json(await anon.request("PUT", url, rule, headers))).toEqual(first);
  expect(json(await get(url))).toEqual({ recurrence: null });
});

it("returns the stored import job on a multipart retry and records the imported pages", async () => {
  const base = await snapshot(anon, auth);
  const first = upload(space);
  const headers = { ...writeHeaders(), ...first.headers };
  const responses = await Promise.all([anon.post("/api/import/files", first.body, headers), anon.post("/api/import/files", first.body, headers)]);
  const [submitted, duplicate] = responses.map(json);
  expect(submitted).toEqual(duplicate);
  const status = "/api/import/files?workspaceId=" + space;
  await expect.poll(async () => json(await get(status)).job.status).toBe("done");
  const imported = app.db.select().from(pages).where(eq(pages.title, "Imported note")).all();
  expect(imported).toHaveLength(1);
  expect((await pull(anon, auth, base, () => 10)).entries).toContainEqual(expect.objectContaining({ type: "page", id: imported[0]!.id }));
  const changed = upload(space, "# Other content");
  expectError(await anon.post("/api/import/files", changed.body, headers), 409, "idempotency_key_reused");
  const undo = `/api/import/files/${submitted.job.id}/undo`;
  const undoHeaders = writeHeaders();
  const undone = json(await anon.post(undo, {}, undoHeaders));
  expect(undone.trashed).toBe(1);
  expect(json(await anon.post(undo, {}, undoHeaders))).toEqual(undone);
});

it("preserves multipart ordering, destination, archive size and CSV row limits", async () => {
  const badOrder = upload(space, "# Wrong order", await admin.createPage(space, "Parent"), true);
  expectError(await anon.post("/api/import/files", badOrder.body, { ...writeHeaders(), ...badOrder.headers }), 400, "import_target_order");
  const wrongTarget = upload(randomUUID());
  expectError(await anon.post("/api/import/files", wrongTarget.body, { ...writeHeaders(), ...wrongTarget.headers }), 404, "not_found");
  const large = upload(space, "a".repeat(1024 * 1024 + 1));
  const tooBig = await anon.post("/api/import/files", large.body, { ...writeHeaders(), ...large.headers });
  expect(tooBig.statusCode, tooBig.body).toBe(413);
  const database = json(await admin.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  const path = `/api/databases/${database}/import`;
  expectError(await anon.post(path, { csv: "Name\n" + "Row\n".repeat(5001) }, writeHeaders()), 400, "too_many_rows");
  const body = { csv: "Name\nOnce" };
  const headers = writeHeaders();
  const result = json(await anon.post(path, body, headers));
  expect(json(await anon.post(path, body, headers))).toEqual(result);
  expect(app.db.select().from(pages).where(eq(pages.title, "Once")).all()).toHaveLength(1);
});

it("refuses queued restore, import and export with the typed command outcome", async () => {
  const commands = ["history.restore", "content.import", "content.export"].map((type) => ({
    id: timeOrderedId(),
    type,
    payload: { id: randomUUID() },
    dependsOn: [],
    base: {},
  }));
  const body = { incarnation: mobileGeneration(app.db), commands };
  const first = json(await anon.post("/api/mobile/v1/commands", body, auth));
  expect(first.outcomes.map(({ outcome, reason }: { outcome: string; reason: string }) => [outcome, reason])).toEqual(
    commands.map(() => ["refused", "online_only"]),
  );
  expect(json(await anon.post("/api/mobile/v1/commands", body, auth))).toEqual(first);
});

async function zipFiles(buffer: Buffer) {
  const zip = await yauzl.fromBufferPromise(buffer, { lazyEntries: true });
  const files: Record<string, string> = {};
  for await (const entry of zip.eachEntry()) {
    const chunks: Buffer[] = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
    const data = Buffer.concat(chunks).toString();
    if (entry.fileName.endsWith(".nibloft-surface.json")) {
      const json = JSON.parse(data);
      delete json.exportedAt;
      files[entry.fileName] = JSON.stringify(json);
    } else files[entry.fileName] = data;
  }
  return files;
}

async function makeFilePage(parentId?: string) {
  const pdf = Buffer.from("%PDF-1.4\n% content\n%%EOF\n");
  const attachment = {
    id: randomUUID(),
    filename: "file.pdf",
    mimeType: "application/pdf" as const,
    size: pdf.length,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  json(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf);
  return createFilePage(app.db, app.config.dataDir, {
    id: randomUUID(),
    workspaceId: space,
    parentId: parentId ?? null,
    kind: "page",
    title: "File",
    userId: await admin.id(),
    attachment,
  });
}

it("exports each authorized body type, ZIP scope and CSV/JSON database data as the browser does", async () => {
  const page = await admin.createPage(space, "Document");
  const file = (await makeFilePage(page)).id;
  json(await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  const notebook = json(await admin.post("/api/pages", { workspaceId: space, title: "Notebook", pageType: "notebook" })).page.id;
  const board = json(await admin.post("/api/pages", { workspaceId: space, title: "Board", pageType: "whiteboard" })).page.id;
  const databaseId = json(await admin.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  for (const route of [page, file, notebook, board].map((id) => `/api/pages/${id}/export`).concat(`/api/workspaces/${space}/export`)) {
    const mobile = ok(await get(route));
    const browser = ok(await admin.get(route));
    expect(mobile.headers["content-disposition"]).toBe(browser.headers["content-disposition"]);
    expect(mobile.headers["nibloft-file-interchange"]).toBe(browser.headers["nibloft-file-interchange"]);
    expect(await zipFiles(mobile.rawPayload)).toEqual(await zipFiles(browser.rawPayload));
  }
  for (const query of ["format=json", "sep=semicolon", ""]) {
    const route = `/api/databases/${databaseId}/export?${query}`;
    expect(ok(await get(route)).body).toBe(ok(await admin.get(route)).body);
  }
  const viewer = await inviteUser(app, admin, { name: "Reader", email: "export-reader@example.test", password: "example-reader-password" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: notebook, userId: await viewer.id(), role: "viewer" })
    .run();
  const viewerAuth = bearer((await signInDevice(anon, viewer)).access_token);
  const readable = `/api/pages/${notebook}/export`;
  expect(await zipFiles(ok(await anon.request("GET", readable, undefined, viewerAuth)).rawPayload)).toEqual(
    await zipFiles(ok(await viewer.get(readable)).rawPayload),
  );
  for (const id of [page, file, board]) {
    const hidden = `/api/pages/${id}/export`;
    const web = await viewer.get(hidden);
    expectError(await anon.request("GET", hidden, undefined, viewerAuth), web.statusCode, web.json().error);
  }
});

it("imports a portable File ZIP once and preserves the verified original", async () => {
  const file = await makeFilePage();
  const archive = ok(await get(`/api/pages/${file.id}/export`)).rawPayload;
  const form = upload(space, archive, undefined, false, "file.zip");
  const headers = { ...writeHeaders(), ...form.headers };
  const first = json(await anon.post("/api/import/files", form.body, headers));
  expect(json(await anon.post("/api/import/files", form.body, headers))).toEqual(first);
  await expect.poll(async () => json(await get(`/api/import/files?workspaceId=${space}`)).job).toMatchObject({ status: "done", error: null });
  const copies = app.db.select().from(pages).where(eq(pages.pageType, "file")).all();
  expect(copies).toHaveLength(2);
  const imported = fileAssets.getOriginalPdf(app.db, copies.find((p) => p.id !== file.id)!.id);
  expect(await fileStore(app.config.dataDir).read(imported.id)).toEqual(Buffer.from("%PDF-1.4\n% content\n%%EOF\n"));
});

it("rechecks a revoked session after staging a PDF before sending the archive", async () => {
  const file = await makeFilePage();
  const deviceId = json(await get(PATH + "/current")).session.id;
  const verify = fileAssets.verifyOriginalPdf;
  const spy = vi.spyOn(fileAssets, "verifyOriginalPdf").mockImplementation(async (...args) => {
    await verify(...args);
    expect((await admin.delete(PATH + "/" + deviceId)).statusCode).toBe(204);
  });
  const response = await get(`/api/pages/${file.id}/export`);
  expect(spy).toHaveBeenCalledOnce();
  expectError(response, 401, "session_revoked");
  expect(response.headers["content-type"]).toContain("application/json");
});

it("bounds exports before PDF staging and throttles costly requests per session", async () => {
  const page = await admin.createPage(space, "Large");
  const now = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  app.db
    .insert(attachments)
    .values({ id: randomUUID(), pageId: page, filename: "oversize.zip", mimeType: "application/zip", size: 513 * 1024 * 1024 })
    .run();
  const url = `/api/pages/${page}/export`;
  expectError(await get(url), 413, "export_too_large");
  for (let i = 0; i < 19; i++) expect((await get(url)).statusCode).toBe(413);
  const throttled = await get(url);
  expectError(throttled, 429, "too_many_requests");
  expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
  const second = bearer((await signInDevice(anon, admin)).access_token);
  expect((await anon.request("GET", url, undefined, second)).statusCode).toBe(413);
});

it("rechecks a device revoked while an import upload is streaming", async () => {
  const id = json(await get(PATH + "/current")).session.id;
  const source = upload(space);
  const stream = Readable.from(
    (async function* () {
      yield source.body.subarray(0, -16);
      expect((await admin.delete(PATH + "/" + id)).statusCode).toBe(204);
      yield source.body.subarray(-16);
    })(),
  );
  const response = await app.inject({ method: "POST", url: "/api/import/files", payload: stream, headers: { ...writeHeaders(), ...source.headers } });
  expectError(response, 401, "session_revoked");
  expect(app.db.select().from(pages).where(eq(pages.title, "Imported note")).all()).toEqual([]);
});
